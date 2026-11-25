/**
 * Node and edge commands (commands.md §7, §8).
 */
import {
  FLOW_INPUT_NODE_TYPE,
  FLOW_OUTPUT_NODE_TYPE,
  containsVar,
  formatType,
  isAssignable,
  nodeLabel,
  scopeForFlow,
  validateNodeConfig,
  variantDefinition,
  type AnyNodeDefinition,
  type ConfigField,
  type Edge,
  type FlowDocument,
  type NodeInstance,
  type Position,
  type ResolvedNode,
  type TypeRef,
} from "@briarflow/core";
import type { Command, PortRef } from "../../commands.js";
import { checkValue, getFlow, getNode, newId, putFlow, resolveTypeInput, type Ctx, type Effect, type Payload } from "../ctx.js";
import type { PortsOf } from "../normalize.js";
import { fail, insertAt, without, withKey } from "../util.js";

const BUILTINS = [FLOW_INPUT_NODE_TYPE, FLOW_OUTPUT_NODE_TYPE];

export function roundPosition(p: Position): Position {
  return { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 };
}

export function label(ctx: Ctx, node: NodeInstance): string {
  return nodeLabel(node, ctx.catalog.get(node.type));
}

/** Config fields of a node definition. */
export function configFields(def: AnyNodeDefinition | undefined): Record<string, ConfigField> {
  return (def?.config ?? {}) as Record<string, ConfigField>;
}

/**
 * Converts shorthand in `cfg.type()` fields to IR and validates the config (hard, except
 * `variable.write_to_readonly` under `restore`). Returns the config to store.
 */
function prepareConfig(ctx: Ctx, def: AnyNodeDefinition, flow: FlowDocument, raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) {
    checkConfig(ctx, def, flow, undefined);
    return undefined;
  }
  const fields = configFields(def);
  const config: Record<string, unknown> = {};
  const scope = scopeForFlow(ctx.doc, flow.id, ctx.catalog);
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (fields[key]?.kind === "type" && typeof value === "string") {
      config[key] = resolveTypeInput(ctx, value, scope, `${def.type} config.${key}`, `config.${key}`);
    } else if (fields[key]?.kind === "ports" && Array.isArray(value)) {
      config[key] = value.map((entry: unknown, i: number) => {
        const e = entry as { type?: unknown } | null;
        return e && typeof e === "object" && typeof e.type === "string"
          ? { ...e, type: resolveTypeInput(ctx, e.type, scope, `${def.type} config.${key}[${i}].type`, `config.${key}[${i}].type`) }
          : entry;
      });
    } else config[key] = value;
  }
  checkConfig(ctx, def, flow, config);
  return config;
}

function checkConfig(ctx: Ctx, def: AnyNodeDefinition, flow: FlowDocument, config: Record<string, unknown> | undefined): void {
  const r = validateNodeConfig(def, config, ctx.doc, flow.id, ctx.catalog);
  if (r.ok) return;
  const problems = r.diagnostics.filter((d) => !(ctx.restore && d.code === "variable.write_to_readonly"));
  const first = problems[0];
  if (first) fail(first.code, first.message, { diagnostics: problems, ...(first.path.field ? { field: first.path.field } : {}) });
}

function portList(ports: readonly { name: string }[]): string {
  return ports.length === 0 ? "none" : ports.map((p) => p.name).join(", ");
}

/** Validates a constant for an input port (hard unless restore). */
function checkConstant(ctx: Ctx, flow: FlowDocument, node: NodeInstance, resolved: ResolvedNode, port: string, value: unknown): void {
  const p = resolved.inputs.find((x) => x.name === port);
  if (!p) {
    fail("node.unknown_port", `${label(ctx, node)} has no input "${port}". Inputs: ${portList(resolved.inputs)}.`, { nodeId: node.id, port });
  }
  if (ctx.restore) return;
  if (containsVar(p.type)) {
    fail(
      "value.generic_unbound",
      `Cannot set a constant on "${port}" of ${label(ctx, node)} before its type is known. Connect an input first.`,
      { nodeId: node.id, port },
    );
  }
  checkValue(ctx, value, p.type, scopeForFlow(ctx.doc, flow.id, ctx.catalog), `nodes.${node.id}.values.${port}`);
}

function resolvedNode(ctx: Ctx, ports: PortsOf, flowId: string, nodeId: string): ResolvedNode {
  const r = ports(ctx.doc, flowId).nodes.get(nodeId);
  if (!r) throw new Error(`internal: node ${nodeId} not resolved`);
  return r;
}

// ---------------------------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------------------------

export function nodeAdd(ctx: Ctx, p: Payload, ports: PortsOf): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const type = p["type"] as string;
  if (BUILTINS.includes(type)) {
    fail("node.builtin_singleton", `Every flow has exactly one ${type} node; it is created with the flow.`, { type });
  }
  const typeDef = ctx.catalog.get(type);
  if (!typeDef) {
    const packs = ctx.catalog.packs.map((x) => x.name);
    fail("node.unknown_type", `Unknown node type "${type}". Is its pack loaded? Known packs: ${packs.length ? packs.join(", ") : "none"}.`, { type });
  }
  const variant = typeDef.variants ? ((p["variant"] as string | undefined) ?? typeDef.variants.default) : (p["variant"] as string | undefined);
  const def = variantOf(typeDef, variant);
  const id = newId(ctx, "node", p["id"], (x) => flow.nodes.some((n) => n.id === x));
  const config = prepareConfig(ctx, def, flow, p["config"] as Record<string, unknown> | undefined);
  const title = p["title"] as string | undefined;
  checkTitle(ctx, title);
  let node: NodeInstance = { id, type, position: roundPosition(p["position"] as Position) };
  if (variant !== undefined) node.variant = variant;
  if (title !== undefined && title !== "") node.title = title;
  if (config !== undefined) node.config = config;
  const split = p["split"] as NodeInstance["split"] | undefined;
  if (split !== undefined && ((split.inputs?.length ?? 0) > 0 || (split.outputs?.length ?? 0) > 0)) {
    node.split = { ...(split.inputs?.length ? { inputs: [...split.inputs] } : {}), ...(split.outputs?.length ? { outputs: [...split.outputs] } : {}) };
  }
  const values = p["values"] as Record<string, unknown> | undefined;
  const index = (p["index"] as number | undefined) ?? flow.nodes.length;
  putFlow(ctx, { ...flow, nodes: insertAt(flow.nodes, index, node) });
  if (values !== undefined) {
    const resolved = resolvedNode(ctx, ports, flow.id, id);
    const stored: Record<string, unknown> = {};
    for (const [port, value] of Object.entries(values)) {
      if (value === undefined) continue;
      checkConstant(ctx, flow, node, resolved, port, value);
      stored[port] = value;
    }
    if (Object.keys(stored).length > 0) {
      node = { ...node, values: stored };
      const f = getFlow(ctx, flow.id);
      putFlow(ctx, { ...f, nodes: f.nodes.map((n) => (n.id === id ? node : n)) });
    }
  }
  const resolvedCmd = { ...p, id } as Payload;
  if (variant !== undefined) resolvedCmd["variant"] = variant;
  if (config !== undefined) resolvedCmd["config"] = config;
  return {
    created: { nodeId: id },
    inverse: [{ op: "node.remove", flowId: flow.id, nodeId: id }],
    resolved: resolvedCmd as unknown as Command,
    touched: [flow.id],
  };
}

function checkTitle(ctx: Ctx, title: string | null | undefined): void {
  if (typeof title === "string" && title.length > 80) {
    fail("command.invalid_payload", `Command ${ctx.op}: title must be at most 80 characters.`, { field: "title" });
  }
}

/** `node.add` command that recreates `node` (restore). */
export function nodeAddCommand(flowId: string, node: NodeInstance, index: number): Command {
  const cmd: Payload = { op: "node.add", flowId, id: node.id, type: node.type, position: { ...node.position }, index };
  if (node.variant !== undefined) cmd["variant"] = node.variant;
  if (node.title !== undefined) cmd["title"] = node.title;
  if (node.config !== undefined) cmd["config"] = node.config;
  if (node.values !== undefined) cmd["values"] = node.values;
  if (node.split !== undefined) cmd["split"] = node.split;
  return cmd as unknown as Command;
}

/** `edge.connect` command that recreates `edge` at `index` (restore). */
export function edgeConnectCommand(flowId: string, edge: Edge, index: number): Command {
  return { op: "edge.connect", flowId, id: edge.id, from: { ...edge.from }, to: { ...edge.to }, index };
}

/**
 * Removes nodes (and their attached edges) from a flow. Returns the inverse: nodes re-added in
 * ascending original index, then edges in ascending original index.
 */
export function removeNodes(ctx: Ctx, flowId: string, nodeIds: ReadonlySet<string>): Command[] {
  const flow = getFlow(ctx, flowId);
  const inverse: Command[] = [];
  flow.nodes.forEach((n, i) => {
    if (nodeIds.has(n.id)) inverse.push(nodeAddCommand(flowId, n, i));
  });
  flow.edges.forEach((e, i) => {
    if (nodeIds.has(e.from.node) || nodeIds.has(e.to.node)) inverse.push(edgeConnectCommand(flowId, e, i));
  });
  const touches = (e: { from: { node: string }; to: { node: string } }) => nodeIds.has(e.from.node) || nodeIds.has(e.to.node);
  flow.execEdges?.forEach((e, i) => {
    if (touches(e)) inverse.push({ op: "exec.connect", flowId, id: e.id, from: { ...e.from }, to: { ...e.to }, index: i });
  });
  const next: FlowDocument = {
    ...flow,
    nodes: flow.nodes.filter((n) => !nodeIds.has(n.id)),
    edges: flow.edges.filter((e) => !nodeIds.has(e.from.node) && !nodeIds.has(e.to.node)),
  };
  if (flow.execEdges !== undefined) next.execEdges = flow.execEdges.filter((e) => !touches(e));
  putFlow(ctx, next);
  return inverse;
}

export function nodeRemove(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  if (BUILTINS.includes(node.type)) {
    const which = node.type === FLOW_INPUT_NODE_TYPE ? "Input" : "Output";
    fail("node.builtin_protected", `The flow's ${which} node cannot be removed. Edit the signature instead.`, { nodeId: node.id });
  }
  const inverse = removeNodes(ctx, flow.id, new Set([node.id]));
  return { inverse, resolved: p as unknown as Command, touched: [flow.id] };
}

// ---------------------------------------------------------------------------------------------
// Split / collapse struct ports (execution.md §8)
// ---------------------------------------------------------------------------------------------

type Side = "input" | "output";
const splitKey = (side: Side) => (side === "input" ? "inputs" : "outputs");
const onPort = (e: Edge, nodeId: string, side: Side, match: (port: string) => boolean) =>
  side === "input" ? e.to.node === nodeId && match(e.to.port) : e.from.node === nodeId && match(e.from.port);

function withSplit(node: NodeInstance, side: Side, paths: readonly string[]): NodeInstance {
  const split = { ...(node.split ?? {}), [splitKey(side)]: [...paths] };
  if (split[splitKey(side)]?.length === 0) delete split[splitKey(side)];
  return withKey(node, "split", Object.keys(split).length === 0 ? undefined : split);
}

/** Removes the edges on matching ports of a node and gives the commands that restore them. */
function dropEdges(ctx: Ctx, flowId: string, nodeId: string, side: Side, match: (port: string) => boolean): Command[] {
  const flow = getFlow(ctx, flowId);
  const inverse: Command[] = [];
  flow.edges.forEach((e, i) => {
    if (onPort(e, nodeId, side, match)) inverse.push(edgeConnectCommand(flowId, e, i));
  });
  putFlow(ctx, { ...flow, edges: flow.edges.filter((e) => !onPort(e, nodeId, side, match)) });
  return inverse;
}

export function nodeSplitPort(ctx: Ctx, p: Payload, ports: PortsOf): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const side = p["side"] as Side;
  const port = p["port"] as string;
  const resolved = resolvedNode(ctx, ports, flow.id, node.id);
  const rp = (side === "input" ? resolved.inputs : resolved.outputs).find((x) => x.name === port);
  if (!rp) fail("command.unknown_ref", `${nodeLabel(node, resolved.definition)} has no ${side} "${port}".`, { kind: "port", id: port });
  const scope = scopeForFlow(ctx.doc, flow.id, ctx.catalog);
  const decl = rp.type.kind === "named" ? scope.getType(rp.type.id)?.decl : undefined;
  if (decl?.kind !== "struct") {
    fail("port.not_struct", `${nodeLabel(node, resolved.definition)}.${port} is ${formatType(rp.type, scope)}; only a struct port can be split into its members.`, { port });
  }
  const inverse: Command[] = [{ op: "node.collapsePort", flowId: flow.id, nodeId: node.id, side, port }];
  inverse.push(...dropEdges(ctx, flow.id, node.id, side, (x) => x === port));
  const current = getNode(ctx, getFlow(ctx, flow.id), node.id);
  let next = withSplit(current, side, [...(current.split?.[splitKey(side)] ?? []), port]);
  if (side === "input" && current.values && port in current.values) {
    inverse.push({ op: "node.setValue", flowId: flow.id, nodeId: node.id, port, value: current.values[port] });
    next = withKey(next, "values", without(current.values, port));
  }
  const f = getFlow(ctx, flow.id);
  putFlow(ctx, { ...f, nodes: f.nodes.map((n) => (n.id === node.id ? next : n)) });
  return { inverse, resolved: p as unknown as Command, touched: [flow.id] };
}

export function nodeCollapsePort(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const side = p["side"] as Side;
  const port = p["port"] as string;
  const paths = node.split?.[splitKey(side)] ?? [];
  if (!paths.includes(port)) fail("port.not_split", `${nodeLabel(node, ctx.catalog.get(node.type))}: ${side} "${port}" is not split.`, { port });
  const inside = (x: string) => x.startsWith(`${port}.`);
  const removed = paths.filter((x) => x === port || inside(x)).sort((a, b) => a.split(".").length - b.split(".").length);
  const inverse: Command[] = removed.map((x) => ({ op: "node.splitPort", flowId: flow.id, nodeId: node.id, side, port: x }) as Command);
  inverse.push(...dropEdges(ctx, flow.id, node.id, side, inside));
  const current = getNode(ctx, getFlow(ctx, flow.id), node.id);
  let next = withSplit(current, side, paths.filter((x) => !removed.includes(x)));
  if (side === "input" && current.values) {
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(current.values)) {
      if (inside(k)) inverse.push({ op: "node.setValue", flowId: flow.id, nodeId: node.id, port: k, value: v });
      else kept[k] = v;
    }
    next = withKey(next, "values", Object.keys(kept).length === 0 ? undefined : kept);
  }
  const f = getFlow(ctx, flow.id);
  putFlow(ctx, { ...f, nodes: f.nodes.map((n) => (n.id === node.id ? next : n)) });
  return { inverse, resolved: p as unknown as Command, touched: [flow.id] };
}

export function nodeMove(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const position = roundPosition(p["position"] as Position);
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? { ...n, position } : n)) });
  return {
    inverse: [{ op: "node.move", flowId: flow.id, nodeId: node.id, position: { ...node.position } }],
    resolved: p as unknown as Command,
    touched: "none",
  };
}

export function nodeSetTitle(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const title = p["title"] as string | null;
  checkTitle(ctx, title);
  const next = withKey(node, "title", title === null || title === "" ? undefined : title);
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? next : n)) });
  return {
    inverse: [{ op: "node.setTitle", flowId: flow.id, nodeId: node.id, title: node.title ?? null }],
    resolved: p as unknown as Command,
    touched: "none",
  };
}

export function nodeSetValue(ctx: Ctx, p: Payload, ports: PortsOf): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const port = p["port"] as string;
  checkConstant(ctx, flow, node, resolvedNode(ctx, ports, flow.id, node.id), port, p["value"]);
  const old = node.values?.[port];
  const next = { ...node, values: { ...(node.values ?? {}), [port]: p["value"] } };
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? next : n)) });
  const inverse: Command =
    old === undefined
      ? { op: "node.clearValue", flowId: flow.id, nodeId: node.id, port }
      : { op: "node.setValue", flowId: flow.id, nodeId: node.id, port, value: old };
  return { inverse: [inverse], resolved: p as unknown as Command, touched: "none" };
}

export function nodeClearValue(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const port = p["port"] as string;
  const old = node.values?.[port];
  if (old === undefined) return { inverse: [], resolved: p as unknown as Command, touched: "none" };
  const values = without({ ...(node.values ?? {}) }, port);
  const next = Object.keys(values).length === 0 ? without(node, "values") : { ...node, values };
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? next : n)) });
  return {
    inverse: [{ op: "node.setValue", flowId: flow.id, nodeId: node.id, port, value: old }],
    resolved: p as unknown as Command,
    touched: "none",
  };
}

export function nodeSetConfig(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  if (BUILTINS.includes(node.type)) {
    fail("node.builtin_protected", `The flow's ${node.type === FLOW_INPUT_NODE_TYPE ? "Input" : "Output"} node has no config. Edit the signature instead.`, {
      nodeId: node.id,
    });
  }
  const def = variantOf(knownType(ctx, node.type), node.variant);
  const config = prepareConfig(ctx, def, flow, p["config"] as Record<string, unknown>) ?? {};
  let next = without(node, "typeBindings");
  next = Object.keys(config).length === 0 ? without(next, "config") : { ...next, config };
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? next : n)) });
  return {
    inverse: [{ op: "node.setConfig", flowId: flow.id, nodeId: node.id, config: node.config ?? {} }],
    resolved: { ...p, config } as unknown as Command,
    touched: [flow.id],
  };
}

function knownType(ctx: Ctx, type: string): AnyNodeDefinition {
  const def = ctx.catalog.get(type);
  if (!def) {
    const packs = ctx.catalog.packs.map((x) => x.name);
    fail("node.unknown_type", `Unknown node type "${type}". Is its pack loaded? Known packs: ${packs.length ? packs.join(", ") : "none"}.`, { type });
  }
  return def;
}

/** The definition of `variant` of a node type; fails with `node.unknown_variant`. */
function variantOf(typeDef: AnyNodeDefinition, variant: string | undefined): AnyNodeDefinition {
  const def = variantDefinition(typeDef, variant);
  if (def) return def;
  const names = typeDef.variants?.options.map((o) => o.name) ?? [];
  return fail(
    "node.unknown_variant",
    names.length > 0
      ? `Node type "${typeDef.type}" has no variant "${variant}". Pick one of: ${names.join(", ")}.`
      : `Node type "${typeDef.type}" has no variants; leave variant out.`,
    { type: typeDef.type, variant, variants: names },
  );
}

/**
 * Config kept when a node switches variant: keys the new variant declares with the same kind,
 * minus any the new variant rejects (e.g. a choice it does not offer).
 */
function carryConfig(ctx: Ctx, def: AnyNodeDefinition, flow: FlowDocument, from: AnyNodeDefinition, config: Record<string, unknown>): Record<string, unknown> {
  const fields = configFields(def);
  const old = configFields(from);
  let kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) if (fields[k] !== undefined && fields[k]?.kind === old[k]?.kind) kept[k] = v;
  const r = validateNodeConfig(def, kept, ctx.doc, flow.id, ctx.catalog);
  if (!r.ok) {
    const bad = new Set(r.diagnostics.map((d) => d.path.field).filter((f): f is string => f !== undefined));
    kept = Object.fromEntries(Object.entries(kept).filter(([k]) => !bad.has(k)));
  }
  return kept;
}

export function nodeSetVariant(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const node = getNode(ctx, flow, p["nodeId"] as string);
  const typeDef = knownType(ctx, node.type);
  const from = variantDefinition(typeDef, node.variant);
  const def = variantOf(typeDef, p["variant"] as string);
  const variant = def.variant as string;
  const given = p["config"] as Record<string, unknown> | undefined;
  if (given === undefined && variant === node.variant) return { inverse: [], resolved: p as unknown as Command, touched: "none" };
  const raw = given ?? (from ? carryConfig(ctx, def, flow, from, node.config ?? {}) : {});
  const config = prepareConfig(ctx, def, flow, Object.keys(raw).length > 0 ? raw : undefined) ?? {};
  let next: NodeInstance = { ...without(node, "typeBindings"), variant };
  next = Object.keys(config).length === 0 ? without(next, "config") : { ...next, config };
  putFlow(ctx, { ...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? next : n)) });
  const back: Payload = { op: "node.setVariant", flowId: flow.id, nodeId: node.id, variant: node.variant ?? typeDef.variants?.default, config: node.config ?? {} };
  return {
    inverse: [back as unknown as Command],
    resolved: { ...p, variant, config } as unknown as Command,
    touched: [flow.id],
  };
}

// ---------------------------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------------------------

function mismatchHint(from: TypeRef, to: TypeRef): string {
  const target = to.kind === "optional" ? to.of : to;
  if (from.kind === "list" && isAssignable(from.of, to)) return " Use list.get to pick one item.";
  if (target.kind === "primitive" && target.name === "string") return " Use convert.toText to turn it into a string.";
  return "";
}

/** Path from `start` to `goal` following data edges, or undefined. */
function findPath(edges: readonly Edge[], start: string, goal: string): string[] | undefined {
  const prev = new Map<string, string>();
  const queue = [start];
  const seen = new Set([start]);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (id === goal) {
      const path = [goal];
      let cur = goal;
      while (cur !== start) {
        cur = prev.get(cur) as string;
        path.unshift(cur);
      }
      return path;
    }
    for (const e of edges) {
      if (e.from.node !== id || seen.has(e.to.node)) continue;
      seen.add(e.to.node);
      prev.set(e.to.node, id);
      queue.push(e.to.node);
    }
  }
  return undefined;
}

export function edgeConnect(ctx: Ctx, p: Payload, ports: PortsOf): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  const from = p["from"] as PortRef;
  const to = p["to"] as PortRef;
  const fromNode = getNode(ctx, flow, from.node);
  const toNode = getNode(ctx, flow, to.node);
  const before = ports(ctx.doc, flow.id);
  const fr = before.nodes.get(fromNode.id) as ResolvedNode;
  const tr = before.nodes.get(toNode.id) as ResolvedNode;
  checkEnd(ctx, fromNode, fr, from.port, "outputs");
  checkEnd(ctx, toNode, tr, to.port, "inputs");
  if (from.node === to.node) fail("edge.self_loop", "A node cannot be connected to itself.", { nodeId: from.node });

  const same = flow.edges.find((e) => e.from.node === from.node && e.from.port === from.port && e.to.node === to.node && e.to.port === to.port);
  if (same) return { created: { edgeId: same.id }, inverse: [], resolved: { ...p, id: same.id } as unknown as Command, touched: "none" };

  const replacedIndex = flow.edges.findIndex((e) => e.to.node === to.node && e.to.port === to.port);
  const replaced = replacedIndex >= 0 ? (flow.edges[replacedIndex] as Edge) : undefined;
  const remaining = flow.edges.filter((_, i) => i !== replacedIndex);
  const loop = findPath(remaining, to.node, from.node);
  if (loop) {
    const labels = loop.map((id) => label(ctx, flow.nodes.find((n) => n.id === id) as NodeInstance));
    fail(
      "edge.cycle",
      `Connecting ${label(ctx, fromNode)}.${from.port} to ${label(ctx, toNode)}.${to.port} would create a loop (${[label(ctx, fromNode), ...labels].join(" → ")}). Flows must not contain loops.`,
      { cycle: [from.node, ...loop] },
    );
  }
  const id = newId(ctx, "edge", p["id"], (x) => flow.edges.some((e) => e.id === x));
  const edge: Edge = { id, from: { node: from.node, port: from.port }, to: { node: to.node, port: to.port } };
  const index = (p["index"] as number | undefined) ?? remaining.length;
  putFlow(ctx, { ...flow, edges: insertAt(remaining, index, edge) });

  if (!ctx.restore) {
    const after = ports(ctx.doc, flow.id);
    for (const nodeId of [from.node, to.node]) {
      const known = new Set((before.nodes.get(nodeId)?.diagnostics ?? []).filter((d) => d.code === "node.generic_conflict").map((d) => d.message));
      const conflict = after.nodes.get(nodeId)?.diagnostics.find((d) => d.code === "node.generic_conflict" && !known.has(d.message));
      if (conflict) fail("edge.generic_conflict", conflict.message, { ...(conflict.details as Record<string, unknown>), nodeId });
    }
    const fp = after.nodes.get(from.node)?.outputs.find((x) => x.name === from.port);
    const tp = after.nodes.get(to.node)?.inputs.find((x) => x.name === to.port);
    const scope = scopeForFlow(ctx.doc, flow.id, ctx.catalog);
    if (fp && tp && !containsVar(fp.type) && !containsVar(tp.type) && !isAssignable(fp.type, tp.type, (id) => scope.getType(id)?.decl)) {
      fail(
        "edge.type_mismatch",
        `Cannot connect ${label(ctx, fromNode)}.${fp.name} (${formatType(fp.type, scope)}) to ${label(ctx, toNode)}.${tp.name} (${formatType(tp.type, scope)}).${mismatchHint(fp.type, tp.type)}`,
        { from: fp.type, to: tp.type },
      );
    }
  }
  const inverse: Command[] = [{ op: "edge.disconnect", flowId: flow.id, edgeId: id }];
  if (replaced) inverse.push(edgeConnectCommand(flow.id, replaced, replacedIndex));
  return {
    created: replaced ? { edgeId: id, replacedEdgeId: replaced.id } : { edgeId: id },
    inverse,
    resolved: { ...p, id } as unknown as Command,
    touched: [flow.id],
  };
}

function checkEnd(ctx: Ctx, node: NodeInstance, r: ResolvedNode, port: string, side: "inputs" | "outputs"): void {
  if (r[side].some((x) => x.name === port)) return;
  const other = side === "inputs" ? "outputs" : "inputs";
  if (r[other].some((x) => x.name === port)) {
    fail(
      "edge.wrong_direction",
      `Edges go from an output to an input; "${port}" of ${label(ctx, node)} is an ${side === "inputs" ? "output" : "input"}.`,
      { nodeId: node.id, port },
    );
  }
  const kind = side === "inputs" ? "input" : "output";
  const list = side === "inputs" ? "Inputs" : "Outputs";
  fail("edge.unknown_port", `${label(ctx, node)} has no ${kind} "${port}". ${list}: ${portList(r[side])}.`, { nodeId: node.id, port });
}

export function edgeDisconnect(ctx: Ctx, p: Payload): Effect {
  const flow = getFlow(ctx, p["flowId"] as string);
  let index: number;
  if (p["edgeId"] !== undefined) {
    index = flow.edges.findIndex((e) => e.id === p["edgeId"]);
    if (index < 0) fail("command.unknown_ref", `Command edge.disconnect: edge "${p["edgeId"] as string}" does not exist in flow "${flow.name}".`, { kind: "edge", id: p["edgeId"] });
  } else {
    const to = p["to"] as PortRef;
    index = flow.edges.findIndex((e) => e.to.node === to.node && e.to.port === to.port);
    if (index < 0) {
      fail("command.unknown_ref", `Command edge.disconnect: no edge goes into "${to.node}.${to.port}" in flow "${flow.name}".`, {
        kind: "edge",
        id: `${to.node}.${to.port}`,
      });
    }
  }
  const edge = flow.edges[index] as Edge;
  putFlow(ctx, { ...flow, edges: flow.edges.filter((_, i) => i !== index) });
  return { inverse: [edgeConnectCommand(flow.id, edge, index)], resolved: p as unknown as Command, touched: [flow.id] };
}
