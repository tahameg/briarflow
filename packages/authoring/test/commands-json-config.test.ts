/**
 * `cfg.json`: a document a host's own editor makes (a drawing, a layout), kept on the node; the node checks it.
 */
import { describe, expect, it } from "vitest";
import { cfg, createCatalog, createCatalogFromDescriptors, createContextDocument, createSequentialIdGenerator, defineNode, definePack, resolveFlowPorts, t } from "@briarflow/core";
import { applyCommands } from "@briarflow/authoring";

const drawing = defineNode({
  type: "kit.drawing",
  title: "Drawing",
  pure: true,
  config: { drawing: cfg.json<{ layers: unknown[] }>({ title: "Drawing" }) },
  outputs: { n: t.int() },
  resolvePorts: ({ config }) => {
    const layers = config.drawing?.layers;
    if (layers !== undefined && !Array.isArray(layers)) return { error: { code: "kit.bad_drawing", message: "layers must be a list" } };
    return { outputs: { n: t.int() } };
  },
  run: ({ config }) => ({ n: config.drawing?.layers.length ?? 0 }),
});
const catalog = createCatalog([definePack({ name: "kit", version: "1.0.0", nodes: [drawing] })]);
const ids = () => ({ catalog, idGenerator: createSequentialIdGenerator() });
const base = () => {
  const r = applyCommands(createContextDocument({ name: "x" }), [{ op: "flow.create", id: "flow_f", name: "F", inputNodeId: "n_in", outputNodeId: "n_out" }], ids());
  if (!r.ok) throw r.error;
  return r.doc;
};

describe("cfg.json", () => {
  it("is optional and keeps any JSON as it is", () => {
    const value = { layers: [{ kind: "rect", x: 1, nested: { a: [true, null, "ş"] } }] };
    const r = applyCommands(
      base(),
      [
        { op: "node.add", flowId: "flow_f", id: "n_d", type: "kit.drawing", position: { x: 0, y: 0 } },
        { op: "node.setConfig", flowId: "flow_f", nodeId: "n_d", config: { drawing: value } },
      ],
      ids(),
    );
    if (!r.ok) throw r.error;
    expect(r.doc.flows[0]!.nodes.find((n) => n.id === "n_d")!.config).toEqual({ drawing: value });
  });

  it("the node's own check reports a bad document as a diagnostic", () => {
    const r = applyCommands(base(), [{ op: "node.add", flowId: "flow_f", id: "n_d", type: "kit.drawing", position: { x: 0, y: 0 }, config: { drawing: { layers: 3 } } }], ids());
    if (!r.ok) throw r.error;
    const node = resolveFlowPorts(r.doc, "flow_f", catalog).nodes.get("n_d")!;
    expect(node.diagnostics.some((d) => d.message.includes("layers must be a list"))).toBe(true);
  });

  it("travels in descriptors", () => {
    const d = catalog.descriptors().find((x) => x.type === "kit.drawing")!;
    expect(d.config.find((c) => c.name === "drawing")?.kind).toBe("json");
    const remote = createCatalogFromDescriptors({ packs: [{ name: "kit", version: "1.0.0", namespaces: ["kit"] } as never], nodes: catalog.descriptors(), types: [] });
    expect((remote.get("kit.drawing")!.config as Record<string, { kind: string }>)["drawing"]!.kind).toBe("json");
  });
});
