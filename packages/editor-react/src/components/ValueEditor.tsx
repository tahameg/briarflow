/**
 * Constant-value widgets by type (design-system.md §7 "Constant value widgets"): text,
 * textarea, password, number, checkbox, enum select, optional "set" box, media chip/upload,
 * JSON editor for json, structs and lists (on a node it opens from a preview button).
 */
import { useEffect, useId, useState } from "react";
import type { KeyboardEvent } from "react";
import type { TypeRef, TypeScope } from "@briarflow/core";
import { builtinView, formatBytes, initialValue, isMediaRef, jsonErrorLocation, mediaHref, previewValue, widgetKind } from "../values.js";
import { formatToMime, mediaValue, type MediaKind, type MediaRef } from "@briarflow/core";
import { useMediaEntry } from "../context.js";
import { SecretPicker } from "./Vault.js";

/** Props of {@link ValueEditor}. */
export interface ValueEditorProps {
  type: TypeRef;
  /** Current value (`undefined` = none stored). */
  value: unknown;
  /** Called with the new value when the user commits (blur / Enter / change for toggles). */
  onCommit: (value: unknown) => void;
  /** Called when the user clears a stored value (×). Hidden when absent. */
  onClear?: (() => void) | undefined;
  scope?: TypeScope | undefined;
  /** Port widget hint (`textarea`, `password`, `slider`, `color`). */
  widget?: string | undefined;
  /** Accessible label of the control. */
  label: string;
  /** Inline on a node: smaller; structured values show a preview that opens the JSON editor. */
  compact?: boolean;
  /** Placeholder for an empty value (e.g. the port default). */
  placeholder?: string | undefined;
  disabled?: boolean;
  invalid?: boolean;
  mediaUrl?: ((mediaId: string) => string) | undefined;
  uploadMedia?: ((file: File) => Promise<MediaRef>) | undefined;
}

const stop = (e: KeyboardEvent) => e.stopPropagation();

/**
 * Edits a value of `type`.
 *
 * @example
 * ```tsx
 * <ValueEditor type={{ kind: "primitive", name: "string" }} value="Aria" label="name" onCommit={(v) => …} />
 * ```
 */
export function ValueEditor(props: ValueEditorProps) {
  // An optional secret needs no "set" box: picking nothing is no secret.
  if (props.type.kind === "optional" && widgetKind(props.type.of, props.scope) === "secret") return <SecretValue {...props} type={props.type.of} />;
  const kind = widgetKind(props.type, props.scope);
  const cls = (base: string) => [base, props.compact ? "bf-input--compact" : "", props.invalid ? "bf-input--invalid" : "", "nodrag"].filter(Boolean).join(" ");
  switch (kind) {
    case "text":
      return <TextValue {...props} cls={cls} />;
    case "textStruct": {
      // A Text value is { value }; its multiline hint is a static field of the type.
      const view = builtinView(props.type, props.scope);
      const text = typeof props.value === "object" && props.value !== null ? (props.value as { value?: unknown }).value : undefined;
      return (
        <TextValue
          {...props}
          cls={cls}
          value={typeof text === "string" ? text : undefined}
          multiline={view?.statics.get("multiline") === true}
          maxLength={numberOrUndefined(view?.statics.get("maxLength"))}
          onCommit={(v) => props.onCommit({ value: v })}
        />
      );
    }
    case "int":
    case "float":
      return <NumberValue {...props} int={kind === "int"} cls={cls} />;
    case "boolean":
      return (
        <input
          type="checkbox"
          className="bf-check__box nodrag"
          aria-label={props.label}
          checked={props.value === true}
          disabled={props.disabled}
          onChange={(e) => props.onCommit(e.target.checked)}
        />
      );
    case "enum": {
      const t = props.type;
      const decl = t.kind === "named" ? props.scope?.getType(t.id)?.decl : undefined;
      const members = decl?.kind === "enum" ? decl.members : [];
      const current = typeof props.value === "string" ? props.value : "";
      return (
        <select
          className={cls("bf-input bf-input--select")}
          aria-label={props.label}
          value={current}
          disabled={props.disabled}
          onChange={(e) => props.onCommit(e.target.value)}
          onKeyDown={stop}
        >
          {/* Unset: the default member, by its label (the placeholder is a preview, which quotes strings). */}
          {current === "" ? <option value="">{enumPlaceholder(props.placeholder, members)}</option> : null}
          {members.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label ?? m.value}
            </option>
          ))}
        </select>
      );
    }
    case "optional":
      return <OptionalValue {...props} />;
    case "media": {
      const view = builtinView(props.type, props.scope);
      const kind = view?.mediaKind ?? "file";
      const data = typeof props.value === "object" && props.value !== null ? (props.value as { data?: unknown }).data : undefined;
      const formats = view?.statics.get("formats");
      const limits = {
        mimes: Array.isArray(formats) ? formats.map((f) => formatToMime(String(f))) : [],
        maxBytes: numberOrUndefined(view?.statics.get("maxBytes")),
        kind,
      };
      // The value itself knows its type and file name: an image shows as a picture even before the media entry loads.
      const full = typeof props.value === "object" && props.value !== null ? (props.value as { mime?: unknown; meta?: { filename?: unknown } }) : undefined;
      const known = { kind, ...(typeof full?.mime === "string" && full.mime ? { mime: full.mime } : {}), ...(typeof full?.meta?.filename === "string" ? { filename: full.meta.filename } : {}) };
      return <MediaValue {...props} value={data} limits={limits} known={known} onUpload={(ref, file) => describeUpload(kind, ref, file).then(props.onCommit)} />;
    }
    case "binary":
      return <MediaValue {...props} onUpload={async (ref) => props.onCommit(ref)} />;
    case "unbound":
      return <span className="bf-value-note">connect first</span>;
    case "secret":
      return <SecretValue {...props} />;
    case "json": {
      // A Json value is { text }: edited as the JSON it holds.
      const text = typeof props.value === "object" && props.value !== null ? (props.value as { text?: unknown }).text : undefined;
      let doc: unknown = undefined;
      try {
        doc = typeof text === "string" ? JSON.parse(text) : undefined;
      } catch {
        doc = text;
      }
      const inner = { ...props, value: doc, onCommit: (v: unknown) => props.onCommit({ text: JSON.stringify(v ?? null) }) };
      if (props.compact) return <CompactJson {...inner} cls={cls} />;
      return <JsonValue {...inner} cls={cls} />;
    }
    case "struct":
    case "list":
    case "unknown":
      if (props.compact) return <CompactJson {...props} cls={cls} />;
      return <JsonValue {...props} cls={cls} />;
  }
}

function SecretValue(props: ValueEditorProps) {
  // A Secret value is { name }; which secrets fit is its type's static field kind.
  const kind = builtinView(props.type, props.scope)?.statics.get("kind");
  const name = typeof props.value === "object" && props.value !== null ? (props.value as { name?: unknown }).name : undefined;
  return (
    <SecretPicker
      value={typeof name === "string" ? name : undefined}
      kind={kind === "apiKey" || kind === "text" || kind === "number" || kind === "json" ? kind : undefined}
      label={props.label}
      compact={props.compact === true}
      disabled={props.disabled === true}
      onChange={(picked) => (picked !== undefined ? props.onCommit({ name: picked }) : props.onClear ? props.onClear() : props.onCommit(null))}
    />
  );
}

const numberOrUndefined = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** What a media struct type allows (its static fields), checked before uploading. */
interface UploadLimits {
  mimes: readonly string[];
  maxBytes: number | undefined;
  kind: MediaKind;
}

function uploadProblem(file: File, limits: UploadLimits | undefined): string | undefined {
  if (!limits) return undefined;
  const mime = file.type.toLowerCase();
  const prefix = { image: "image/", video: "video/", audio: "audio/", model3d: "model/", file: "" }[limits.kind];
  if (mime !== "" && prefix !== "" && !mime.startsWith(prefix) && !(limits.kind === "model3d" && mime === "application/octet-stream")) {
    return `${file.name} is ${mime}, not a${limits.kind === "image" || limits.kind === "audio" ? "n" : ""} ${limits.kind}.`;
  }
  if (limits.mimes.length > 0 && mime !== "" && !limits.mimes.includes(mime)) return `${file.name} is ${mime}; this type takes ${limits.mimes.join(", ")}.`;
  if (limits.maxBytes !== undefined && file.size > limits.maxBytes) return `${file.name} is ${formatBytes(file.size)}; this type takes at most ${formatBytes(limits.maxBytes)}.`;
  return undefined;
}

function TextValue(props: ValueEditorProps & { cls: (base: string) => string; multiline?: boolean; maxLength?: number | undefined }) {
  const { value, onCommit, widget, label, disabled, placeholder, cls } = props;
  const text = typeof value === "string" ? value : "";
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const multiline = widget === "textarea" || props.multiline === true;
  const commit = () => {
    if (draft !== text || value === undefined) onCommit(draft);
  };
  if (multiline) {
    return (
      <textarea
        className={cls("bf-input bf-input--textarea nowheel")}
        aria-label={label}
        rows={props.compact ? 2 : 3}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        maxLength={props.maxLength}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={stop}
      />
    );
  }
  return (
    <input
      className={cls("bf-input")}
      type={widget === "password" ? "password" : "text"}
      aria-label={label}
      value={draft}
      disabled={disabled}
      placeholder={placeholder}
      maxLength={props.maxLength}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setDraft(text);
      }}
    />
  );
}

function NumberValue(props: ValueEditorProps & { int: boolean; cls: (base: string) => string }) {
  const { type, value, onCommit, label, disabled, placeholder, int, cls } = props;
  const text = typeof value === "number" ? String(value) : "";
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const c = type.kind === "primitive" && (type.name === "int" || type.name === "float") ? type.constraints : undefined;
  const commit = () => {
    if (draft.trim() === "") return setDraft(text);
    let n = Number(draft);
    if (!Number.isFinite(n)) return setDraft(text);
    if (int) n = Math.round(n);
    if (c?.min !== undefined) n = Math.max(c.min, n);
    if (c?.max !== undefined) n = Math.min(c.max, n);
    setDraft(String(n));
    if (n !== value) onCommit(n);
  };
  const step = (d: number) => {
    let n = (typeof value === "number" ? value : 0) + d;
    if (c?.min !== undefined) n = Math.max(c.min, n);
    if (c?.max !== undefined) n = Math.min(c.max, n);
    onCommit(n);
  };
  return (
    <span className="bf-number">
      <input
        className={cls("bf-input")}
        type="number"
        inputMode={int ? "numeric" : "decimal"}
        step={int ? 1 : 0.1}
        min={c?.min}
        max={c?.max}
        aria-label={label}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") commit();
        }}
      />
      {int && !props.compact ? (
        <>
          <button type="button" className="bf-stepper nodrag" aria-label={`Decrease ${label}`} disabled={disabled} onClick={() => step(-1)}>
            −
          </button>
          <button type="button" className="bf-stepper nodrag" aria-label={`Increase ${label}`} disabled={disabled} onClick={() => step(1)}>
            +
          </button>
        </>
      ) : null}
    </span>
  );
}

function OptionalValue(props: ValueEditorProps) {
  const inner = props.type.kind === "optional" ? props.type.of : props.type;
  const isSet = props.value !== null && props.value !== undefined;
  const id = useId();
  return (
    <span className="bf-optional">
      <input
        id={id}
        type="checkbox"
        className="bf-check__box nodrag"
        aria-label={`Set ${props.label}`}
        title="set"
        checked={isSet}
        disabled={props.disabled}
        onChange={(e) => props.onCommit(e.target.checked ? initialValue(inner, props.scope) : null)}
      />
      {isSet ? <ValueEditor {...props} type={inner} /> : <span className="bf-value-note">none</span>}
    </span>
  );
}

function enumPlaceholder(placeholder: string | undefined, members: readonly { value: string; label?: string }[]): string {
  if (placeholder === undefined) return "—";
  const bare = /^"(.*)"$/.exec(placeholder)?.[1] ?? placeholder;
  const m = members.find((x) => x.value === bare);
  return m ? `${m.label ?? m.value} (default)` : bare;
}

function MediaValue(props: ValueEditorProps & { onUpload: (ref: MediaRef, file: File) => Promise<void>; limits?: UploadLimits; known?: { kind: string; mime?: string; filename?: string } }) {
  const { value, onUpload, onClear, label, disabled, mediaUrl, uploadMedia, compact, limits, known } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const ref = isMediaRef(value) ? value : undefined;
  const entry = useMediaEntry(ref);
  const href = ref ? mediaHref(ref, mediaUrl) : undefined;
  return (
    <span className="bf-media">
      {ref ? (
        <span className={compact ? "bf-media__chip bf-media__chip--compact" : "bf-media__chip"} title={entry?.meta?.filename ?? known?.filename ?? ref.mediaId}>
          {href && (entry ? entry.mime.startsWith("image/") : known?.kind === "image" || known?.mime?.startsWith("image/")) ? (
            <img className={compact ? "bf-media__thumb bf-media__thumb--compact" : "bf-media__thumb"} src={href} alt={entry?.meta?.filename ?? known?.filename ?? label} />
          ) : null}
          {compact ? null : (
            <span className="bf-code">
              {entry ? `${entry.meta?.filename ?? entry.mime}${entry.bytes !== undefined ? ` · ${formatBytes(entry.bytes)}` : ""}` : (known?.filename ?? (known?.kind === "image" ? "" : ref.mediaId))}
            </span>
          )}
        </span>
      ) : (
        <span className="bf-value-note">{compact ? "media" : "no file"}</span>
      )}
      {uploadMedia ? (
        <label className="bf-button bf-button--secondary bf-button--sm bf-media__pick nodrag" title={compact ? "Upload a file" : undefined}>
          {busy ? (compact ? "…" : "Uploading…") : compact ? "↑" : "Choose file"}
          <input
            type="file"
            className="bf-visually-hidden"
            aria-label={`Upload ${label}`}
            accept={limits && limits.mimes.length > 0 ? limits.mimes.join(",") : undefined}
            disabled={disabled || busy}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              const problem = uploadProblem(file, limits);
              if (problem) {
                setError(problem);
                return;
              }
              setBusy(true);
              setError(undefined);
              try {
                await onUpload(await uploadMedia(file), file);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
      ) : null}
      {ref && onClear && !compact ? (
        <button type="button" className="bf-button bf-button--ghost bf-button--sm bf-row-x" aria-label={`Clear ${label}`} onClick={onClear}>
          ×
        </button>
      ) : null}
      {error ? <span className="bf-field__error">{error}</span> : null}
    </span>
  );
}

/** On a node: a preview button that opens the JSON editor under it. */
function CompactJson(props: ValueEditorProps & { cls: (base: string) => string }) {
  const [open, setOpen] = useState(false);
  const kind = widgetKind(props.type, props.scope);
  const preview =
    props.value === undefined
      ? (props.placeholder ?? "—")
      : kind === "list" && Array.isArray(props.value)
        ? `${props.value.length} items`
        : previewValue(props.value, 24);
  return (
    <span className="bf-json-compact nodrag">
      <button
        type="button"
        className="bf-value-note bf-code bf-json-compact__toggle"
        aria-expanded={open}
        aria-label={`Edit ${props.label} as JSON`}
        disabled={props.disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? "▾ " : "▸ "}
        {preview}
      </button>
      {open ? <JsonValue {...props} compact={false} cls={(base) => props.cls(base).replace("bf-input--compact", "")} /> : null}
    </span>
  );
}

/**
 * json, structs and lists: a JSON textarea with a live syntax check. Empty values start from a skeleton of the type (not
 * stored until edited); valid JSON is pretty-printed on blur; parse errors name line and column.
 */
function JsonValue(props: ValueEditorProps & { cls: (base: string) => string }) {
  const { value, onCommit, label, disabled, cls, placeholder, type, scope } = props;
  const kind = widgetKind(type, scope);
  const skeleton = kind === "unknown" ? "" : JSON.stringify(initialValue(type, scope), null, 2);
  const text = value === undefined ? skeleton : JSON.stringify(value, null, 2);
  const [draft, setDraft] = useState(text);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    setDraft(text);
    setError(undefined);
  }, [text]);
  const commit = () => {
    if (draft.trim() === "" || draft === text) return;
    try {
      const parsed: unknown = JSON.parse(draft);
      setError(undefined);
      setDraft(JSON.stringify(parsed, null, 2));
      onCommit(parsed);
    } catch {
      const where = jsonErrorLocation(draft);
      setError(`Not valid JSON${where ? ` (${where})` : ""}. Use double quotes for keys and strings.`);
    }
  };
  const rows = Math.min(10, Math.max(3, draft.split("\n").length));
  return (
    <span className="bf-json">
      <textarea
        className={cls("bf-input bf-input--textarea bf-code nowheel")}
        aria-label={`${label} (JSON)`}
        aria-invalid={error ? true : undefined}
        rows={rows}
        value={draft}
        disabled={disabled}
        placeholder={placeholder ?? "JSON"}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(syntaxError(e.target.value));
        }}
        onBlur={commit}
        onKeyDown={stop}
        spellCheck={false}
      />
      {error ? (
        <span className="bf-field__error" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}

/** Live check while typing: the parse error with line and column, or undefined. */
function syntaxError(draft: string): string | undefined {
  if (draft.trim() === "") return undefined;
  try {
    JSON.parse(draft);
    return undefined;
  } catch {
    const where = jsonErrorLocation(draft);
    return `Not valid JSON${where ? ` (${where})` : ""}. Use double quotes for keys and strings.`;
  }
}

/** A media struct value for an uploaded file: its mime, size, name and (pictures) dimensions. */
async function describeUpload(kind: MediaKind, ref: MediaRef, file: File) {
  const meta: { filename: string; width?: number; height?: number } = { filename: file.name };
  if (kind === "image" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      meta.width = bitmap.width;
      meta.height = bitmap.height;
      bitmap.close();
    } catch {
      // Not decodable here (e.g. an SVG in some browsers): the size stays unknown.
    }
  }
  return mediaValue(kind, ref, { mime: file.type || "application/octet-stream", bytes: file.size, meta });
}
