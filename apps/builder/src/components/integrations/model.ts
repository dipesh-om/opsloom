// Pure helpers of the integrations console: the operation and connector drafts (what the editors hold), their
// validation, the request bodies built from them, and the test panel's input parsing. No secret is ever part of a
// draft: the connector secret has its own write-only box (connector-settings.tsx).
import { isJsonPath } from "@wb/forms/logic";
import type { AuthType, ConnectorDTO, ConnectorInput, IntegrationOperation, OperationInput, OperationInputDef } from "@wb/types";
import { isRecord } from "@wb/types";

export const KEY_RE = /^[a-z][a-z0-9_]{1,40}$/;
export const KEY_HINT = "2 to 41 lowercase letters, digits or _, starting with a letter";
export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const INPUT_TYPES: OperationInputDef["type"][] = ["string", "number", "boolean", "object", "array", "any"];
export const AUTH_TYPES: { value: AuthType; label: string }[] = [
  { value: "none", label: "No auth" },
  { value: "api_key_header", label: "API key (header)" },
  { value: "api_key_query", label: "API key (query)" },
  { value: "bearer", label: "Bearer token" },
  { value: "basic", label: "Basic auth" },
  { value: "oauth2_client_credentials", label: "OAuth2 (client credentials)" },
];
export const authLabel = (t: string): string => AUTH_TYPES.find((a) => a.value === t)?.label ?? t;
export const TIMEOUT_RANGE = { min: 100, max: 30_000 } as const;
// The server needs a lowercase scheme.
const BASE_URL_RE = /^https?:\/\/[^\s/]+/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const stable = (v: unknown) => JSON.stringify(v ?? null);

// ---------------------------------------------------------------------------------------------------------- operation

export type MapRow = { name: string; path: string };
export type OpDraft = {
  key: string;
  name: string;
  description: string;
  method: IntegrationOperation["method"];
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, unknown>;
  body: unknown;
  inputs: OperationInputDef[];
  mapping: MapRow[];
  successCondition: unknown;
  errorMessage: string;
  readOnly: boolean;
  idempotent: boolean;
};

export function opDraftOf(op: IntegrationOperation): OpDraft {
  return {
    key: op.key,
    name: op.name,
    description: op.description ?? "",
    method: op.method,
    path: op.path,
    query: op.query ?? {},
    headers: op.headers ?? {},
    body: op.body ?? null,
    inputs: op.inputs ?? [],
    mapping: Object.entries(op.outputMapping ?? {}).map(([name, path]) => ({ name, path: String(path) })),
    successCondition: op.successCondition ?? null,
    errorMessage: op.errorMessage ?? "",
    readOnly: op.readOnly,
    idempotent: op.idempotent,
  };
}

/** What a PATCH sends. `outputSchema` is not edited here and `inputSchema` is derived by the server, so neither is sent. */
export type OpPatch = Omit<OperationInput, "outputSchema">;

export function opPatchOf(d: OpDraft): OpPatch {
  return {
    key: d.key.trim(),
    name: d.name.trim(),
    description: d.description.trim() || null,
    method: d.method,
    path: d.path.trim(),
    query: d.query,
    headers: d.headers,
    body: d.method === "GET" ? null : (d.body ?? null),
    inputs: d.inputs.map((i) => ({ key: i.key.trim(), label: i.label.trim(), type: i.type, required: i.required })),
    outputMapping: Object.fromEntries(d.mapping.map((m) => [m.name.trim(), m.path.trim()])),
    successCondition: (d.successCondition ?? null) as OperationInput["successCondition"],
    errorMessage: d.errorMessage.trim() || null,
    readOnly: d.readOnly,
    idempotent: d.idempotent,
  };
}

export const opDirty = (draft: OpDraft, saved: OpDraft): boolean => stable(opPatchOf(draft)) !== stable(opPatchOf(saved));

export function opIssues(d: OpDraft): string[] {
  const out: string[] = [];
  if (!KEY_RE.test(d.key.trim())) out.push(`Key: ${KEY_HINT}`);
  if (!d.name.trim()) out.push("Name is required");
  const path = d.path.trim();
  if (path !== "" && !path.startsWith("/")) out.push("Path must start with /");
  else if (path.startsWith("//") || path.startsWith("/\\")) out.push("Path must not start with // or /\\");
  for (const [name, v] of Object.entries(d.headers)) if (typeof v !== "string") out.push(`Header "${name}" must be text`);
  const keys = new Set<string>();
  d.inputs.forEach((i, n) => {
    const k = i.key.trim();
    if (!IDENT_RE.test(k)) out.push(`Input ${n + 1}: key needs letters, digits or _`);
    else if (keys.has(k)) out.push(`Input "${k}" is declared twice`);
    keys.add(k);
  });
  const names = new Set<string>();
  d.mapping.forEach((m, n) => {
    const name = m.name.trim();
    if (!name) out.push(`Output row ${n + 1}: name is required`);
    else if (names.has(name)) out.push(`Output "${name}" is mapped twice`);
    names.add(name);
    if (!m.path.trim() || !isJsonPath(m.path.trim())) out.push(`Output "${name || n + 1}": invalid JSONPath`);
  });
  return out;
}

/** A new operation's default body: an empty GET, so the editor opens on something valid. */
export function newOperationInput(key: string, name: string, method: IntegrationOperation["method"]): OpPatch & { outputSchema: null } {
  return { key, name, description: null, method, path: "", query: {}, headers: {}, body: null, inputs: [], outputMapping: {}, outputSchema: null, successCondition: null, errorMessage: null, readOnly: false, idempotent: false };
}

// ---------------------------------------------------------------------------------------------------------- connector

export type ConnectorDraft = {
  key: string;
  name: string;
  description: string;
  baseUrl: string;
  authType: AuthType;
  header: string;
  param: string;
  username: string;
  tokenUrl: string;
  clientId: string;
  /** The named secret a config apply linked as the client id (empty when it is plain text); read-only here. */
  clientIdLink: string;
  scope: string;
  defaultHeaders: Record<string, string>;
  timeoutMs: string;
  /** Switched on (SP-CB-02). */
  enabled: boolean;
};

const str = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);

/** The secret name of a `{ secret: NAME }` client id, or "". */
function linkOf(v: unknown): string {
  if (v === null || typeof v !== "object") return "";
  const o = v as Record<string, unknown>;
  return Object.keys(o).length === 1 && typeof o.secret === "string" ? o.secret : "";
}

export function connectorDraftOf(c: ConnectorDTO): ConnectorDraft {
  return {
    key: c.key,
    name: c.name,
    description: c.description ?? "",
    baseUrl: c.baseUrl,
    authType: c.authType,
    header: str(c.authConfig?.header, "X-API-Key"),
    param: str(c.authConfig?.param, "api_key"),
    username: str(c.authConfig?.username, ""),
    tokenUrl: str(c.authConfig?.tokenUrl, ""),
    clientId: str(c.authConfig?.clientId, ""),
    clientIdLink: linkOf(c.authConfig?.clientId),
    scope: str(c.authConfig?.scope, ""),
    defaultHeaders: c.defaultHeaders ?? {},
    timeoutMs: String(c.timeoutMs),
    enabled: c.enabled,
  };
}

export const normalizeBaseUrl = (u: string): string => u.trim().replace(/\/+$/, "");

export function authConfigOf(d: Pick<ConnectorDraft, "authType" | "header" | "param" | "username" | "tokenUrl" | "clientId" | "scope"> & { clientIdLink?: string }): Record<string, unknown> {
  switch (d.authType) {
    case "api_key_header":
      return { header: d.header.trim() || "X-API-Key" };
    case "api_key_query":
      return { param: d.param.trim() || "api_key" };
    case "basic":
      return { username: d.username.trim() };
    case "oauth2_client_credentials":
      return { tokenUrl: d.tokenUrl.trim(), clientId: d.clientIdLink ? { secret: d.clientIdLink } : d.clientId.trim(), ...(d.scope.trim() ? { scope: d.scope.trim() } : {}) };
    default:
      return {};
  }
}

function parseTimeout(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= TIMEOUT_RANGE.min && n <= TIMEOUT_RANGE.max ? n : null;
}

export function connectorIssues(d: ConnectorDraft): Record<string, string> {
  const out: Record<string, string> = {};
  if (!KEY_RE.test(d.key.trim())) out.key = KEY_HINT;
  if (!d.name.trim()) out.name = "Required";
  if (!BASE_URL_RE.test(d.baseUrl.trim())) out.baseUrl = "Start with https:// (or http:// for local services), in lowercase";
  if (d.authType === "oauth2_client_credentials") {
    if (!BASE_URL_RE.test(d.tokenUrl.trim())) out.tokenUrl = "Start with https:// (or http:// for local services), in lowercase";
    if (!d.clientIdLink && !d.clientId.trim()) out.clientId = "Required";
  }
  if (parseTimeout(d.timeoutMs) === null) out.timeoutMs = `A whole number from ${TIMEOUT_RANGE.min} to ${TIMEOUT_RANGE.max}`;
  return out;
}

/** The whole input a draft stands for (valid drafts only: the timeout is parsed). */
function connectorInputOf(d: ConnectorDraft): ConnectorInput {
  return {
    key: d.key.trim(),
    name: d.name.trim(),
    description: d.description.trim() || null,
    baseUrl: normalizeBaseUrl(d.baseUrl),
    authType: d.authType,
    authConfig: authConfigOf(d),
    defaultHeaders: d.defaultHeaders,
    timeoutMs: parseTimeout(d.timeoutMs) ?? 0,
    enabled: d.enabled,
  };
}

/** The changed fields as a PATCH body, or null when nothing differs from `saved`. */
export function connectorPatchOf(saved: ConnectorDTO, d: ConnectorDraft): Partial<ConnectorInput> | null {
  const next = connectorInputOf(d);
  const patch: Partial<ConnectorInput> = {};
  if (next.key !== saved.key) patch.key = next.key;
  if (next.name !== saved.name) patch.name = next.name;
  if (next.description !== (saved.description ?? null)) patch.description = next.description;
  if (next.baseUrl !== normalizeBaseUrl(saved.baseUrl)) patch.baseUrl = next.baseUrl;
  if (next.authType !== saved.authType) patch.authType = next.authType;
  if (stable(next.authConfig) !== stable(authConfigOf(connectorDraftOf(saved)))) patch.authConfig = next.authConfig;
  if (stable(next.defaultHeaders) !== stable(saved.defaultHeaders ?? {})) patch.defaultHeaders = next.defaultHeaders;
  if (next.timeoutMs !== saved.timeoutMs) patch.timeoutMs = next.timeoutMs;
  if (next.enabled !== saved.enabled) patch.enabled = next.enabled;
  return Object.keys(patch).length === 0 ? null : patch;
}

/** Whether the draft differs from the saved connector (an invalid timeout or URL still counts as an edit). */
export function connectorDirty(saved: ConnectorDTO, d: ConnectorDraft): boolean {
  const s = connectorDraftOf(saved);
  return (Object.keys(s) as (keyof ConnectorDraft)[]).some((k) => stable(k === "baseUrl" ? normalizeBaseUrl(d[k] as string) : d[k]) !== stable(k === "baseUrl" ? normalizeBaseUrl(s[k] as string) : s[k]));
}

/** Sends a header map through only when every value is text (the server takes `Record<string, string>`). */
export function stringMap(v: unknown): Record<string, string> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string") return null;
    out[k] = x;
  }
  return out;
}

// -------------------------------------------------------------------------------------------------------- test inputs

/** Parses the text typed for one declared input; blank means "not given". */
export function parseTestInput(inp: Pick<OperationInputDef, "type">, text: string | boolean | undefined): { value?: unknown; error?: string } {
  if (inp.type === "boolean") return { value: text === true };
  const t = typeof text === "string" ? text : "";
  if (t.trim() === "") return {};
  if (inp.type === "number") {
    const n = Number(t);
    return Number.isFinite(n) ? { value: n } : { error: "Not a number" };
  }
  if (inp.type === "object" || inp.type === "array" || inp.type === "any") {
    try {
      const v = JSON.parse(t) as unknown;
      if (inp.type === "object" && !isRecord(v)) return { error: "Expected a JSON object" };
      if (inp.type === "array" && !Array.isArray(v)) return { error: "Expected a JSON array" };
      return { value: v };
    } catch {
      return inp.type === "any" ? { value: t } : { error: "Invalid JSON" };
    }
  }
  return { value: t };
}

export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "-";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`;
}
