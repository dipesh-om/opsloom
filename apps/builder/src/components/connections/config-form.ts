// Pure logic of the Connections page: the manifest-driven config form, the draft to `InflowConnectionInput` step,
// refusal text, the test-result badge and the OAuth landing / redirect checks. No React here (unit-tested by node:test).
//
// Security notes (spec 02 §3, Task 15): `config` is NON-secret and shown as typed; the connection secret is a separate
// write-only value that never enters any of these types. Text that came from the server or from a URL is only ever
// returned as capped plain text for React to escape; nothing here builds markup or navigates.
import {
  InflowConnectionInputSchema,
  validate,
  type ConnectionTestResult,
  type InflowConnection,
  type InflowConnectionInput,
  type InflowConnectorManifest,
  type TypeSchema,
  isRecord,
} from "@wb/types";
import { asPlatformError, describeError } from "../../lib/errors.ts";

// ---------------------------------------------------------------------------------------------------------------- fields

export type ConfigField = { key: string; label: string; kind: "text" | "url" | "number" | "boolean" | "select"; required: boolean; options?: string[] };

const jsonTypes = (s: TypeSchema): string[] => (Array.isArray(s.type) ? s.type : [s.type]);

function kindOf(p: TypeSchema): { kind: ConfigField["kind"]; options?: string[] } {
  const xt = p["x-wb-type"];
  const enumStrings = Array.isArray(p.enum) ? p.enum.filter((e): e is string => typeof e === "string") : [];
  const options = Array.isArray(p["x-wb-options"]) ? p["x-wb-options"].filter((o): o is string => typeof o === "string") : enumStrings;
  if (xt === "select" || Array.isArray(p.enum)) return { kind: "select", options };
  if (xt === "boolean" || jsonTypes(p)[0] === "boolean") return { kind: "boolean" };
  if (xt === "number" || xt === "currency" || jsonTypes(p).includes("number")) return { kind: "number" };
  if (xt === "url") return { kind: "url" };
  return { kind: "text" };
}

/** The form fields of a connector manifest's `configSchema`, in property order. Labels fall back to the key. */
export function configFields(schema: TypeSchema): ConfigField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  return Object.entries(schema.properties).map(([key, p]) => {
    const k = kindOf(p);
    const title = typeof p.title === "string" && p.title.trim() !== "" ? p.title : key;
    return { key, label: title, kind: k.kind, required: required.has(key), ...(k.options ? { options: k.options } : {}) };
  });
}

/** Help text per field (the schema's `description`), for fields that have one. */
export function configHelp(schema: TypeSchema): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(schema) || !isRecord(schema.properties)) return out;
  for (const [key, p] of Object.entries(schema.properties)) if (typeof p.description === "string" && p.description.trim()) out[key] = p.description;
  return out;
}

/** The connector authenticates with a stored secret (key, token, password, client secret). */
export function needsSecret(m: Pick<InflowConnectorManifest, "auth">): boolean {
  return m.auth.some((a) => a !== "none" && a !== "oauth2_authorization_code");
}

/** The connector is connected through the OAuth authorisation-code flow. */
export function usesOauth(m: Pick<InflowConnectorManifest, "auth">): boolean {
  return m.auth.includes("oauth2_authorization_code");
}

// 02 §3 names `:provider` without listing the values; H's providers (`google`, `hubspot`) belong to the connectors
// `google_sheets` and `hubspot`.
const PROVIDERS: Readonly<Record<string, string>> = { google_sheets: "google", hubspot: "hubspot" };
export function oauthProviderFor(connectorKey: string): string | null {
  return Object.hasOwn(PROVIDERS, connectorKey) ? (PROVIDERS[connectorKey] as string) : null;
}

// ---------------------------------------------------------------------------------------------------------------- drafts

type FieldValue = string | boolean;
export type ConnectionDraft = {
  connectorKey: string;
  name: string;
  /** One entry per manifest field: text for everything but booleans. */
  values: Record<string, FieldValue>;
  /** Saved config keys the form has no field for (kept on save, so an edit never drops them). */
  extra: Record<string, unknown>;
  /** Boolean fields the saved config carried (an explicit `false` is kept; an untouched one is left out). */
  explicit: string[];
};

const blankValues = (fields: ConfigField[]): Record<string, FieldValue> =>
  Object.fromEntries(fields.map((f) => [f.key, f.kind === "boolean" ? false : f.kind === "select" && f.required ? (f.options?.[0] ?? "") : ""]));

export function emptyDraft(connectorKey: string, fields: ConfigField[]): ConnectionDraft {
  return { connectorKey, name: "", values: blankValues(fields), extra: {}, explicit: [] };
}

/** A new connector: fresh values, the name typed so far is kept. */
export function withConnector(d: ConnectionDraft, connectorKey: string, fields: ConfigField[]): ConnectionDraft {
  return { ...emptyDraft(connectorKey, fields), name: d.name };
}

export function draftFromConnection(c: InflowConnection, fields: ConfigField[]): ConnectionDraft {
  const values = blankValues(fields);
  const known = new Set(fields.map((f) => f.key));
  const explicit: string[] = [];
  for (const f of fields) {
    if (!Object.hasOwn(c.config, f.key)) continue;
    const v = c.config[f.key];
    if (f.kind === "boolean") {
      values[f.key] = v === true;
      explicit.push(f.key);
    } else if (typeof v === "string") values[f.key] = v;
    else if (typeof v === "number" || typeof v === "bigint") values[f.key] = String(v);
  }
  const extra = Object.fromEntries(Object.entries(c.config).filter(([k]) => !known.has(k)));
  return { connectorKey: c.connectorKey, name: c.name, values, extra, explicit };
}

const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** Whether the draft differs from the one the saved connection produces (extras are not editable, so not compared). */
export function draftDirty(a: ConnectionDraft, saved: ConnectionDraft): boolean {
  return stable([a.connectorKey, a.name, a.values]) !== stable([saved.connectorKey, saved.name, saved.values]);
}

export type DraftResult = { ok: true; input: InflowConnectionInput } | { ok: false; errors: Record<string, string>; general: string[] };

/**
 * The draft as an `InflowConnectionInput`: numbers coerced, empty optional fields left out, checked against the connector's
 * `configSchema` (the same `validate` the server runs) and the frozen input schema. Problems come back per field key
 * (`name` and `connectorKey` too); ones with no field of their own are in `general`.
 */
export function inputFromDraft(d: ConnectionDraft, fields: ConfigField[], schema: TypeSchema): DraftResult {
  const errors: Record<string, string> = {};
  const general: string[] = [];
  const config: Record<string, unknown> = { ...d.extra };
  if (d.connectorKey === "") errors.connectorKey = "Pick a connector";
  const name = d.name.trim();
  if (name === "") errors.name = "Give the connection a name";
  for (const f of fields) {
    const v = d.values[f.key];
    if (f.kind === "boolean") {
      if (v === true || f.required || d.explicit.includes(f.key)) config[f.key] = v === true;
      continue;
    }
    const s = typeof v === "string" ? v.trim() : "";
    if (s === "") {
      if (f.required) errors[f.key] = "Required";
      continue;
    }
    if (f.kind === "number") {
      const n = Number(s);
      if (!Number.isFinite(n)) errors[f.key] = "Enter a number";
      else config[f.key] = n;
    } else if (f.kind === "select") {
      if (f.options && !f.options.includes(s)) errors[f.key] = "Pick one of the options";
      else config[f.key] = s;
    } else config[f.key] = s;
  }
  const checked = validate(schema, config);
  if (!checked.ok) {
    for (const i of checked.issues) {
      const key = i.path.split(".")[0] ?? "";
      if (fields.some((f) => f.key === key)) errors[key] ??= i.message;
      else general.push(i.path === "" ? i.message : `${i.path}: ${i.message}`);
    }
  }
  if (Object.keys(errors).length > 0 || general.length > 0) return { ok: false, errors, general };
  const input = { connectorKey: d.connectorKey, name, config };
  const parsed = InflowConnectionInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: { name: "Check the name and settings" }, general: [] };
  return { ok: true, input: parsed.data };
}

/** The PATCH body for what changed against the saved connection, or null when nothing did (a config PATCH resets the test status). */
export function patchOf(base: InflowConnection, input: InflowConnectionInput): { name?: string; config?: Record<string, unknown> } | null {
  const out: { name?: string; config?: Record<string, unknown> } = {};
  if (input.name !== base.name) out.name = input.name;
  if (stable(input.config) !== stable(base.config)) out.config = input.config;
  return Object.keys(out).length > 0 ? out : null;
}

const originOf = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  try {
    return new URL(v).origin;
  } catch {
    return v;
  }
};

/** The origins the secret is sent to: the base URL, and for client credentials the token URL (mirrors the server rule). */
function credentialOrigins(config: Record<string, unknown>): string {
  const out = new Set<string>();
  const base = originOf(config.baseUrl);
  if (base !== null) out.add(base);
  if (config.auth === "oauth2_client_credentials") {
    const t = originOf(config.tokenUrl);
    if (t !== null) out.add(t);
  }
  return [...out].sort().join("\n");
}

/** Saving `config` clears the stored secret: the server drops it when the origin it is sent to changes (E). */
export function secretWillClear(base: InflowConnection, config: Record<string, unknown>): boolean {
  return base.hasSecret && credentialOrigins(base.config) !== credentialOrigins(config);
}

// -------------------------------------------------------------------------------------------------------- refusal text

export type Refusal = { title: string; fields: Record<string, string>; general: string[] };

/**
 * A refusal of a create or edit, as text: the catalog title, `invalid_config` issues placed on the field they name (the
 * rest listed as general lines), and a duplicate name on the name field. The server's own message is never shown.
 */
export function refusalFields(e: unknown, fields: ConfigField[]): Refusal {
  const d = describeError(e);
  const out: Refusal = { title: d.title, fields: {}, general: [] };
  for (const i of d.issues ?? []) {
    const key = i.path.split(".")[0] ?? "";
    if (fields.some((f) => f.key === key)) out.fields[key] ??= i.message;
    else out.general.push(i.path === "" ? i.message : `${i.path}: ${i.message}`);
  }
  if (asPlatformError(e)?.code === "duplicate_key") out.fields.name = d.title;
  return out;
}

/** Text for a refused `PUT …/secret`: a fixed sentence, never the server's message (which may describe the pattern). */
export function secretErrorText(e: unknown): string {
  if (asPlatformError(e)?.code === "invalid_config") return "That secret doesn't look right for this connector (check its format and length)";
  return describeError(e).title;
}

/** Text for a refused delete; `connection_in_use` says how many syncs (the server lists up to five ids). */
export function inUseText(e: unknown): string {
  const err = asPlatformError(e);
  const title = describeError(e).title;
  if (err?.code !== "connection_in_use") return title;
  const ids = isRecord(err.details) && Array.isArray(err.details.syncIds) ? err.details.syncIds.filter((x) => typeof x === "string") : [];
  if (ids.length === 0) return title;
  if (ids.length >= 5) return "This connection is still used by at least 5 syncs. Delete or repoint them first.";
  return ids.length === 1
    ? "This connection is still used by 1 sync. Delete or repoint it first."
    : `This connection is still used by ${ids.length} syncs. Delete or repoint them first.`;
}

// -------------------------------------------------------------------------------------------------------- test result

// Control and bidirectional-override characters: dropped from any text that came over the wire.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Plain text from an untrusted source: unsafe characters dropped, trimmed, at most `max` characters. */
export function cleanText(s: unknown, max: number): string {
  const t = (typeof s === "string" ? s : "").replace(UNSAFE_CHARS, "").trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : t;
}

export type TestView = { tone: "ok" | "error"; label: string; message: string; detail: string };

export function testView(r: ConnectionTestResult): TestView {
  const parts: string[] = [];
  if (r.status !== null) parts.push(`HTTP ${r.status}`);
  if (r.sampleCount !== null) parts.push(`${r.sampleCount} sample record${r.sampleCount === 1 ? "" : "s"}`);
  parts.push(`${r.durationMs} ms`);
  return { tone: r.ok ? "ok" : "error", label: r.ok ? "Connection works" : "Connection failed", message: cleanText(r.message, 300), detail: parts.join(" · ") };
}

// ---------------------------------------------------------------------------------------------------------- OAuth landing

export type OauthLanding = { status: "connected"; connectionId: string } | { status: "error"; reason: string } | null;
type Params = Pick<URLSearchParams, "get" | "has">;

const CONNECTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OAUTH_PARAMS = ["oauth", "connection", "reason"] as const;

/**
 * The landing of the server's OAuth callback (02 §7): `?connection=<id>&oauth=connected` or `?oauth=error&reason=<code>`.
 * Anything else, including a `connected` without a usable id, is not a landing. The reason is untrusted: cleaned, capped
 * at 80 characters and only ever shown as text.
 */
export function oauthLanding(q: Params): OauthLanding {
  const oauth = q.get("oauth");
  if (oauth === "connected") {
    const id = q.get("connection");
    return id !== null && CONNECTION_ID_RE.test(id) ? { status: "connected", connectionId: id } : null;
  }
  if (oauth === "error") {
    const reason = cleanText(q.get("reason"), 80);
    return { status: "error", reason: reason === "" ? "unknown" : reason.replace(/…$/, "") };
  }
  return null;
}

/** The query string without the OAuth landing params (only when `oauth` is present); every other param stays, in order. */
export function stripOauthParams(q: URLSearchParams): string {
  if (!q.has("oauth")) return q.toString();
  const next = new URLSearchParams(q);
  for (const k of OAUTH_PARAMS) next.delete(k);
  return next.toString();
}

const REASONS: Readonly<Record<string, string>> = {
  invalid_state: "The sign-in link was invalid or expired. Try connecting again.",
  token_exchange_failed: "The provider did not accept the authorisation. Try connecting again.",
};

export function oauthReasonText(reason: string): string {
  return Object.hasOwn(REASONS, reason) ? (REASONS[reason] as string) : `The provider reported: ${cleanText(reason, 80)}`;
}

// ------------------------------------------------------------------------------------------------- redirect validation

export const isLoopbackHost = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/**
 * The provider URL the service returned, if it is safe to navigate to: an absolute https URL, or http only for a loopback
 * host when `dev` is set; no credentials (also no empty `:@`) and no backslash in it, at most 4096 characters, and no raw
 * control, format or whitespace character anywhere. Anything else (javascript:, data:, relative, protocol-relative) is
 * null. There is deliberately NO host allowlist: the provider hosts are the server's business (state/CSRF too); this only
 * keeps the browser from being sent somewhere that is not a plain web address. Returns the normalised href.
 */
export function safeOauthUrl(url: unknown, opts: { dev: boolean }): string | null {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096 || url !== url.trim()) return null;
  if (!/^https?:\/\/[^/\\?#\s]/i.test(url)) return null;
  if (new RegExp(UNSAFE_CHARS.source).test(url) || /[\s\\]/.test(url) || /^https?:\/\/[^/?#]*@/i.test(url)) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username !== "" || u.password !== "") return null;
  if (u.protocol === "https:") return u.href;
  if (u.protocol === "http:" && opts.dev && isLoopbackHost(u.hostname)) return u.href;
  return null;
}
