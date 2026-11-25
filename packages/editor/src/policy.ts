/**
 * What an editor offers (docs/specs/editor-policy.md): an app that embeds the editor for one purpose says which
 * commands its users may make. The components hide or lock what isn't allowed (a "+" row, a rename field, a palette
 * entry, a menu item), and the store refuses it, so an embedding can't be talked into it from the console either.
 * The backend still decides: a policy is the editor's half of the same rule.
 */
import type { Command, CommandOp } from "@briarflow/authoring";

/** A command, or the parts of one a component knows before it builds it (`{ op: "flow.input.add", flowId }`). */
export type CommandProbe = { op: CommandOp } & Readonly<Record<string, unknown>>;

/**
 * @example
 * ```ts
 * // A flow whose signature and global types belong to the host app.
 * const policy: EditorPolicy = {
 *   allows: (c) => !c.op.startsWith("flow.input.") && !(c.op.startsWith("type.") && (c.scope as { kind?: string })?.kind === "global"),
 * };
 * const store = createEditorStore({ backend, contextId, policy });
 * ```
 */
export interface EditorPolicy {
  /** Whether users may make this command here. Called with probes (partial commands) and with full commands. */
  allows(command: CommandProbe): boolean;
}

/** The default: everything the document model allows. */
export const ALLOW_ALL: EditorPolicy = { allows: () => true };

/** `allows` for a full command (the store's check). */
export const allowsCommand = (policy: EditorPolicy, command: Command): boolean => policy.allows(command as unknown as CommandProbe);
