import type { AttributeDefinitionDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { loadTableMeta } from '../access/interim/table-catalog';
import { scopeRefs } from '../access/scope';
import type { JsonLogic } from '@wb/types';
import { tableRef } from '../tables/ddl/physical';

export type AttributeSource = NonNullable<AttributeDefinitionDTO['source']>;

/** Column types a source may use as its label (rendered as text). */
export const LABEL_COLUMN_TYPES: readonly string[] = ['text', 'long_text', 'email', 'url', 'phone', 'single_select'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** `unknown_table` unless `tableId` is a non-archived table of the workspace; returns its key. */
export async function assertLiveTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<string> {
  const r = isUuid(tableId)
    ? await sql<{ key: string }>`
        select key from public.data_tables
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and archived_at is null`.execute(tx)
    : { rows: [] as { key: string }[] };
  if (!r.rows[0]) throw new PlatformError('unknown_table', 'The source table does not exist or is archived.', { table: tableId });
  return r.rows[0].key;
}

/** Attribute save: the source table is live and `labelColumn` is a live text-like column of it (`invalid_options`). */
export async function assertSourceValid(tx: Transaction<DB>, ws: string, source: AttributeSource): Promise<void> {
  await assertLiveTable(tx, ws, source.table);
  const c = await sql<{ type: string }>`
    select type from public.data_columns
    where workspace_id = ${ws}::uuid and table_id = ${source.table}::uuid and key = ${source.labelColumn} and deleted_at is null`.execute(tx);
  if (!c.rows[0] || !LABEL_COLUMN_TYPES.includes(c.rows[0].type)) {
    throw new PlatformError('invalid_options', `"${source.labelColumn}" is not a text column of the source table.`, { labelColumn: source.labelColumn });
  }
}

/** Every `actor.attributes.<key>` read by any of `rules`. */
export function usedAttributeKeys(rules: readonly (JsonLogic | null)[]): Set<string> {
  return new Set(rules.flatMap((r) => (r == null ? [] : scopeRefs(r).actorAttributes)));
}

/**
 * Scope save: every sourced attribute in `keys` must still point at a live table of the workspace (`unknown_table`),
 * so a scope never compiles against an archived source.
 */
export async function assertUsedSourcesLive(
  tx: Transaction<DB>,
  ws: string,
  defs: readonly Pick<AttributeDefinitionDTO, 'key' | 'source'>[],
  keys: Iterable<string>,
): Promise<void> {
  const used = new Set(keys);
  const tables = new Set(defs.filter((d) => d.source && used.has(d.key)).map((d) => d.source!.table));
  for (const t of tables) await assertLiveTable(tx, ws, t);
}

/**
 * Companion of `validateAttributes` for sourced attributes (already shape-checked: uuid strings / unique uuid lists):
 * every id must be an existing, non-archived row of the source table in this workspace, else `bad_attributes` with
 * `Must be a row of <table key>` (one message for unknown, archived, foreign and malformed ids).
 */
export async function assertSourcedRowsExist(
  tx: Transaction<DB>,
  ws: string,
  defs: readonly Pick<AttributeDefinitionDTO, 'key' | 'type' | 'source'>[],
  values: Record<string, unknown>,
): Promise<void> {
  const errors: Record<string, string> = {};
  for (const def of defs) {
    if (!def.source || !(def.key in values)) continue;
    const v = values[def.key];
    const ids = Array.isArray(v) ? v : [v];
    let tableKey = 'the source table'; // never the raw table id
    let found = new Set<string>();
    try {
      const meta = await loadTableMeta(tx, def.source.table, { workspaceId: ws });
      tableKey = meta.table.key;
      if (!meta.table.archivedAt && ids.every(isUuid)) {
        const { rel, guard } = tableRef(meta);
        const r = await sql<{ id: string }>`select id from ${rel} where ${guard} and id = any(${ids}::uuid[]) and archived_at is null`.execute(tx);
        found = new Set(r.rows.map((x) => x.id));
      }
    } catch (e) {
      if (!(e instanceof PlatformError) || e.code !== 'not_found') throw e;
    }
    if (!ids.every((id) => found.has(id as string))) {
      errors[def.key] = `Must be a row of ${tableKey}`;
    }
  }
  if (Object.keys(errors).length > 0) throw new PlatformError('bad_attributes', 'Some attribute values are not valid.', { errors });
}

/**
 * Companion of `validateAttributes` for `member` attributes (already shape-checked: lower-case uuid strings): every id
 * must be an active member of this workspace, else `bad_attributes` with `Must be an active member`. Callers pass only
 * new or changed values, so a manager suspended since never blocks an unrelated edit.
 */
export async function assertMembersActive(
  tx: Transaction<DB>,
  ws: string,
  defs: readonly Pick<AttributeDefinitionDTO, 'key' | 'type'>[],
  values: Record<string, unknown>,
): Promise<void> {
  const keys = defs.filter((d) => d.type === 'member' && d.key in values).map((d) => d.key);
  if (keys.length === 0) return;
  const ids = [...new Set(keys.map((k) => values[k] as string))];
  const r = await sql<{ id: string }>`
    select user_id::text as id from public.workspace_members
    where workspace_id = ${ws}::uuid and status = 'active' and user_id = any(${ids}::uuid[])
    for share`.execute(tx);
  const active = new Set(r.rows.map((x) => x.id));
  const errors: Record<string, string> = {};
  for (const k of keys) if (!active.has(values[k] as string)) errors[k] = 'Must be an active member';
  if (Object.keys(errors).length > 0) throw new PlatformError('bad_attributes', 'Some attribute values are not valid.', { errors });
}
