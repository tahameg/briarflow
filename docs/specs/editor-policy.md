# Editor policy

An app that embeds the editor for one purpose decides what its users may change: a host that owns a flow's
signature, its global types or its globals keeps them, and the editor shows them without offering to change them.

```ts
const store = createEditorStore({ backend, contextId, policy: { allows: (c) => c.op !== "global.create" } });
```

- **`EditorPolicy.allows(command)`** is called with full commands (by the store) and with probes, the parts of a
  command a component knows before building it: `{ op: "flow.input.add", flowId }`,
  `{ op: "node.add", flowId, type, config }`, `{ op: "type.rename", typeId }`, `{ op: "global.setValue", globalId }`.
  A policy should answer from what the probe has and allow what it can't judge.
- **The store** refuses a batch with a command the policy doesn't allow: `editor.not_allowed` (`commandIndex`, `op`),
  nothing applied or sent. Undo and redo are not checked (their commands invert ones that were allowed).
- **The components** ask before they offer a command (`usePolicy()` in editor-react):

  | Component | Probe | Not allowed |
  |---|---|---|
  | Input / Output node rows, SignatureEditor | `flow.input.*` / `flow.output.*` with `name` | name and type shown as text, no ×, no "+" row, default locked |
  | Canvas menu, NodePalette, connect menu | `node.add` with `type` (and `config` for variable and global nodes) | entry left out |
  | Variables panel | `flow.variable.*` with `variableId` | read-only row, no "+" |
  | Globals panel | `global.*` with `globalId` | read-only row (value locked), no "+"; GET / SET by `node.add` |
  | Types panel | `type.rename` with `typeId`; `type.defineStruct` with `scope` | read-only view of the type; no add rows for that scope |

- The default is `ALLOW_ALL`. A backend still decides; the policy is the editor's half of the same rule.
