// What keeps a secret from leaving with a workspace. Secret references and hashes are `drop` columns in table-lists.ts (the target takes
// the default, null); json that can hold a credential is scrubbed here; tables that only hold secrets are EXCLUDED. A column whose name
// looks like a secret and is none of these fails the catalog test, so a new one cannot appear unnoticed.
import type { CatalogColumn } from './catalog';
import { INCLUDED } from './table-lists';
import { MoveError } from './errors';

const MAX_DEPTH = 32;
// compared on the key with everything but letters and digits removed and lower-cased (`apiKey`, `api_key`, `Api-Key` alike); `tokenUrl` is not a credential
export const KEY_CONTAINS = ['password', 'passwd', 'passphrase', 'secret', 'apikey', 'accesskey', 'signingkey', 'privatekey', 'hmac', 'authorization', 'credential', 'sessionid', 'ciphertext'];
export const KEY_ENDS = ['token', 'bearer', 'cookie'];
// short names that are credentials only when they are the whole key (`key` is one unless it names a header: see isCredentialEntry)
export const KEY_EXACT = ['pass', 'pwd', 'auth', 'otp', 'nonce', 'key'];
const normKey = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const isCredentialKey = (k: string): boolean => {
  const n = normKey(k);
  return KEY_CONTAINS.some((x) => n.includes(x)) || KEY_ENDS.some((x) => n.endsWith(x)) || KEY_EXACT.includes(n);
};
// a value that is a credential whatever its key: an auth header value, a provider key, a jwt, a private key block
const SECRET_VALUE = /^\s*((basic|bearer|digest)\s+[A-Za-z0-9+/=._~-]{8,}|(sk|pk|rk|whsec)_[A-Za-z0-9_]{6,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
const isSecretValue = (v: unknown): boolean => typeof v === 'string' && SECRET_VALUE.test(v);
// the fields that name the header or setting a sibling `value` belongs to
const PAIR_NAME_KEYS = ['name', 'key', 'header', 'headerName'];
/** `{secret: NAME}`: a link to a named secret, nothing else in the object. */
const isSecretRef = (v: object): boolean => {
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === 'secret' && typeof (v as { secret?: unknown }).secret === 'string';
};

/** What one scrub took out: keys removed, values replaced by null. Counts only, never a key name or a value. */
export interface ScrubCounts {
  removed: number;
  nulled: number;
}

/**
 * The value without credential-like keys, credential-shaped strings and `{secret: NAME}` links, at any depth. A removed key leaves no trace;
 * a link, a credential-shaped string or the value of a `[name, value]` tuple in an array becomes null. A value nested deeper than the walk
 * is refused, never passed through. `counts` (when given) is added to as the walk takes things out.
 */
export function scrubSecrets(value: unknown, depth = 0, counts?: ScrubCounts): unknown {
  if (isSecretValue(value)) {
    if (counts) counts.nulled++;
    return null;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) throw new MoveError('json_too_deep', 'json too deep to scrub');
  if (Array.isArray(value)) {
    // a header tuple ['Authorization', 'Bearer x']: the value goes when the name is a credential
    if (value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string' && isCredentialKey(value[0])) {
      if (counts) counts.nulled++;
      return [value[0], null];
    }
    return value.map((v) => scrubSecrets(v, depth + 1, counts));
  }
  if (isSecretRef(value)) {
    if (counts) counts.nulled++;
    return null;
  }
  const obj = value as Record<string, unknown>;
  // a name/value pair (a header list): the value goes when the name is a credential; with a sibling `value`, `key` and `header` are names, not credentials
  const hasValue = 'value' in obj;
  const pairName = PAIR_NAME_KEYS.map((k) => obj[k]).find((v): v is string => typeof v === 'string');
  const dropValue = hasValue && pairName !== undefined && isCredentialKey(pairName);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (hasValue && PAIR_NAME_KEYS.includes(k) && typeof v === 'string' && !isSecretValue(v)) {
      out[k] = v;
      continue;
    }
    if (isCredentialKey(k) || (dropValue && k === 'value') || isSecretValue(v) || (v !== null && typeof v === 'object' && !Array.isArray(v) && isSecretRef(v))) {
      if (counts) counts.removed++;
      continue;
    }
    out[k] = scrubSecrets(v, depth + 1, counts);
  }
  return out;
}

/**
 * A url without the parts that carry a credential: the user and password before the host, and query parameters whose name is a credential
 * or whose value looks like one. The rest of the text is kept byte for byte (no parse, so no normalising).
 */
export function scrubUrl(text: string, counts?: ScrubCounts): string {
  const hash = text.indexOf('#');
  const head = hash < 0 ? text : text.slice(0, hash);
  const tail = hash < 0 ? '' : text.slice(hash);
  const q = head.indexOf('?');
  let base = q < 0 ? head : head.slice(0, q);
  let query = q < 0 ? null : head.slice(q + 1);
  const noUser = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1');
  if (noUser !== base) {
    base = noUser;
    if (counts) counts.removed++;
  }
  if (query !== null) {
    const kept = query.split('&').filter((p) => {
      const eq = p.indexOf('=');
      const name = decodeURIComponentSafe(eq < 0 ? p : p.slice(0, eq));
      const value = eq < 0 ? '' : decodeURIComponentSafe(p.slice(eq + 1));
      const drop = isCredentialKey(name) || isSecretValue(value);
      if (drop && counts) counts.removed++;
      return !drop;
    });
    query = kept.join('&');
  }
  return `${base}${query === null || query === '' ? '' : `?${query}`}${tail}`;
}
const decodeURIComponentSafe = (v: string): string => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

/** Columns of included tables that can hold a credential: scrubbed as rows are exported. `url` columns hold a string, the others json. */
export const SCRUBBED: { table: string; column: string; kind?: 'url' }[] = [
  { table: 'public.connectors', column: 'base_url', kind: 'url' },
  { table: 'public.connectors', column: 'auth_config' },
  { table: 'public.connectors', column: 'default_headers' },
  { table: 'public.inflow_connections', column: 'config' },
  { table: 'public.inflow_connections', column: 'oauth' },
  { table: 'public.payment_connectors', column: 'config' },
  { table: 'public.vendor_connectors', column: 'config' },
  { table: 'public.connector_operations', column: 'headers' },
  { table: 'public.connector_operations', column: 'query' },
  { table: 'public.connector_operations', column: 'body' },
  { table: 'public.invokers', column: 'config' },
  { table: 'public.inflow_syncs', column: 'params' },
];

/** Columns of included tables whose name matches the secret pattern and are not secrets, each with the reason. */
export const NOT_SECRET: Record<string, string> = {
  'public.config_applied_objects.hash': 'digest of an applied config object, for change detection',
  'public.config_plans.target_hash': 'digest of the config the plan was made against',
  'public.config_renames_applied.entry_hash': 'digest of a rename entry',
  'public.config_deployments.api_key_id': 'the id of the api key that made the deployment, a reference and never the key',
  'public.function_results.inputs_hash': 'digest of the inputs of a function call, for caching',
  'public.inflow_runs.config_hash': 'digest of the sync configuration at run time',
  'public.inflow_syncs.webhook_signature': 'the signature scheme (header name and algorithm), not a key',
  'public.ledger_entries.request_hash': 'digest of the request, for idempotency',
  'public.ledger_manual_requests.payload_hash': 'digest of the request payload',
  'public.reports.live_hash': 'digest of the live definition',
  'public.rule_versions.content_hash': 'digest of the rule content',
};

// wider than the scrub's key words on purpose: a column that matches only has to be placed (dropped, scrubbed or listed with a reason)
const SECRET_NAME = /secret|token|hash|passw|passphrase|credential|signature|api_?key|private_?key|cipher|nonce|(^|_)otp(_|$)|(^|_)pwd(_|$)|bearer|cookie|jwt|salt|signing|(^|_)(dek|kek)(_|$)|(access|secret|auth|webhook|session|encryption)_?key|(^|_)pin(_|$)|(^|_)auth(_(?!type)|$)|credentials?/;

/** The scrubbed value of one scrubbed column (`undefined` when the column is not on SCRUBBED). */
export function scrubColumn(table: string, column: string, value: unknown, counts?: ScrubCounts): unknown {
  const s = SCRUBBED.find((x) => x.table === table && x.column === column);
  if (!s) return value;
  return s.kind === 'url' ? (typeof value === 'string' ? scrubUrl(value, counts) : value) : scrubSecrets(value, 0, counts);
}

/** The scrubbed copy of a row of an included table (only the listed columns change); `counts` is added to as things are taken out. */
export function scrubRow<T extends Record<string, unknown>>(table: string, row: T, counts?: ScrubCounts): T {
  const out: Record<string, unknown> = { ...row };
  for (const s of SCRUBBED) if (s.table === table && s.column in out) out[s.column] = scrubColumn(table, s.column, out[s.column], counts);
  return out as T;
}

/** The columns of a row (about to be written to a file) that still hold a secret: a dropped column with a value, a scrubbed column the scrub would change. */
export function secretLeaks(table: string, row: Record<string, unknown>): string[] {
  const leaks: string[] = [];
  for (const c of Object.keys(INCLUDED[table]?.drop ?? {})) if (SECRET_NAME.test(c) && row[c] !== null && row[c] !== undefined) leaks.push(`${table}.${c}`);
  for (const s of SCRUBBED) {
    if (s.table !== table || !(s.column in row)) continue;
    if (JSON.stringify(scrubColumn(table, s.column, row[s.column])) !== JSON.stringify(row[s.column])) leaks.push(`${table}.${s.column}`);
  }
  return leaks;
}

/** Columns of included tables that look like a secret and are not dropped, scrubbed, generated or on NOT_SECRET. */
export function secretColumnProblems(columns: CatalogColumn[]): string[] {
  const problems: string[] = [];
  for (const c of columns) {
    const inc = INCLUDED[c.table];
    if (!inc || !SECRET_NAME.test(c.column)) continue;
    const ok =
      (inc.drop && c.column in inc.drop) ||
      (inc.generated?.includes(c.column) ?? false) ||
      SCRUBBED.some((s) => s.table === c.table && s.column === c.column) ||
      `${c.table}.${c.column}` in NOT_SECRET;
    if (!ok) {
      problems.push(
        `column ${c.table}.${c.column} looks like a secret (see SECRET_NAME in scrub.ts) and is not dropped, scrubbed or on NOT_SECRET: drop it in table-lists.ts, or list it in scrub.ts with the reason`,
      );
    }
  }
  return problems;
}

/**
 * The connector tables hold what a credential would live in. Every column of them is placed by name: dropped (table-lists.ts), scrubbed
 * (SCRUBBED), or listed here as one that may leave as it is. A new column on one of them fails the catalog check until someone decides, so
 * the guard cannot miss a credential just because its name is new.
 */
export const CONNECTOR_PLAIN: Record<string, string[]> = {
  'public.connectors': ['workspace_id', 'id', 'key', 'name', 'description', 'auth_type', 'timeout_ms', 'enabled', 'created_at', 'updated_at'],
  'public.inflow_syncs': [
    'workspace_id', 'id', 'table_id', 'connection_id', 'name', 'stream', 'trigger', 'schedule_cron', 'upsert_key_column_id', 'mode', 'cursor_field', 'cursor_value', 'on_delete', 'enabled',
    'webhook_prev_expires_at', 'next_run_at', 'created_at', 'as_of', 'require_approval', 'key',
  ],
  'public.invokers': ['workspace_id', 'id', 'workflow_id', 'kind', 'mode', 'signal_transition_key', 'table_id', 'enabled', 'next_run_at', 'created_at', 'key'],
  'public.inflow_connections': ['workspace_id', 'id', 'connector_key', 'name', 'status', 'last_tested_at', 'created_at', 'key'],
  'public.payment_connectors': ['workspace_id', 'connector_id', 'provider', 'environment', 'created_at', 'updated_at'],
  'public.vendor_connectors': ['workspace_id', 'connector_id', 'provider', 'environment', 'created_at', 'updated_at'],
  'public.connector_operations': ['workspace_id', 'id', 'connector_id', 'key', 'name', 'description', 'method', 'path', 'read_only', 'idempotent', 'error_message', 'created_at', 'updated_at'],
};

/** Json columns of a connector table that are neither scrubbed nor dropped, each with the reason it cannot hold a credential. */
export const CONNECTOR_JSON_PLAIN: Record<string, string> = {
  'public.connector_operations.inputs': 'the names and types of the inputs an operation takes, no values',
  'public.connector_operations.input_schema': 'a schema of the inputs',
  'public.connector_operations.output_mapping': 'paths into the response, no values',
  'public.connector_operations.output_schema': 'a schema of the response',
  'public.connector_operations.success_condition': 'a condition on the response',
  'public.inflow_syncs.filters': 'row filters of a sync: conditions on the rows it reads',
  'public.inflow_syncs.mapping': 'which source field fills which column',
  'public.inflow_syncs.webhook_signature': 'the signature scheme (header name and algorithm), not a key',
  'public.invokers.input_mapping': 'which payload field fills which workflow input',
};

const isJsonType = (type: string | undefined): boolean => type === 'jsonb' || type === 'json';

/** Columns of a connector table that no list places, and json columns there that are neither scrubbed nor given a reason. */
export function connectorColumnProblems(columns: CatalogColumn[]): string[] {
  const problems: string[] = [];
  for (const c of columns) {
    const plain = CONNECTOR_PLAIN[c.table];
    if (!plain) continue;
    const inc = INCLUDED[c.table];
    const key = `${c.table}.${c.column}`;
    const placed =
      (inc?.drop && c.column in inc.drop) || (inc?.generated?.includes(c.column) ?? false) || (inc?.user?.includes(c.column) ?? false) || SCRUBBED.some((s) => s.table === c.table && s.column === c.column);
    if (isJsonType(c.type)) {
      if (!placed && !(key in CONNECTOR_JSON_PLAIN)) problems.push(`json column ${key} is on a connector table and is not scrubbed (SCRUBBED) or given a reason (CONNECTOR_JSON_PLAIN) in scrub.ts`);
    } else if (!placed && !plain.includes(c.column)) {
      problems.push(`column ${key} is new on a connector table: drop it in table-lists.ts, scrub it, or add it to CONNECTOR_PLAIN in scrub.ts once it is known to hold no credential`);
    }
  }
  for (const [table, names] of Object.entries(CONNECTOR_PLAIN)) {
    for (const n of names) if (!columns.some((c) => c.table === table && c.column === n)) problems.push(`column ${table}.${n} is on CONNECTOR_PLAIN but not in the catalog`);
  }
  return problems;
}
