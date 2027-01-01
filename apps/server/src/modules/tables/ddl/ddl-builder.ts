import { COLUMN_KEY_RE, COLUMN_TYPES, isUuid } from '@wb/types';
import type { ColumnDTO, ColumnType, LinkOnDelete, TableMeta } from '@wb/types';
import type { Conversion } from './type-change';
import { type PhysicalIndexKind, SYSTEM_PHYSICAL, isListShape, isSearchable, isSystemType, physicalOf, takesChoices, uniqueModeOf } from './column-types';
import {
  IDENT_RE,
  type IndexKind,
  codeSequenceName,
  constraintName,
  indexName,
  type TableNames,
  namesOf,
  qualifiedName,
  quoteIdent,
  quoteLiteral,
  sequenceName,
  shadowColumnName,
  shadowIndexName,
  shadowTriggerName,
  uuidHex,
} from './physical';

// Pure DDL generation for builder tables (spec §2.4/§2.5). Every builder returns plain SQL strings assembled only from
// the generated names of physical.ts (double-quoted) and fixed keywords. Literals: the workspace uuid in the RLS
// policy (validated by isUuid), select choice values in a column's option check, and the trigger config JSON, all
// through quoteLiteral. Values of rows never pass through here: they are always query parameters.

export type PhysicalColumn = ColumnDTO & { physicalName: string };

/** Stored physical name of a user (non-system) column, validated as an identifier (it is no longer `c_<its id>`). */
function userColumnName(col: PhysicalColumn): string {
  if (typeof col.physicalName !== 'string' || !IDENT_RE.test(col.physicalName))
    throw new Error(`column ${col.id}: invalid physical name ${JSON.stringify(col.physicalName)}`);
  return col.physicalName;
}

/** `"<schema>"."<table>"` of a table from its stored names (DDL only: the exclusive table lock keeps the names current). */
const relOf = (t: TableNames): string => {
  const n = namesOf(t);
  return qualifiedName(n.schema, n.physicalName);
};

function workspaceLiteral(ws: string): string {
  if (!isUuid(ws)) throw new Error(`not a uuid: ${JSON.stringify(ws)}`);
  return `${quoteLiteral(ws.toLowerCase())}::uuid`;
}

// ---------------------------------------------------------------------------------------------------------------
// Workspace schema
// ---------------------------------------------------------------------------------------------------------------

/** `data_<workspace key>` owned by wb_ddl; wb_app may only use it (no grants to anon/authenticated/PUBLIC). */
export function workspaceSchemaSql(schema: string): string[] {
  const s = quoteIdent(schema);
  return [
    `create schema if not exists ${s} authorization wb_ddl`,
    `revoke all on schema ${s} from public, anon, authenticated`,
    `grant usage on schema ${s} to wb_app`,
  ];
}

export function dropWorkspaceSchemaSql(schema: string): string[] {
  return [`drop schema if exists ${quoteIdent(schema)} cascade`];
}

// ---------------------------------------------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------------------------------------------

/**
 * The generated table of §2.4 with its row_no sequence (Rev 7 H4), the row_no and Inflow unique indexes, the
 * search_text trigram index, RLS (tenant_wall for wb_app) and wb_app's grants (select, insert, update; no delete).
 * Triggers (triggersSql) and the system indexes (systemIndexesSql) are separate statements.
 */
export function createTableSql(table: TableNames, ws: string): string[] {
  const { id: tableId, schema } = namesOf(table);
  const hex = uuidHex(tableId);
  const t = relOf(table);
  const seq = qualifiedName(schema, sequenceName(tableId));
  const member = `(select private.is_member(${workspaceLiteral(ws)}))`;
  return [
    `create sequence ${seq} as bigint minvalue 1 no cycle`,
    [
      `create table ${t} (`,
      `  id uuid primary key default private.uuid_v7(),`,
      `  row_no bigint not null default nextval(${quoteLiteral(seq)}::regclass),`,
      `  created_at timestamptz not null default now(),`,
      `  created_by uuid,`,
      `  updated_at timestamptz not null default now(),`,
      `  updated_by uuid,`,
      `  version int not null default 1,`,
      `  archived_at timestamptz,`,
      `  search_text text,`,
      `  _external_key text,`,
      `  _source_id uuid,`,
      `  _row_hash text,`,
      `  _last_seen_sync_run uuid`,
      `)`,
    ].join('\n'),
    `alter sequence ${seq} owned by ${t}.row_no`,
    `create unique index ${quoteIdent(indexName(hex, 'row_no'))} on ${t} (row_no)`,
    `create unique index ${quoteIdent(indexName(hex, 'ext'))} on ${t} (_source_id, _external_key) where _external_key is not null`,
    `create index ${quoteIdent(indexName(hex, 'search'))} on ${t} using gin (search_text extensions.gin_trgm_ops)`,
    `alter table ${t} enable row level security`,
    `create policy tenant_wall on ${t} for all to wb_app using (${member}) with check (${member})`,
    `revoke all on table ${t} from public`,
    `grant select, insert, update on table ${t} to wb_app`,
    `grant usage on sequence ${seq} to wb_app`,
  ];
}

/** `(created_at, id)`, `(updated_at, id)`, `(created_by, id)`, `(updated_by, id)` btrees (Task 5). */
export function systemIndexesSql(table: TableNames, opts: IndexOptions = {}): string[] {
  const hex = uuidHex(namesOf(table).id);
  const t = relOf(table);
  // Every fixed system column but row_no (its unique index comes with the table).
  return Object.values(SYSTEM_PHYSICAL)
    .filter((c) => c !== 'row_no')
    .map((c) => `create index ${concurrently(opts)}${quoteIdent(indexName(hex, c as IndexKind))} on ${t} (${c}, id)`);
}

// ---------------------------------------------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------------------------------------------

const ON_DELETE: Readonly<Record<LinkOnDelete, string>> = {
  restrict: 'restrict',
  set_null: 'set null',
  cascade: 'cascade',
};

/**
 * `alter table … add column "c_<id>" <type>`; a link column also gets its FK `fk_<id>` to the target table in the
 * same workspace schema (on delete from linkOnDelete, default set null). Indexes, option checks, required and unique
 * are separate builders.
 */
export function addColumnSql(table: TableNames, col: PhysicalColumn, target?: TableNames): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column type ${col.type} cannot be added`);
  const phys = physicalOf(col.type); // throws unknown_column_type for an unregistered type
  const c = quoteIdent(userColumnName(col));
  let stmt = `alter table ${relOf(table)} add column ${c} ${phys.pgType}`;
  const pre: string[] = [];
  const post: string[] = [];
  if (col.type === 'code_sequence') {
    // MIG1-T6: the value is generated by the database; the sequence is the only serialisation of parallel inserts
    const seq = qualifiedName(namesOf(table).schema, codeSequenceName(col.id));
    const pattern = typeof col.options.pattern === 'string' ? col.options.pattern : 'AAAA0000';
    pre.push(`create sequence ${seq} as bigint minvalue 1 no cycle`);
    stmt += ` not null default private.code_seq_next(${quoteLiteral(seq)}::regclass, ${quoteLiteral(pattern)})`;
    post.push(`alter sequence ${seq} owned by ${relOf(table)}.${c}`, `grant usage, update on sequence ${seq} to wb_app`);
  }
  if (col.type === 'link') {
    if (!target) throw new Error('a link column needs its target table');
    const onDelete = ON_DELETE[col.linkOnDelete ?? 'set_null'];
    if (!onDelete) throw new Error(`invalid linkOnDelete ${JSON.stringify(col.linkOnDelete)}`);
    stmt += ` constraint ${quoteIdent(constraintName(col.id, 'fk'))} references ${relOf(target)}(id) on delete ${onDelete}`;
  } else if (target) {
    throw new Error('only link columns take a target table');
  }
  return [...pre, stmt, ...post];
}

/** `_rule_issues jsonb` on the generated table, added once, on the first calculated column or row check (Track R Task 46). */
export function ruleIssuesColumnSql(table: TableNames): string[] {
  return [`alter table ${relOf(table)} add column if not exists "_rule_issues" jsonb`];
}

export interface IndexOptions {
  /** `create index concurrently` (Task 15a `build_index` on a table with rows; autocommit only). */
  concurrently?: boolean;
  /** (Task 15b) build on the shadow column `n_<id>` under the temporary name (`…_n`) instead of on `c_<id>`. */
  shadow?: boolean;
}

const indexColumn = (col: PhysicalColumn, opts: IndexOptions): string => quoteIdent(opts.shadow ? shadowColumnName(col.id) : userColumnName(col));
const indexNameOf = (col: PhysicalColumn, kind: 'b' | 'trgm' | 'gin' | 'ux', opts: IndexOptions): string =>
  quoteIdent(opts.shadow ? shadowIndexName(col.id, kind) : indexName(col.id, kind));

function concurrently(opts: IndexOptions): string {
  return opts.concurrently ? 'concurrently ' : '';
}

/** Per-type indexes of §2.3: btree `(c, id)`, trigram `gin (c gin_trgm_ops)`, gin `gin (c)`. */
export function indexSql(table: TableNames, col: PhysicalColumn, opts: IndexOptions = {}): string[] {
  const t = relOf(table);
  const cc = concurrently(opts);
  if (isSystemType(col.type)) {
    const fixed = SYSTEM_PHYSICAL[col.type] as string | undefined;
    if (fixed === undefined) throw new Error(`system column type ${col.type} has no fixed physical column`);
    if (fixed === 'row_no') return []; // ux_<table>_row_no from createTableSql
    return [`create index ${cc}${quoteIdent(indexName(uuidHex(namesOf(table).id), fixed as IndexKind))} on ${t} (${fixed}, id)`];
  }
  const c = indexColumn(col, opts);
  return physicalOf(col.type).indexes.map((kind) => {
    switch (kind) {
      case 'btree':
        return `create index ${cc}${indexNameOf(col, 'b', opts)} on ${t} (${c}, id)`;
      case 'trgm':
        return `create index ${cc}${indexNameOf(col, 'trgm', opts)} on ${t} using gin (${c} extensions.gin_trgm_ops)`;
      case 'gin':
        return `create index ${cc}${indexNameOf(col, 'gin', opts)} on ${t} using gin (${c})`;
    }
  });
}

/** Names of the per-type indexes (`indexSql`) a user column may carry, keyed by their physical index kind. */
const USER_INDEX_NAME: Readonly<Record<PhysicalIndexKind, 'b' | 'trgm' | 'gin'>> = { btree: 'b', trgm: 'trgm', gin: 'gin' };

/**
 * Drops a user column's per-type indexes (`ix_<id>_{b|trgm|gin}` built by `indexSql`), by the CURRENT (pre-change)
 * type's index kinds. `changeColumnType` (Task 8) uses this before the `alter … type` rebuilds them for the new type
 * (an index tied to an incompatible opclass, e.g. trigram on a column becoming numeric, would else block the ALTER).
 */
export function dropIndexesSql(table: TableNames, col: PhysicalColumn): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column ${col.key} indexes are fixed`);
  const s = quoteIdent(namesOf(table).schema);
  return physicalOf(col.type).indexes.map((kind) => `drop index if exists ${s}.${quoteIdent(indexName(col.id, USER_INDEX_NAME[kind]))}`);
}

export const MAX_CHOICE_LENGTH = 100;
export const MAX_CHOICES = 500;

/**
 * Replaces the choice check `ck_<id>_opts` of a single_select/status (`c = any (array[…])`) or multi_select
 * (`c <@ array[…]`) column from `col.options.choices`; with no choices only the drop is returned. Choice values are
 * embedded as literals (DDL cannot take parameters), each a non-empty string of at most 100 characters.
 * `notValid` adds the check `not valid` (new writes are checked, existing rows are not): `syncStatusOptions` while rows
 * still hold a state key that is no longer a state.
 */
export function optionsCheckSql(table: TableNames, col: PhysicalColumn, opts: { notValid?: boolean } = {}): string[] {
  if (!takesChoices(col.type)) throw new Error(`column type ${col.type} has no options check`);
  const shape = COLUMN_TYPES.get(col.type).storage.shape;
  const t = relOf(table);
  const ck = quoteIdent(constraintName(col.id, 'opts'));
  const c = quoteIdent(userColumnName(col));
  const out = [`alter table ${t} drop constraint if exists ${ck}`];
  const choices = col.options?.choices ?? [];
  if (choices.length === 0) return out;
  if (choices.length > MAX_CHOICES) throw new Error(`more than ${MAX_CHOICES} choices`);
  const values = choices.map((ch) => {
    if (typeof ch.value !== 'string' || ch.value.length === 0 || ch.value.length > MAX_CHOICE_LENGTH)
      throw new Error('invalid choice value');
    return quoteLiteral(ch.value);
  });
  const arr = `array[${values.join(', ')}]::text[]`;
  const expr = shape === 'array' ? `${c} <@ ${arr}` : `${c} = any (${arr})`;
  out.push(`alter table ${t} add constraint ${ck} check (${expr})${opts.notValid ? ' not valid' : ''}`);
  return out;
}

/**
 * Drops the choice check `ck_<id>_opts` if there is one, without adding a replacement (unlike `optionsCheckSql`).
 * `changeColumnType` (Task 8) uses this for a column leaving single_select/multi_select/status: the check's `= any`/
 * `<@` expression assumes the OLD type and would block `alter … type` for a target it no longer applies to.
 */
export function dropOptionsCheckSql(table: TableNames, col: PhysicalColumn): string[] {
  return [`alter table ${relOf(table)} drop constraint if exists ${quoteIdent(constraintName(col.id, 'opts'))}`];
}

/**
 * `required`: `set not null`, plus the non-empty check `ck_<id>_req` for multi_select (`cardinality(c) > 0`) and file
 * (`jsonb_array_length(c) > 0`), so `'{}'` and `'[]'` count as empty like null.
 */
export function requiredSql(table: TableNames, col: PhysicalColumn): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column ${col.key} cannot be made required`);
  const t = relOf(table);
  const c = quoteIdent(userColumnName(col));
  const out = [`alter table ${t} alter column ${c} set not null`];
  // A list cell (storage.shape array / json) is empty when '{}' / '[]', like null.
  const shape = COLUMN_TYPES.get(col.type).storage.shape;
  const nonEmpty = !isListShape(col.type) ? null : shape === 'array' ? `cardinality(${c}) > 0` : `jsonb_array_length(${c}) > 0`;
  if (nonEmpty) out.push(`alter table ${t} add constraint ${quoteIdent(constraintName(col.id, 'req'))} check (${nonEmpty})`);
  return out;
}

/** Drops `required`: `drop not null` and the non-empty check `ck_<id>_req` if there is one. */
export function dropRequiredSql(table: TableNames, col: PhysicalColumn): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column ${col.key} cannot be made optional`);
  const t = relOf(table);
  return [
    `alter table ${t} alter column ${quoteIdent(userColumnName(col))} drop not null`,
    `alter table ${t} drop constraint if exists ${quoteIdent(constraintName(col.id, 'req'))}`,
  ];
}

/**
 * Drops the unique constraint `uq_<id>` (attached `USING INDEX` by Task 15a's `build_index`; the index took its name)
 * and the unique index `ux_<id>` if there is one.
 */
export function dropUniqueSql(table: TableNames, col: PhysicalColumn): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column ${col.key} has no unique index`);
  userColumnName(col);
  return [
    `alter table ${relOf(table)} drop constraint if exists ${quoteIdent(constraintName(col.id, 'uq'))}`,
    `drop index if exists ${quoteIdent(namesOf(table).schema)}.${quoteIdent(indexName(col.id, 'ux'))}`,
  ];
}

/**
 * The unique index `ux_<id>` from the descriptor's `storage.unique`: `ci_trim` → `(lower(btrim(c)))`, `exact` → `(c)`;
 * null (multi_select, file, status, checkbox, …) is refused (callers answer `invalid_options` first).
 */
export function uniqueIndexSql(table: TableNames, col: PhysicalColumn, opts: IndexOptions = {}): string[] {
  if (isSystemType(col.type) || col.isSystem) throw new Error(`system column ${col.key} cannot be made unique`);
  const mode = uniqueModeOf(col.type);
  if (mode === null) throw new Error(`a ${col.type} column cannot be unique`);
  const c = indexColumn(col, opts);
  const expr = mode === 'ci_trim' ? `lower(btrim(${c}))` : c;
  return [`create unique index ${concurrently(opts)}${indexNameOf(col, 'ux', opts)} on ${relOf(table)} (${expr})`];
}

// ---------------------------------------------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------------------------------------------

/** TG_ARGV[0] of wb_row_before / wb_row_after (02 §2 `private.row_search_text`). */
export interface RowTriggerConfig {
  ws: string;
  table: string;
  /** physical names of the live searchable columns, in column order */
  search: string[];
  /** physical name → column key, for every live user column */
  keys: Record<string, string>;
  /** physical names of the live `sensitive` columns (SP-CB-01): row history records that they changed, never the stored cell. Left out when there are none. */
  sensitive?: string[];
}

export function rowTriggerConfig(meta: TableMeta): RowTriggerConfig {
  const ws = meta.table.workspaceId;
  const table = meta.table.id;
  if (!isUuid(ws) || !isUuid(table)) throw new Error('table meta without uuid ids');
  if (!IDENT_RE.test(meta.schema) || !IDENT_RE.test(meta.physicalName)) throw new Error('table meta without valid physical names');
  const live = [...meta.columnsByKey.values()]
    .filter((c) => !c.isSystem && !isSystemType(c.type) && c.deletedAt == null)
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const search: string[] = [];
  const keys: Record<string, string> = {};
  const sensitive: string[] = [];
  for (const c of live) {
    const phys = userColumnName(c);
    if (!COLUMN_KEY_RE.test(c.key)) throw new Error(`invalid column key ${JSON.stringify(c.key)}`);
    keys[phys] = c.key;
    if (isSearchable(c.type)) search.push(phys);
    if (c.type === 'sensitive') sensitive.push(phys);
  }
  return { ws: ws.toLowerCase(), table: table.toLowerCase(), search, keys, ...(sensitive.length > 0 ? { sensitive } : {}) };
}

/** Drops and recreates wb_row_before / wb_row_after with the table's current config. */
export function triggersSql(meta: TableMeta): string[] {
  const cfg = quoteLiteral(JSON.stringify(rowTriggerConfig(meta)));
  const t = relOf(meta);
  return [
    `drop trigger if exists wb_row_before on ${t}`,
    `drop trigger if exists wb_row_after on ${t}`,
    `create trigger wb_row_before before insert or update on ${t} for each row execute function private.row_before_write(${cfg})`,
    `create trigger wb_row_after after insert or update on ${t} for each row execute function private.row_after_write(${cfg})`,
  ];
}


// ---------------------------------------------------------------------------------------------------------------
// Shadow-column type change (Task 15b)
// ---------------------------------------------------------------------------------------------------------------

/** `alter table … add column "n_<id>" <new pg type>`: metadata-only (nullable, no default), so no rewrite and no long lock. */
export function shadowColumnSql(table: TableNames, col: PhysicalColumn, toType: ColumnType): string[] {
  userColumnName(col);
  const phys = physicalOf(toType); // throws unknown_column_type for an unregistered type
  return [`alter table ${relOf(table)} add column ${quoteIdent(shadowColumnName(col.id))} ${phys.pgType}`];
}

function shadowFunction(table: TableNames, col: { id: string }): string {
  return qualifiedName(namesOf(table).schema, shadowTriggerName(col.id));
}

/**
 * The trigger `wb_shadow_<id>` (BEFORE INSERT OR UPDATE OF the column's stored name, i.e. its key) and its function:
 * `new.n_<id> := case when <convertible(new.<key>)> then <using(new.<key>)> end`, so a write during the backfill converts its own cell. The stored name is re-validated (`userColumnName`) and
 * quoted with `quoteIdent`; the function
 * body is one string literal (`quoteLiteral`), the expressions come from the conversion matrix only, and
 * `search_path = ''` keeps every name resolved from `pg_catalog`.
 */
export function shadowTriggerSql(table: TableNames, col: PhysicalColumn, conv: Conversion): string[] {
  const c = `new.${quoteIdent(userColumnName(col))}`;
  const n = `new.${quoteIdent(shadowColumnName(col.id))}`;
  const body = `begin ${n} := case when ${conv.convertible(c)} then (${conv.using(c)}) end; return new; end`;
  const fn = shadowFunction(table, col);
  return [
    `create function ${fn}() returns trigger language plpgsql set search_path = '' as ${quoteLiteral(body)}`,
    `create trigger ${quoteIdent(shadowTriggerName(col.id))} before insert or update of ${quoteIdent(userColumnName(col))} on ${relOf(table)} for each row execute function ${fn}()`,
  ];
}

/** Removes the trigger and its function (the trigger first); the shadow column itself is `dropShadowColumnSql`. */
export function dropShadowTriggerSql(table: TableNames, col: { id: string }): string[] {
  const fn = shadowFunction(table, col);
  return [`drop trigger if exists ${quoteIdent(shadowTriggerName(col.id))} on ${relOf(table)}`, `drop function if exists ${fn}()`];
}

/** Drops the shadow column (and with it its temporary indexes). */
export function dropShadowColumnSql(table: TableNames, col: { id: string }): string[] {
  return [`alter table ${relOf(table)} drop column if exists ${quoteIdent(shadowColumnName(col.id))}`];
}

/** Marker comment prefix on the shadow column: `wb_shadow:<runId>` ties the column to the one `change_type_backfill` run that owns it. */
export const SHADOW_MARKER_PREFIX = 'wb_shadow:';

/** `comment on column … is 'wb_shadow:<runId>'`: how a job tells its own shadow column from a newer run's (stale jobs do nothing). */
export function shadowMarkerSql(table: TableNames, col: { id: string }, runId: string): string[] {
  if (!isUuid(runId)) throw new Error(`not a uuid: ${JSON.stringify(runId)}`);
  return [`comment on column ${relOf(table)}.${quoteIdent(shadowColumnName(col.id))} is ${quoteLiteral(SHADOW_MARKER_PREFIX + runId.toLowerCase())}`];
}
