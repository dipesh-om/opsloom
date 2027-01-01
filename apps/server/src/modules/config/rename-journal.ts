import { FILE_SCHEMAS, type RenameEntry } from '@wb/config-format';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/**
 * The rename journal of a workspace (config as code, spec section 5): an ordered list of `kind from -> to` entries that the builder
 * records as it renames an object, that `wb pull` writes to `workspace/renames.yaml`, and that `wb plan` reads to show a rename
 * instead of a remove plus an add. Order is the replay order (a child may be renamed before its parent, and a -> b -> c chains), so it
 * is read by `seq`, a per-workspace counter assigned by `recordRename`: neither the uuid v7 id (clock based) nor `created_at` (`now()`, equal inside one transaction)
 * is strictly ordered.
 *
 * Names: a table, workflow, form, function, rule, report, connector or role by its key; a column `<table>.<column>`; a state or
 * transition `<workflow>.<key>`; an operation `<connector>.<key>`. Both sides of a nested entry share the parent.
 */

/** Refuses an entry the journal could not replay: a kind the format does not know, an empty or identical pair, or a nested name that is not `<parent>.<key>` on both sides with one parent. */
export function assertRenameEntry(e: RenameEntry): void {
  if (!FILE_SCHEMAS.renames.safeParse({ renames: [e] }).success) throw new Error('not a rename entry of the config format');
  if (!e.from || !e.to || e.from === e.to) throw new Error('a rename needs two different keys');
  if (e.kind === 'column' || e.kind === 'state' || e.kind === 'transition' || e.kind === 'operation') {
    const f = e.from.split('.');
    const t = e.to.split('.');
    if (f.length !== 2 || t.length !== 2 || !f[0] || !f[1] || !t[1] || f[0] !== t[0]) throw new Error(`a ${e.kind} rename is <parent>.<key> to <parent>.<key>`);
  }
}

/** Appends an entry in the caller's transaction (it commits or rolls back with the rename it records). Runs as `wb_app` (the journal's role): inside `withDdl`, wrap it in `ddl.withRole(tx, 'wb_app', ...)`. */
export async function recordRename(tx: Transaction<DB>, ws: string, e: RenameEntry, opts: { draftVersionId?: string } = {}): Promise<void> {
  assertRenameEntry(e);
  // numbered per workspace (no identity column on a tenant table): one writer at a time takes the next number, under the workspace's own lock
  await sql`select pg_advisory_xact_lock(hashtextextended(${'rename_journal:' + ws}, 0))`.execute(tx);
  await sql`
    insert into public.config_rename_journal (workspace_id, seq, kind, from_key, to_key, draft_version_id)
    values (${ws}::uuid, (select coalesce(max(seq), 0) + 1 from public.config_rename_journal where workspace_id = ${ws}::uuid), ${e.kind}, ${e.from}, ${e.to}, ${opts.draftVersionId ?? null}::uuid)`.execute(tx);
}

/**
 * A state or transition rename made in a draft is pending: it describes a graph that is not published yet, so the exporter must not see
 * it until that draft is published (then it is the published graph's history). Called by the publish, in its transaction, as `wb_app`.
 */
export async function releaseDraftRenames(tx: Transaction<DB>, ws: string, draftVersionId: string): Promise<void> {
  await sql`update public.config_rename_journal set draft_version_id = null where workspace_id = ${ws}::uuid and draft_version_id = ${draftVersionId}::uuid`.execute(tx);
}

/** The journal in insertion order, without the entries still pending on a draft. */
export async function journalSince(tx: Transaction<DB>, ws: string): Promise<RenameEntry[]> {
  const rows = (await sql<{ kind: string; from_key: string; to_key: string }>`
    select kind, from_key, to_key from public.config_rename_journal where workspace_id = ${ws}::uuid and draft_version_id is null order by seq`.execute(tx)).rows;
  return rows.map((r) => ({ kind: r.kind as RenameEntry['kind'], from: r.from_key, to: r.to_key }));
}

/** Whether the journal already has an entry of `kind` that renamed something to `key` (the rename of `key` continues a chain, so it is recorded even when no published version has it). */
export async function journalHasTarget(tx: Transaction<DB>, ws: string, kind: RenameEntry['kind'], key: string): Promise<boolean> {
  return (await sql`select 1 from public.config_rename_journal where workspace_id = ${ws}::uuid and kind = ${kind} and to_key = ${key} limit 1`.execute(tx)).rows.length > 0;
}
