/**
 * Inputs a user declares on a node (`cfg.ports`) and outputs that belong to an execution line (`PortOptions.line`).
 */
import { describe, expect, it } from "vitest";
import { cfg, createCatalog, createCatalogFromDescriptors, createContextDocument, createSequentialIdGenerator, defineNode, definePack, resolveFlowPorts, t } from "@briarflow/core";
import { applyCommands } from "@briarflow/authoring";

const userPorts = defineNode({
  type: "kit.userPorts",
  title: "User ports",
  pure: true,
  config: { inputs: cfg.ports({ title: "Inputs" }) },
  outputs: { n: t.int() },
  resolvePorts: ({ config }) => ({ inputs: Object.fromEntries(config.inputs.map((p) => [p.name, t.fromRef(p.type)])), outputs: { n: t.int() } }),
  run: ({ inputs }) => ({ n: Object.keys(inputs).length }),
});
const lines = defineNode({
  type: "kit.lines",
  title: "Lines",
  outputs: { a: { type: t.string(), line: "left" }, b: { type: t.string(), line: "right" } },
  control: { kind: "route", outputs: ["left", "right"], route: () => "left" },
  run: () => ({ a: "A", b: "B" }),
});
const catalog = createCatalog([definePack({ name: "kit", version: "1.0.0", nodes: [userPorts, lines] })]);
const ids = () => ({ catalog, idGenerator: createSequentialIdGenerator() });
const base = () => {
  const r = applyCommands(createContextDocument({ name: "x" }), [{ op: "flow.create", id: "flow_f", name: "F", inputNodeId: "n_in", outputNodeId: "n_out" }], ids());
  if (!r.ok) throw r.error;
  return r.doc;
};

describe("cfg.ports", () => {
  it("declared inputs become the node's inputs; shorthand types are stored as types", () => {
    const r = applyCommands(base(), [{ op: "node.add", flowId: "flow_f", id: "n_u", type: "kit.userPorts", position: { x: 0, y: 0 }, config: { inputs: [{ name: "petName", type: "string" }, { name: "age", type: "int" }] } }], ids());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const node = r.doc.flows[0]!.nodes.find((n) => n.id === "n_u")!;
    expect((node.config!["inputs"] as { type: unknown }[])[0]!.type).toEqual({ kind: "primitive", name: "string" });
    const ports = resolveFlowPorts(r.doc, "flow_f", catalog).nodes.get("n_u")!;
    expect(ports.inputs.map((p) => p.name)).toEqual(["petName", "age"]);
  });

  it("refuses bad names, duplicates and unknown types", () => {
    for (const inputs of [[{ name: "1x", type: "string" }], [{ name: "a", type: "string" }, { name: "A", type: "int" }], [{ name: "a", type: { kind: "named", id: "ty_nope" } }], "nope"]) {
      const r = applyCommands(base(), [{ op: "node.add", flowId: "flow_f", id: "n_u", type: "kit.userPorts", position: { x: 0, y: 0 }, config: { inputs } }], ids());
      expect(r.ok).toBe(false);
    }
  });

  it("defaults to no inputs, and descriptors carry the kind", () => {
    const r = applyCommands(base(), [{ op: "node.add", flowId: "flow_f", id: "n_u", type: "kit.userPorts", position: { x: 0, y: 0 } }], ids());
    expect(r.ok).toBe(true);
    const d = catalog.descriptors().find((x) => x.type === "kit.userPorts")!;
    expect(d.config.find((c) => c.name === "inputs")?.kind).toBe("ports");
  });
});

describe("outputs on an execution line", () => {
  it("keep their line in resolved ports and through descriptors", () => {
    const r = applyCommands(base(), [{ op: "node.add", flowId: "flow_f", id: "n_l", type: "kit.lines", position: { x: 0, y: 0 } }], ids());
    if (!r.ok) throw r.error;
    const ports = resolveFlowPorts(r.doc, "flow_f", catalog).nodes.get("n_l")!;
    expect(ports.outputs.map((p) => [p.name, p.line])).toEqual([["a", "left"], ["b", "right"]]);
    const remote = createCatalogFromDescriptors({ packs: [{ name: "kit", version: "1.0.0", namespaces: ["kit"] } as never], nodes: catalog.descriptors(), types: [] });
    expect((remote.get("kit.lines")!.outputs as Record<string, { line?: string }>)["b"]!.line).toBe("right");
  });
});
