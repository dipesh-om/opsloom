// SQL for the 1M-row seeder (scripts/seed-1m.mjs): the perf table's columns, deterministic per-type value
// expressions over a generate_series variable, and the bulk insert for one batch of a generated table.
//
// The insert runs as `postgres` with triggers off (`session_replication_role = replica`), so it sets what
// A's `wb_row_before` trigger would: `row_no` (= g) and `search_text` via `private.row_search_text(cfg, rec)`
// with the trigger's own config (read from `pg_trigger.tgargs`).
//
// Identifiers are never taken from input as-is: the schema/table/column names read from the catalog
// (`data_tables.physical_name`, `data_columns.physical_name`, the workspace schema) must be plain lower-case
// identifiers (`^[a-z][a-z0-9_]{0,62}$`) or the builder throws; values that land in SQL are uuids
// (checked) or the JSON trigger config (quoted as a literal); the series bounds are parameters $1/$2.

/** @typedef {import('@wb/types').AddColumnRequest} AddColumnRequest */
/** @typedef {import('@wb/types').ColumnType} ColumnType */
/** @typedef {{members: string[]; targetIds: string; targetCount?: number; actor?: string}} ValueCtx */
/** @typedef {{schema: string; table: string; columns: {physical: string; type: ColumnType; key?: string}[]; searchCfg: {search?: string[]} & Record<string, unknown>}} InsertMeta */

export const PERF_MODULE = { key: 'perf', name: 'Perf' };
export const PERF_CUSTOMERS = 'perf_customers';
export const PERF_ORDERS = 'perf_orders';
export const PERF_CUSTOMER_ROWS = 1000;
export const BATCH_ROWS = 100_000;

const choices = (prefix, n) =>
  Array.from({ length: n }, (_, i) => {
    const v = `${prefix}${String(i + 1).padStart(2, '0')}`;
    return { value: v, label: v.toUpperCase() };
  });

/** Columns of `perf_orders`. `customer` links to `perf_customers`; the seeder adds `linkTableId` at runtime. @type {AddColumnRequest[]} */
export const PERF_COLUMNS = [
  { key: 'name', label: 'Name', type: 'text' },
  { key: 'email', label: 'Email', type: 'email' },
  { key: 'notes', label: 'Notes', type: 'long_text' },
  { key: 'amount', label: 'Amount', type: 'number' },
  { key: 'price', label: 'Price', type: 'currency', options: { currency: 'INR', precision: 2 } },
  { key: 'due', label: 'Due', type: 'date' },
  { key: 'seen_at', label: 'Seen at', type: 'datetime' },
  { key: 'urgent', label: 'Urgent', type: 'checkbox' },
  { key: 'stage', label: 'Stage', type: 'single_select', options: { choices: choices('s', 20) } },
  { key: 'tags', label: 'Tags', type: 'multi_select', options: { choices: choices('t', 10) } },
  { key: 'owner', label: 'Owner', type: 'member' },
  { key: 'customer', label: 'Customer', type: 'link' },
  { key: 'doc', label: 'Document', type: 'file' },
];

/** Columns of `perf_customers` (1000 rows, link target). @type {AddColumnRequest[]} */
export const PERF_CUSTOMER_COLUMNS = [{ key: 'name', label: 'Name', type: 'text' }];

/** Physical Postgres type per column type (A's COLUMN_PHYSICAL, §2.3); only the types the seeder can fill. */
export const PG_TYPES = {
  text: 'text', email: 'text', url: 'text', phone: 'text', long_text: 'text',
  number: 'numeric', currency: 'numeric(18,2)', date: 'date', datetime: 'timestamptz', checkbox: 'boolean',
  single_select: 'text', multi_select: 'text[]', member: 'uuid', link: 'uuid', file: 'jsonb',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Stored physical names (schema, table, column): lower-case, starts with a letter, at most 63 characters. */
export const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const UUID_ARRAY_RE = /^'\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})*)\}'::uuid\[\]$/i;

/** `"name"` when `name` is a stored physical name (IDENT_RE); throws otherwise. */
export function ident(name) {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) throw new Error(`invalid identifier: ${JSON.stringify(name)}`);
  return `"${name}"`;
}
const literal = (s) => `'${String(s).replace(/'/g, "''")}'`;
export const hex = (uuid) => String(uuid).replace(/-/g, '').toLowerCase();

/** A SQL `uuid[]` literal for `ctx.targetIds` (every element checked). */
export function uuidArray(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('uuidArray: need at least one uuid');
  for (const id of ids) if (!UUID_RE.test(id)) throw new Error(`uuidArray: not a uuid: ${JSON.stringify(id)}`);
  return `'{${ids.join(',')}}'::uuid[]`;
}

/**
 * Deterministic SQL expression for a column of `type` over the series variable `g` (bigint).
 * @param {ColumnType} type @param {string} g @param {ValueCtx} ctx @returns {string}
 */
export function valueExpr(type, g, ctx) {
  if (!/^[a-z_][a-z0-9_]*$/.test(g)) throw new Error(`invalid series variable: ${JSON.stringify(g)}`);
  const tag = (x) => `'t' || lpad((((${x}) % 10) + 1)::text, 2, '0')`;
  switch (type) {
    case 'text': case 'url': case 'phone':
      return `'w' || (${g} % 50000) || ' ' || md5(${g}::text)`;
    case 'email':
      return `'user' || ${g} || '@example' || (${g} % 100) || '.com'`;
    case 'long_text':
      return `repeat(md5(${g}::text), 6)`;
    case 'number':
      return `(${g} * 7919) % 100000`;
    case 'currency':
      return `((${g} * 104729) % 5000000) / 100.0`;
    case 'date':
      return `date '2024-01-01' + (${g} % 1096)::int`;
    case 'datetime':
      return `timestamptz '2024-01-01' + (${g} % 94694400) * interval '1 second'`;
    case 'checkbox':
      return `${g} % 10 = 0`;
    case 'single_select':
      return `'s' || lpad(((${g} % 20) + 1)::text, 2, '0')`;
    case 'multi_select': // 1–3 distinct choices: g, g+3, g+6 (mod 10), length from g / 10
      return `(array[${tag(g)}, ${tag(`${g} + 3`)}, ${tag(`${g} + 6`)}])[1:(1 + (${g} / 10) % 3)::int]`;
    case 'member': {
      const m = ctx?.members;
      if (!Array.isArray(m) || m.length === 0) throw new Error('valueExpr(member): ctx.members is empty');
      return `(${uuidArray(m)})[(1 + ${g} % ${m.length})::int]`;
    }
    case 'link': {
      if (typeof ctx?.targetIds !== 'string' || !UUID_ARRAY_RE.test(ctx.targetIds)) throw new Error('valueExpr(link): ctx.targetIds must come from uuidArray()');
      const n = ctx.targetCount ?? ctx.targetIds.split(',').length;
      if (!Number.isInteger(n) || n < 1) throw new Error('valueExpr(link): bad ctx.targetCount');
      return `(${ctx.targetIds})[(1 + ${g} % ${n})::int]`;
    }
    case 'file':
      return 'null';
    default:
      throw new Error(`valueExpr: unsupported column type ${JSON.stringify(type)}`);
  }
}

/**
 * One batch insert into a generated table: `insert … select … from generate_series($1::bigint, $2::bigint) g`.
 * `from`/`to` are checked here and must be passed as the query values [from, to] (see rowsInsertQuery).
 * @param {InsertMeta} meta @param {number} from @param {number} to @param {ValueCtx} ctx @returns {string}
 */
export function rowsInsertSql(meta, from, to, ctx) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) throw new Error(`rowsInsertSql: bad bounds ${from}..${to}`);
  const target = `${ident(meta.schema)}.${ident(meta.table)}`;
  const cols = meta.columns.map((c) => {
    const q = ident(c.physical);
    if (!PG_TYPES[c.type]) throw new Error(`rowsInsertSql: unsupported column type ${JSON.stringify(c.type)}`);
    return { ...c, q, expr: `(${valueExpr(c.type, 'g', ctx)})::${PG_TYPES[c.type]}` };
  });
  const byPhysical = new Map(cols.map((c) => [c.physical, c]));
  const search = (meta.searchCfg?.search ?? []).map((p) => {
    const c = byPhysical.get(p);
    if (!c) throw new Error(`rowsInsertSql: search column ${JSON.stringify(p)} is not in the table metadata`);
    return `'${c.physical}', v.${c.q}`;
  });
  let actor = null;
  if (ctx?.actor != null) {
    if (!UUID_RE.test(ctx.actor)) throw new Error('rowsInsertSql: ctx.actor is not a uuid');
    actor = `${literal(ctx.actor)}::uuid`;
  }
  const insertCols = ['row_no', ...(actor ? ['created_by', 'updated_by'] : []), ...cols.map((c) => c.q), 'search_text'];
  const selectCols = ['v.g', ...(actor ? [actor, actor] : []), ...cols.map((c) => `v.${c.q}`),
    `private.row_search_text(${literal(JSON.stringify(meta.searchCfg ?? {}))}::jsonb, jsonb_build_object(${search.join(', ')}))`];
  const inner = ['g', ...cols.map((c) => `${c.expr} as ${c.q}`)].join(', ');
  return `insert into ${target} (${insertCols.join(', ')}) select ${selectCols.join(', ')} from (select ${inner} from generate_series($1::bigint, $2::bigint) g) v`;
}

/** rowsInsertSql plus its values, ready for `client.query`. */
export function rowsInsertQuery(meta, from, to, ctx) {
  return { text: rowsInsertSql(meta, from, to, ctx), values: [from, to] };
}

/** `TG_ARGV[0]` of `wb_row_before` from `pg_trigger.tgargs` (bytea: NUL-terminated args; Buffer or '\x…' text). */
export function parseTriggerConfig(tgargs) {
  let buf = tgargs;
  if (typeof buf === 'string') buf = buf.startsWith('\\x') ? Buffer.from(buf.slice(2), 'hex') : Buffer.from(buf, 'utf8');
  if (!Buffer.isBuffer(buf)) throw new Error('trigger config: tgargs is not bytea');
  const end = buf.indexOf(0);
  const first = buf.subarray(0, end === -1 ? buf.length : end).toString('utf8');
  if (!first) throw new Error('trigger config: wb_row_before has no arguments');
  try {
    return JSON.parse(first);
  } catch {
    throw new Error('trigger config: TG_ARGV[0] is not JSON');
  }
}

/**
 * Insert metadata from the catalog rows of a table: the stored workspace schema and `data_tables.physical_name`.
 * @param {{schema: string; physicalName: string; columns: {key: string; type: ColumnType; physical_name: string}[]; tgargs: Buffer|string}} p
 * @returns {InsertMeta}
 */
export function buildMeta({ schema, physicalName, columns, tgargs }) {
  const table = String(physicalName).includes('.') ? String(physicalName).split('.').pop().replace(/"/g, '') : physicalName;
  ident(schema);
  ident(table);
  return {
    schema,
    table,
    columns: columns.map((c) => ({ key: c.key, physical: c.physical_name, type: c.type })),
    searchCfg: parseTriggerConfig(tgargs),
  };
}

/** Quoted name of the per-table row sequence `<schema>.s_<table_uuid_no_dashes>` (Rev 7 H4). */
export function sequenceName(schema, tableId) {
  const q = `s_${hex(tableId)}`;
  if (!/^s_[0-9a-f]{32}$/.test(q)) throw new Error('sequenceName: invalid identifier');
  return `${ident(schema)}."${q}"`;
}
