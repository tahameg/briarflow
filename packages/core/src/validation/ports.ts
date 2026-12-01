/**
 * Port resolution of node instances: static or dynamic (`resolvePorts`) ports, built-in
 * input/output nodes, generic bindings. Shared by validation, authoring and the runtime.
 */
import { ERROR_OUTPUT } from "../nodes/exec-ports.js";
import { BUILTIN } from "../types/builtins.js";
import type { ContextDocument, FieldDecl, FlowDocument, NodeInstance } from "../documents/model.js";
import { FLOW_INPUT_NODE_TYPE, FLOW_OUTPUT_NODE_TYPE } from "../documents/model.js";
import { findFlow } from "../documents/factories.js";
import type { NodeCatalog } from "../nodes/catalog.js";
import type { ConfigField } from "../nodes/config.js";
import type { AnyNodeDefinition, PortMap, PortScope, PortWidget } from "../nodes/define.js";
import { portParts, variantDefinition } from "../nodes/define.js";
import type { GenericConnection, TypeBindings } from "../types/generics.js";
import { bindTypeVarsAll, collectOneOf, substituteTypeVars } from "../types/generics.js";
import type { TypeRef } from "../types/ir.js";
import type { TypeScope } from "../types/scope.js";
import { flowNotFound, scopeForFlow } from "../types/scope.js";
import { formatType } from "../types/shorthand.js";
import { collectNamedIds, containsVar, isBareName, mapNamedIds, typeRefShapeProblem } from "../types/walk.js";
import { jsonEquals } from "../util/json.js";
import { isValidFieldName, RESERVED_FIELD_NAMES } from "../util/names.js";
import { titleFromName } from "../util/titles.js";
import { structLayout } from "../types/layout.js";
import type { Diagnostic } from "./diagnostic.js";
import { nodeLabel } from "./labels.js";

/** A port of a placed node, after dynamic resolution and generic substitution. */
export interface ResolvedPort {
  name: string;
  /** Declared type with bound vars substituted (unbound vars stay `var`). */
  type: TypeRef;
  /** Declared type, vars included. */
  declaredType: TypeRef;
  title: string;
  description?: string;
  /** `true` when the port declares a default (which may be `null`). */
  hasDefault: boolean;
  default?: unknown;
  widget?: PortWidget;
  /** Outputs: the execution output this value belongs to (`PortOptions.line`). */
  line?: string;
  /** On a member port of a split struct port (execution.md §8): the split port's path and the field. */
  member?: { of: string; field: string };
}

/** One split port of a node: its path and the member fields it shows, in order. */
export interface SplitPort {
  path: string;
  /** Type of the split port (a struct). */
  type: TypeRef;
  fields: readonly string[];
}

/** Ports of one node instance. */
export interface ResolvedNode {
  nodeId: string;
  /** `undefined` for unknown node types and for the built-in input/output nodes. */
  definition: AnyNodeDefinition | undefined;
  inputs: ResolvedPort[];
  outputs: ResolvedPort[];
  /** Recomputed from edges (types.md §5.1); compare with `NodeInstance.typeBindings`. */
  typeBindings: TypeBindings;
  /**
   * With split ports (`NodeInstance.split`): the ports as the node itself takes and gives them,
   * and the splits applied, shallowest first. `inputs` / `outputs` show the member ports.
   */
  split?: { inputs: ResolvedPort[]; outputs: ResolvedPort[]; splitInputs: SplitPort[]; splitOutputs: SplitPort[] };
  /**
   * Problems found while resolving: `node.unknown_type`, `config.invalid`,
   * `config.unknown_ref`, `node.ports_unresolved`, `node.generic_conflict`.
   */
  diagnostics: Diagnostic[];
}

/** Ports of every node of a flow. */
export interface FlowPorts {
  flowId: string;
  nodes: ReadonlyMap<string, ResolvedNode>;
}

/**
 * Resolves the ports of every node in a flow. `briar.input` gets one output per flow input,
 * `briar.output` one input per flow output; other nodes use their definition (static ports, or
 * `resolvePorts` with validated config). Generic bindings are recomputed from the current
 * edges. Throws `BriarError("flow.not_found")` for an unknown flow id; never throws for
 * document problems (they become diagnostics).
 *
 * When a dynamic node's config is invalid or `resolvePorts` fails, the node gets no ports
 * (`node.ports_unresolved` / `config.*` explain why).
 *
 * @example
 * ```ts
 * const ports = resolveFlowPorts(doc, "flow_p", catalog);
 * ports.nodes.get("n_tpl")?.inputs.map((p) => p.name); // ["name", "style"]
 * ```
 */
export function resolveFlowPorts(doc: ContextDocument, flowId: string, catalog: NodeCatalog): FlowPorts {
  const flow = findFlow(doc, flowId);
  if (!flow) throw flowNotFound(doc, flowId);
  const scope = scopeForFlow(doc, flowId, catalog);
  const nodes = new Map<string, ResolvedNode>();
  for (const node of flow.nodes) {
    if (nodes.has(node.id)) continue; // duplicate ids are reported by validateFlow
    nodes.set(node.id, resolveNode(node, doc, flow, scope, catalog));
  }
  bindGenerics(flow, nodes, scope);
  for (const node of flow.nodes) {
    const r = nodes.get(node.id);
    if (r && node.split && ((node.split.inputs?.length ?? 0) > 0 || (node.split.outputs?.length ?? 0) > 0)) nodes.set(node.id, applySplits(node, r, scope, flow.id));
  }
  return { flowId, nodes };
}

/**
 * Shows split struct ports as one port per member (execution.md §8): an input gets its
 * instance fields, an output its instance and static fields. A path that is not a struct port
 * (any more) stays as it is, with a warning.
 */
function applySplits(node: NodeInstance, r: ResolvedNode, scope: TypeScope, flowId: string): ResolvedNode {
  const resolve = (id: string) => scope.getType(id)?.decl;
  const diagnostics = [...r.diagnostics];
  const expand = (ports: readonly ResolvedPort[], paths: readonly string[], isInput: boolean): { ports: ResolvedPort[]; splits: SplitPort[] } => {
    let out = [...ports];
    const splits: SplitPort[] = [];
    for (const path of [...new Set(paths)].sort((a, b) => a.split(".").length - b.split(".").length || (a < b ? -1 : 1))) {
      const i = out.findIndex((p) => p.name === path);
      const port = out[i];
      const decl = port && port.type.kind === "named" ? resolve(port.type.id) : undefined;
      if (!port || decl?.kind !== "struct") {
        diagnostics.push({
          severity: "warning",
          code: "node.split_invalid",
          message: `${nodeLabel(node, r.definition)} splits ${isInput ? "input" : "output"} "${path}", which is not a struct port. Collapse it.`,
          path: { flowId, nodeId: node.id, port: path },
        });
        continue;
      }
      const layout = structLayout(decl, resolve);
      const fields = isInput ? layout.fields : [...layout.fields, ...[...layout.statics.values()].map((x) => x.field)];
      const members: ResolvedPort[] = fields.map((f) => {
        const m: ResolvedPort = { name: `${path}.${f.name}`, type: f.type, declaredType: f.type, title: `${port.title} ${titleFromName(f.name)}`, hasDefault: false, member: { of: path, field: f.name } };
        if (f.description !== undefined) m.description = f.description;
        if (isInput && !f.static && f.default !== undefined) {
          m.hasDefault = true;
          m.default = f.default;
        }
        return m;
      });
      out = [...out.slice(0, i), ...members, ...out.slice(i + 1)];
      splits.push({ path, type: port.type, fields: fields.map((f) => f.name) });
    }
    return { ports: out, splits };
  };
  const ins = expand(r.inputs, node.split?.inputs ?? [], true);
  const outs = expand(r.outputs, node.split?.outputs ?? [], false);
  return {
    ...r,
    inputs: ins.ports,
    outputs: outs.ports,
    diagnostics,
    split: { inputs: r.inputs, outputs: r.outputs, splitInputs: ins.splits, splitOutputs: outs.splits },
  };
}

function signaturePorts(fields: readonly FieldDecl[]): ResolvedPort[] {
  return fields.map((f) => {
    const p: ResolvedPort = { name: f.name, type: f.type, declaredType: f.type, title: titleFromName(f.name), hasDefault: false };
    if (f.description !== undefined) p.description = f.description;
    return p;
  });
}

function resolveNode(
  node: NodeInstance,
  doc: ContextDocument,
  flow: FlowDocument,
  scope: TypeScope,
  catalog: NodeCatalog,
): ResolvedNode {
  const base = { nodeId: node.id, typeBindings: {}, diagnostics: [] as Diagnostic[] };
  if (node.type === FLOW_INPUT_NODE_TYPE) {
    return { ...base, definition: undefined, inputs: [], outputs: signaturePorts(flow.inputs) };
  }
  if (node.type === FLOW_OUTPUT_NODE_TYPE) {
    return { ...base, definition: undefined, inputs: signaturePorts(flow.outputs), outputs: [] };
  }
  const typeDef = catalog.get(node.type);
  const at = { flowId: flow.id, nodeId: node.id };
  if (!typeDef) {
    base.diagnostics.push({
      severity: "error",
      code: "node.unknown_type",
      message: `${nodeLabel(node, undefined)} uses unknown node type "${node.type}". Load its pack or remove the node.`,
      path: at,
      details: { type: node.type },
    });
    return { ...base, definition: undefined, inputs: [], outputs: [] };
  }
  const def = variantDefinition(typeDef, node.variant);
  if (!def) {
    const names = typeDef.variants?.options.map((o) => o.name) ?? [];
    base.diagnostics.push({
      severity: "error",
      code: "node.unknown_variant",
      message:
        names.length > 0
          ? `${nodeLabel(node, typeDef)} uses variant "${node.variant}", which ${node.type} does not have. Pick one of: ${names.join(", ")}.`
          : `${nodeLabel(node, typeDef)} names variant "${node.variant}", but ${node.type} has no variants. Remove the variant.`,
      path: at,
      details: { type: node.type, variant: node.variant, variants: names },
    });
    return { ...base, definition: undefined, inputs: [], outputs: [] };
  }
  const config = checkConfig(def, node.config, doc, flow, scope, node);
  base.diagnostics.push(...config.diagnostics);
  let inputs: PortMap = def.inputs;
  let outputs: PortMap = def.outputs;
  if (def.resolvePorts) {
    const unresolved = (message: string, code?: string): ResolvedNode => {
      base.diagnostics.push({
        severity: "error",
        code: "node.ports_unresolved",
        message: `${nodeLabel(node, def)} cannot work out its ports: ${message}`,
        path: at,
        ...(code === undefined ? {} : { details: { code } }),
      });
      return { ...base, definition: def, inputs: [], outputs: [] };
    };
    if (!config.ok) return { ...base, definition: def, inputs: [], outputs: [] };
    let result: ReturnType<NonNullable<AnyNodeDefinition["resolvePorts"]>>;
    try {
      result = def.resolvePorts({ config: config.config as never, scope: portScope(doc, flow, scope) });
    } catch (err) {
      return unresolved(err instanceof Error ? err.message : String(err));
    }
    if (typeof result !== "object" || result === null) return unresolved("resolvePorts returned nothing.");
    if ("error" in result) return unresolved(result.error.message, result.error.code);
    inputs = result.inputs ?? {};
    outputs = result.outputs ?? {};
  }
  const pack = catalog.packOf(node.type);
  const qualify = (ref: TypeRef): TypeRef =>
    mapNamedIds(ref, (id) => {
      if (!pack || !isBareName(id)) return id;
      return pack.types.some((t) => t.id === `${pack.name}.${id}`) ? `${pack.name}.${id}` : id;
    });
  const convert = (map: PortMap, isInput: boolean): ResolvedPort[] | string => {
    const out: ResolvedPort[] = [];
    for (const [name, port] of Object.entries(map)) {
      const parts = portParts(port);
      if (!isValidFieldName(name)) return `"${name}" is not a valid port name.`;
      if (!parts) return `port "${name}" has no type.`;
      const declaredType = qualify(parts.spec.ref);
      const p: ResolvedPort = { name, type: declaredType, declaredType, title: parts.title ?? titleFromName(name), hasDefault: false };
      if (parts.description !== undefined) p.description = parts.description;
      if (isInput && parts.default !== undefined) {
        p.hasDefault = true;
        p.default = parts.default;
      }
      if (parts.widget !== undefined) p.widget = parts.widget;
      if (!isInput && typeof parts.line === "string") p.line = parts.line;
      out.push(p);
    }
    return out;
  };
  const ri = convert(inputs, true);
  const ro = convert(outputs, false);
  if (typeof ri === "string" || typeof ro === "string") {
    base.diagnostics.push({
      severity: "error",
      code: "node.ports_unresolved",
      message: `${nodeLabel(node, def)} cannot work out its ports: ${typeof ri === "string" ? ri : ro}`,
      path: at,
    });
    return { ...base, definition: def, inputs: [], outputs: [] };
  }
  if (def.canFail && !ro.some((p) => p.name === ERROR_OUTPUT)) {
    const type: TypeRef = { kind: "named", id: BUILTIN.Error };
    ro.push({ name: ERROR_OUTPUT, type, declaredType: type, title: "Error", description: "Why the node failed. Only set on the failed line.", hasDefault: false });
  }
  return { ...base, definition: def, inputs: ri, outputs: ro };
}

function portScope(doc: ContextDocument, flow: FlowDocument, scope: TypeScope): PortScope {
  return {
    flow: { id: flow.id, inputs: flow.inputs, outputs: flow.outputs, variables: flow.variables },
    globals: doc.globals,
    resolveType: (id) => scope.getType(id)?.decl,
  };
}

function bindGenerics(flow: FlowDocument, nodes: Map<string, ResolvedNode>, scope: TypeScope): void {
  const generic = [...nodes.values()].filter((n) => [...n.inputs, ...n.outputs].some((p) => containsVar(p.declaredType)));
  if (generic.length === 0) return;
  const bindings = new Map<string, TypeBindings>();
  let conflicts = new Map<string, ReturnType<typeof bindTypeVarsAll>["conflicts"]>();
  const portType = (nodeId: string, port: string, side: "inputs" | "outputs"): TypeRef | undefined => {
    const p = nodes.get(nodeId)?.[side].find((x) => x.name === port);
    return p ? substituteTypeVars(p.declaredType, bindings.get(nodeId) ?? {}) : undefined;
  };
  const maxRounds = generic.length + 2;
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    const nextConflicts = new Map<string, ReturnType<typeof bindTypeVarsAll>["conflicts"]>();
    for (const n of generic) {
      const conns: GenericConnection[] = [];
      for (const e of flow.edges) {
        if (e.from.node === e.to.node) continue;
        if (e.to.node === n.nodeId) {
          const p = n.inputs.find((x) => x.name === e.to.port);
          const other = portType(e.from.node, e.from.port, "outputs");
          if (p && other && containsVar(p.declaredType) && !containsVar(other)) {
            conns.push({ port: p.name, direction: "input", pattern: p.declaredType, other });
          }
        }
        if (e.from.node === n.nodeId) {
          const p = n.outputs.find((x) => x.name === e.from.port);
          const other = portType(e.to.node, e.to.port, "inputs");
          if (p && other && containsVar(p.declaredType) && !containsVar(other)) {
            conns.push({ port: p.name, direction: "output", pattern: p.declaredType, other });
          }
        }
      }
      const r = bindTypeVarsAll(conns, (id) => scope.getType(id)?.decl);
      if (!jsonEquals(r.bindings, bindings.get(n.nodeId) ?? {})) changed = true;
      bindings.set(n.nodeId, r.bindings);
      nextConflicts.set(n.nodeId, r.conflicts);
    }
    conflicts = nextConflicts;
    if (!changed) break;
  }
  for (const n of generic) {
    const b = { ...(bindings.get(n.nodeId) ?? {}) };
    // An unconnected var limited by `oneOf` takes its first type, so its value can be typed.
    const limits = new Map<string, TypeRef[]>();
    for (const p of [...n.inputs, ...n.outputs]) collectOneOf(p.declaredType, limits);
    const conflicting = new Set((conflicts.get(n.nodeId) ?? []).map((c) => c.varName));
    for (const [name, oneOf] of limits) if (!(name in b) && !conflicting.has(name) && oneOf[0]) b[name] = oneOf[0];
    n.typeBindings = b;
    for (const p of [...n.inputs, ...n.outputs]) p.type = substituteTypeVars(p.declaredType, b);
    const node = flow.nodes.find((x) => x.id === n.nodeId);
    for (const c of conflicts.get(n.nodeId) ?? []) {
      const label = node ? nodeLabel(node, n.definition) : n.nodeId;
      const message = c.allowed
        ? `${label}: ${c.port} accepts ${c.allowed.map((t) => formatType(t)).join(" or ")}, not ${formatType(c.other)}.`
        : `${label} already uses ${c.varName} = ${formatType(c.bound)}; ${c.port} would need ${c.varName} = ${formatType(c.other)}.`;
      n.diagnostics.push({
        severity: "error",
        code: "node.generic_conflict",
        message,
        path: { flowId: flow.id, nodeId: n.nodeId, port: c.port },
        details: { varName: c.varName, bound: c.bound, other: c.other, ...(c.allowed ? { allowed: c.allowed } : {}) },
      });
    }
  }
}

/** Result of {@link validateNodeConfig}. */
export type ConfigCheckResult =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; diagnostics: Diagnostic[] };

/**
 * Validates a node config against a definition's config fields in the given flow and returns
 * it with defaults applied. Codes: `config.invalid` (missing required, wrong kind, unknown key,
 * out of range), `config.unknown_ref` (missing variable/global/type or wrong type kind),
 * `variable.write_to_readonly` (`cfg.global({ writable: true })` on a readonly global).
 *
 * @example
 * ```ts
 * validateNodeConfig(structMake, { typeId: "ty_char" }, doc, "flow_p", catalog);
 * ```
 */
export function validateNodeConfig(
  def: AnyNodeDefinition,
  config: Record<string, unknown> | undefined,
  doc: ContextDocument,
  flowId: string,
  catalog: NodeCatalog,
): ConfigCheckResult {
  const flow = findFlow(doc, flowId);
  if (!flow) throw flowNotFound(doc, flowId);
  const r = checkConfig(def, config, doc, flow, scopeForFlow(doc, flowId, catalog), undefined);
  return r.ok ? { ok: true, config: r.config } : { ok: false, diagnostics: r.diagnostics };
}

/** Internal config check; `node` (when known) adds `nodeId` to paths and names the node. */
export function checkConfig(
  def: AnyNodeDefinition,
  config: Record<string, unknown> | undefined,
  doc: ContextDocument,
  flow: FlowDocument,
  scope: TypeScope,
  node: NodeInstance | undefined,
): { ok: boolean; config: Record<string, unknown>; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const out: Record<string, unknown> = {};
  const given = config ?? {};
  const at = (field: string) => ({ flowId: flow.id, ...(node ? { nodeId: node.id } : {}), field });
  const invalid = (key: string, problem: string) =>
    diagnostics.push({ severity: "error", code: "config.invalid", message: `${def.type}: config.${key} ${problem}.`, path: at(key) });
  const unknownRef = (key: string, kind: string, id: string, extra = "") =>
    diagnostics.push({
      severity: "error",
      code: "config.unknown_ref",
      message: `${def.type}: ${kind} "${id}" does not exist in this flow${extra}.`,
      path: at(key),
      details: { kind, id },
    });
  const fields = def.config as Record<string, ConfigField>;
  for (const key of Object.keys(given)) {
    if (given[key] !== undefined && !Object.prototype.hasOwnProperty.call(fields, key)) {
      const known = Object.keys(fields);
      invalid(key, `is not a config field of this node${known.length > 0 ? ` (fields: ${known.join(", ")})` : ""}`);
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    let v = given[key];
    if (v === undefined) {
      if (field.default !== undefined) v = field.default;
      else {
        if (field.required) invalid(key, "is required");
        continue;
      }
    }
    out[key] = v;
    switch (field.kind) {
      case "text":
        if (typeof v !== "string") invalid(key, "must be text");
        break;
      case "boolean":
        if (typeof v !== "boolean") invalid(key, "must be true or false");
        break;
      case "int":
        if (!Number.isSafeInteger(v)) invalid(key, "must be a whole number");
        else if (field.min !== undefined && (v as number) < field.min) invalid(key, `must be >= ${field.min}`);
        else if (field.max !== undefined && (v as number) > field.max) invalid(key, `must be <= ${field.max}`);
        break;
      case "choice":
        if (typeof v !== "string" || !(field.choices ?? []).includes(v)) invalid(key, `must be one of ${(field.choices ?? []).join(", ")}`);
        break;
      case "type": {
        const problem = typeRefShapeProblem(v, key);
        if (problem) invalid(key, `must be a type (${problem.path} ${problem.reason})`);
        else if (containsVar(v as TypeRef)) invalid(key, "cannot contain generic types");
        else for (const id of collectNamedIds(v as TypeRef)) if (!scope.getType(id)) unknownRef(key, "type", id);
        break;
      }
      case "typeId": {
        if (typeof v !== "string") {
          invalid(key, "must be a type id");
          break;
        }
        const entry = scope.getType(v);
        const kind = field.typeKind ?? "any";
        if (!entry) unknownRef(key, "type", v);
        else if (kind !== "any" && entry.decl.kind !== kind) unknownRef(key, kind, v, ` (it is ${entry.decl.kind === "enum" ? "an enum" : "a struct"})`);
        break;
      }
      case "ports": {
        if (!Array.isArray(v)) {
          invalid(key, "must be a list of inputs ({ name, type })");
          break;
        }
        const seen = new Set<string>();
        v.forEach((entry: unknown, i: number) => {
          const e = (typeof entry === "object" && entry !== null ? entry : {}) as { name?: unknown; type?: unknown; description?: unknown };
          if (typeof e.name !== "string" || !isValidFieldName(e.name) || RESERVED_FIELD_NAMES.includes(e.name)) {
            invalid(key, `[${i}] needs a valid name (letters, digits and _; start with a letter or _)`);
            return;
          }
          if (seen.has(e.name.toLowerCase())) invalid(key, `has two inputs named "${e.name}"`);
          seen.add(e.name.toLowerCase());
          if (e.description !== undefined && typeof e.description !== "string") invalid(key, `[${i}].description must be text`);
          const problem = typeRefShapeProblem(e.type, `${key}[${i}].type`);
          if (problem) invalid(key, `[${i}] "${e.name}" must have a type (${problem.path} ${problem.reason})`);
          else if (containsVar(e.type as TypeRef)) invalid(key, `[${i}] "${e.name}" cannot have a generic type`);
          else for (const id of collectNamedIds(e.type as TypeRef)) if (!scope.getType(id)) unknownRef(key, "type", id);
        });
        break;
      }
      case "json":
        // Any JSON: the node checks it (resolvePorts).
        if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") invalid(key, "must be JSON");
        break;
      case "flowVariable":
        if (typeof v !== "string") invalid(key, "must be a variable id");
        else if (!flow.variables.some((x) => x.id === v)) unknownRef(key, "variable", v);
        break;
      case "global": {
        if (typeof v !== "string") {
          invalid(key, "must be a global id");
          break;
        }
        const g = doc.globals.find((x) => x.id === v);
        if (!g) unknownRef(key, "global", v);
        else if (field.writable && g.access === "readonly") {
          diagnostics.push({
            severity: "error",
            code: "variable.write_to_readonly",
            message: node
              ? `${nodeLabel(node, def)} writes readonly global "${g.name}". Make the global readwrite or remove the node.`
              : `Global "${g.name}" is readonly. Make it readwrite to write it from a flow.`,
            path: { ...at(key), globalId: g.id },
          });
        }
        break;
      }
    }
  }
  return { ok: diagnostics.length === 0, config: out, diagnostics };
}
