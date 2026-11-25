/**
 * Inputs a user declares on a node (`cfg.ports`, node-api.md §4): the commands that add, rename,
 * retype and remove one. A rename or removal also moves or drops the wire on that input, in the
 * same batch, so one undo puts everything back.
 */
import type { Command } from "@briarflow/authoring";
import type { AnyNodeDefinition, PortDecl, TypeRef } from "@briarflow/core";
import { nextName } from "./fields.js";

/** The node's `cfg.ports` field: its key, or undefined when it has none. */
export function portsField(def: AnyNodeDefinition | undefined): string | undefined {
  const fields = (def?.config ?? {}) as Record<string, { kind?: string }>;
  return Object.keys(fields).find((k) => fields[k]?.kind === "ports");
}

/** The declared inputs in a node's config. */
export function declaredPorts(config: Readonly<Record<string, unknown>> | undefined, key: string): PortDecl[] {
  const v = config?.[key];
  return Array.isArray(v) ? (v as PortDecl[]).filter((e) => e && typeof e.name === "string") : [];
}

/** The wire feeding an input, as the canvas knows it. */
export interface InputWire {
  edgeId: string;
  nodeId: string;
  port: string;
}

interface Target {
  flowId: string;
  nodeId: string;
  config: Readonly<Record<string, unknown>> | undefined;
  key: string;
}

const STRING: TypeRef = { kind: "primitive", name: "string" };

const setConfig = (t: Target, ports: PortDecl[]): Command => ({ op: "node.setConfig", flowId: t.flowId, nodeId: t.nodeId, config: { ...(t.config ?? {}), [t.key]: ports } });

/** Adds an input (`input1`, `input2`… of type string); returns the commands and the new name. */
export function addPort(t: Target, prefix = "input"): { commands: Command[]; name: string } {
  const ports = declaredPorts(t.config, t.key);
  const name = nextName(prefix, ports.map((p) => p.name));
  return { commands: [setConfig(t, [...ports, { name, type: STRING }])], name };
}

export function removePort(t: Target, name: string, wire?: InputWire): Command[] {
  const ports = declaredPorts(t.config, t.key).filter((p) => p.name !== name);
  return [...(wire ? [{ op: "edge.disconnect", flowId: t.flowId, edgeId: wire.edgeId } as Command] : []), setConfig(t, ports)];
}

export function renamePort(t: Target, name: string, newName: string, wire?: InputWire): Command[] {
  if (newName === name) return [];
  const ports = declaredPorts(t.config, t.key).map((p) => (p.name === name ? { ...p, name: newName } : p));
  return [
    ...(wire ? [{ op: "edge.disconnect", flowId: t.flowId, edgeId: wire.edgeId } as Command] : []),
    setConfig(t, ports),
    ...(wire ? [{ op: "edge.connect", flowId: t.flowId, from: { node: wire.nodeId, port: wire.port }, to: { node: t.nodeId, port: newName } } as Command] : []),
  ];
}

/** Retypes an input, keeping its wire (`keepWire`, the batch fails when the new type refuses it) or dropping it. */
export function retypePort(t: Target, name: string, type: TypeRef | string, wire?: InputWire, keepWire = true): Command[] {
  const ports = declaredPorts(t.config, t.key).map((p) => (p.name === name ? { ...p, type: type as TypeRef } : p)); // shorthand is turned into a type by node.setConfig
  const drop: Command[] = wire ? [{ op: "edge.disconnect", flowId: t.flowId, edgeId: wire.edgeId } as Command] : [];
  const back: Command[] = wire && keepWire ? [{ op: "edge.connect", flowId: t.flowId, from: { node: wire.nodeId, port: wire.port }, to: { node: t.nodeId, port: name } } as Command] : [];
  return [...drop, setConfig(t, ports), ...back];
}

export function describePort(t: Target, name: string, description: string): Command[] {
  const ports = declaredPorts(t.config, t.key).map((p) => {
    if (p.name !== name) return p;
    const { description: _old, ...rest } = p;
    return description.trim() ? { ...rest, description } : rest;
  });
  return [setConfig(t, ports)];
}
