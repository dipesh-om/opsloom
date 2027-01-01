import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { ColumnDTO, InflowSync, TableMeta } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { scrubSecret } from '../../../common/http/scrub';
import type { Actor } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { RowWriter } from '../../rows/row-writer';
import { physicalOf, uniqueModeOf } from '../../tables/ddl/column-types';
import type { MappedRecord } from '../mapping/mapping';
import { InflowQuotas } from './quotas';
import { tableRef } from '../../tables/ddl/physical';

export interface UpsertCounts {
  inserted: number;
  updated: number;
  unchanged: number;
  failed: number;
  errors: { rowRef: unknown; reason: string; sample: unknown }[];
  /** (Rev 7 H8) ids written by this batch (inserted plus updated, never unchanged): the caller publishes one `rows.upserted`. */
  rowIds: string[];
  /** (Track R Task 54) rows that landed with a failed `warn` row check: an exception to review, not an error (`failed`). */
  exceptions?: number; // reported in the webhook result; persisting it for runs is a follow-up needing an inflow_runs column
}

/** The failed `warn` checks among a written row's issues (a failed `block` check never lands the row, so it is an error instead). */
export const warnExceptions = (issues: readonly { kind: string; severity?: string | null }[] | undefined): number => (issues ?? []).filter((i) => i.kind === 'check' && i.severity === 'warn').length;

export const SAMPLE_MAX_BYTES = 2048;

/** A source record as an error sample: scrubbed, and cut to `SAMPLE_MAX_BYTES` of JSON text (a string preview then). */
export function errorSample(source: unknown, needles: string[] = []): unknown {
  const clean = scrubSecret(source ?? null, needles);
  const text = JSON.stringify(clean) ?? 'null';
  if (Buffer.byteLength(text, 'utf8') <= SAMPLE_MAX_BYTES) return clean;
  // A string preview whose own JSON text (quotes and escapes included, as it is stored) stays within the cap.
  let cut = text.slice(0, SAMPLE_MAX_BYTES);
  while (cut.length > 0 && Buffer.byteLength(JSON.stringify(`${cut}...`), 'utf8') > SAMPLE_MAX_BYTES) cut = cut.slice(0, -Math.max(1, Math.ceil(cut.length / 50)));
  return `${cut}...`;
}

interface ExistingRow {
  id: string;
  input_key: string;
  version: number;
  row_hash: string | null;
  last_seen: string | null;
  source_id: string | null;
  archived: boolean;
}

/** Errors that mean the whole page cannot be written (not one bad record): re-thrown so the page fails or retries. */
export const BATCH_LEVEL_CODES = new Set(['table_archived', 'schema_changed', 'not_ready']);

const REASON_MAX_BYTES = 500;

/** Keys the unique index treats as equal must be equal here too: `ci_trim` = `lower(btrim(k))` (btrim strips spaces only). */
export function normalizeKey(key: string, mode: 'ci_trim' | 'exact' | null): string {
  return mode === 'ci_trim' ? key.replace(/^ +| +$/g, '').toLowerCase() : key;
}

/**
 * (CE-M6) Live rows this sync owns whose key is not among a dry run's claimed keys (`inflow_dry_run_keys`): what a real full run
 * would archive or delete. The key is compared with the unique index's own comparison, as `keyLookupQuery` does.
 */
export function dryRunMissingCountQuery(table: TableMeta, keyCol: { type: string; physicalName: string }, ws: string, syncId: string, runId: string) {
  const { rel, guard } = tableRef(table);
  const col = sql.id('r', keyCol.physicalName);
  const mode = uniqueModeOf(keyCol.type);
  const same =
    mode === 'ci_trim'
      ? sql`lower(btrim(${col})) = lower(btrim(k.key))`
      : sql`${col} = k.key::${sql.raw(physicalOf(keyCol.type).pgType)}`;
  return sql<{ n: string }>`
    select count(*)::text as n from ${rel} r
    where ${guard} and r._source_id = ${syncId}::uuid and r.archived_at is null
      and not exists (select 1 from public.inflow_dry_run_keys k where k.workspace_id = ${ws}::uuid and k.run_id = ${runId}::uuid and ${same})`;
}

/**
 * Existing rows for `keys`, matched with the unique index's own comparison so the index is usable: `ci_trim` joins on
 * `lower(btrim(col)) = lower(btrim(key))`, `exact` on `col = key::<pgType>` (numeric `5` = `5.00`, timestamps by
 * instant, uuid case-insensitively). The input key comes back with each match. The column is never cast.
 */
export function keyLookupQuery(table: TableMeta, keyCol: { type: string; physicalName: string }, keys: string[]) {
  const { rel, guard } = tableRef(table);
  const col = sql.id('r', keyCol.physicalName);
  const mode = uniqueModeOf(keyCol.type);
  const join =
    mode === 'ci_trim'
      ? sql`lower(btrim(${col})) = lower(btrim(k.key))`
      : sql`${col} = k.key::${sql.raw(physicalOf(keyCol.type).pgType)}`;
  return sql<ExistingRow>`
    select r.id, k.key as input_key, r.version, r._row_hash as row_hash, r._last_seen_sync_run::text as last_seen,
           r._source_id::text as source_id, (r.archived_at is not null) as archived
    from unnest(${keys}::text[]) as k(key)
    join ${rel} r on ${join}
    where ${guard}`;
}

/**
 * Track E Task 7: writes one page of mapped records through A's `RowWriter` (origin `inflow`, `events: 'page'`, so the
 * caller publishes a single `rows.upserted`). The writer sets `_source_id`, `_external_key`, `_row_hash` and
 * `_last_seen_sync_run` from `opts.inflow` and `opts.syncRunId` (C8). Runs inside the caller's transaction and never
 * commits anything itself: a `quota_exceeded` from the row quota must abort that transaction.
 */
@Injectable()
export class InflowUpserter {
  constructor(
    private readonly writer: RowWriter,
    private readonly quotas: InflowQuotas,
  ) {}

  /**
   * `mapped[i]` is the mapping of `sources[i]`. Skipped records (filtered out) are ignored entirely. With an upsert key:
   * a missing key inserts; a key already handled in this run (`_last_seen_sync_run = runId`, or earlier in this batch)
   * is unchanged (no second write, no second event); an equal hash claims and marks the row seen; anything else
   * updates. A no-op update (the writer returns early when no value differs) still claims the row, and counts as
   * unchanged. An archived match is restored first (`on_delete: mark` archived it) and counts as updated. Without a
   * key every record inserts. Each write runs under a savepoint, so a rejected row is `failed` and the rest commit;
   * `table_archived` and `schema_changed` are re-thrown. `needles` are connection secrets removed from error samples.
   */
  async upsertBatch(
    tx: Transaction<DB>,
    table: TableMeta,
    sync: InflowSync,
    runId: string,
    mapped: MappedRecord[],
    sources: unknown[],
    opts: { needles?: string[]; rowRef?: (i: number, key: string | null) => unknown } = {},
  ): Promise<UpsertCounts> {
    const ws = table.table.workspaceId;
    const needles = opts.needles ?? [];
    const counts: UpsertCounts = { inserted: 0, updated: 0, unchanged: 0, failed: 0, errors: [], rowIds: [], exceptions: 0 };
    const actor: Actor = { kind: 'inflow', userId: null, syncId: sync.id, roles: [], attributes: {} };
    // SP-CB-01: a source record may carry the plain value of a sensitive column; no sample of it is kept (a sync run's errors are readable by sync admins)
    const hasSensitive = [...table.columnsByKey.values()].some((c) => c.type === 'sensitive');
    const fail = (i: number, m: MappedRecord, reason: string): void => {
      counts.failed += 1;
      counts.errors.push({ rowRef: opts.rowRef ? opts.rowRef(i, m.key) : (m.key ?? i), reason: capReason(scrubSecret(reason, needles)), sample: hasSensitive ? null : errorSample(sources[i], needles) });
    };

    let keyCol: (ColumnDTO & { physicalName: string }) | null = null;
    if (sync.upsertKeyColumnId !== null) {
      keyCol = [...table.columnsByKey.values()].find((c) => c.id === sync.upsertKeyColumnId) ?? null;
      if (!keyCol) throw new PlatformError('invalid_config', 'The upsert key column does not exist', { upsertKeyColumnId: sync.upsertKeyColumnId });
    }
    const mode = keyCol ? uniqueModeOf(keyCol.type) : null;

    const existing = new Map<string, ExistingRow>();
    if (keyCol !== null) {
      const keys = [...new Set(mapped.filter((m) => !m.skipped && m.key !== null && Object.keys(m.errors).length === 0).map((m) => m.key as string))];
      if (keys.length > 0) {
        for (const r of (await keyLookupQuery(table, keyCol, keys).execute(tx)).rows) existing.set(r.input_key, r);
      }
    }

    const seenInBatch = new Set<string>();
    const handledIds = new Set<string>();
    const touch: string[] = [];
    const claim: { id: string; key: string | null; hash: string }[] = [];

    for (let i = 0; i < mapped.length; i++) {
      const m = mapped[i]!;
      if (m.skipped) continue;
      const errKeys = Object.keys(m.errors);
      if (errKeys.length > 0) {
        fail(i, m, errKeys.map((k) => `${k}: ${m.errors[k]}`).join('; '));
        continue;
      }
      const writeOpts = { syncRunId: runId, events: 'page' as const, inflow: { sourceId: sync.id, externalKey: m.key, rowHash: m.hash } };

      let target: string | null = null;
      let baseVersion = 0;
      let restored = false;
      let normKey: string | null = null;
      if (keyCol !== null && m.key !== null) {
        normKey = normalizeKey(m.key, mode);
        if (seenInBatch.has(normKey)) {
          counts.unchanged += 1;
          continue;
        }
        const ex = existing.get(m.key);
        if (ex) {
          if (handledIds.has(ex.id) || ex.last_seen === runId) {
            seenInBatch.add(normKey);
            counts.unchanged += 1;
            continue;
          }
          handledIds.add(ex.id);
          target = ex.id;
          baseVersion = ex.version;
          if (ex.archived) {
            // its own savepoint: a restore can collide with a unique key, which fails this row and not the batch
            await sql`savepoint inflow_restore`.execute(tx);
            try {
              const [row] = await this.writer.setArchived(tx, table, [ex.id], false, 'inflow', actor, { syncRunId: runId, events: 'page' });
              await sql`release savepoint inflow_restore`.execute(tx);
              restored = true;
              baseVersion = row?.version ?? baseVersion;
            } catch (e) {
              await sql`rollback to savepoint inflow_restore`.execute(tx);
              if (!(e instanceof PlatformError) || BATCH_LEVEL_CODES.has(e.code)) throw e;
              handledIds.delete(ex.id);
              fail(i, m, reasonOf(e));
              continue;
            }
          }
          if (ex.row_hash === m.hash) {
            seenInBatch.add(normKey);
            if (restored) {
              counts.updated += 1;
              counts.rowIds.push(ex.id);
              claim.push({ id: ex.id, key: m.key, hash: m.hash });
            } else {
              counts.unchanged += 1;
              if (ex.source_id === sync.id) touch.push(ex.id);
              else claim.push({ id: ex.id, key: m.key, hash: m.hash });
            }
            continue;
          }
        }
      }

      await sql`savepoint inflow_row`.execute(tx);
      try {
        const row = await this.writer.write(tx, table, target, m.values, 'inflow', actor, writeOpts);
        await sql`release savepoint inflow_row`.execute(tx);
        if (warnExceptions(row.ruleIssues) > 0) counts.exceptions = (counts.exceptions ?? 0) + 1;
        if (normKey !== null) seenInBatch.add(normKey);
        if (target === null) {
          counts.inserted += 1;
          counts.rowIds.push(row.id);
        } else if (row.version === baseVersion && !restored) {
          // The writer returns early when no value differs, so the ownership columns were not written: claim below.
          counts.unchanged += 1;
          claim.push({ id: row.id, key: m.key, hash: m.hash });
        } else {
          counts.updated += 1;
          counts.rowIds.push(row.id);
        }
      } catch (e) {
        await sql`rollback to savepoint inflow_row`.execute(tx);
        if (!(e instanceof PlatformError)) throw e;
        if (BATCH_LEVEL_CODES.has(e.code)) throw e;
        fail(i, m, reasonOf(e));
      }
    }

    const { rel, guard } = tableRef(table);
    for (const c of claim) {
      await sql`
        update ${rel} set _source_id = ${sync.id}::uuid, _external_key = ${c.key}, _row_hash = ${c.hash}, _last_seen_sync_run = ${runId}::uuid
        where ${guard} and id = ${c.id}::uuid`.execute(tx);
    }
    await this.writer.markSeen(tx, table, touch, runId);
    await this.quotas.consumeRows(tx, ws, counts.inserted + counts.updated);
    return counts;
  }
}

function capReason(reason: string): string {
  if (Buffer.byteLength(reason, 'utf8') <= REASON_MAX_BYTES) return reason;
  let cut = reason.slice(0, REASON_MAX_BYTES);
  while (Buffer.byteLength(`${cut}...`, 'utf8') > REASON_MAX_BYTES) cut = cut.slice(0, -1);
  return `${cut}...`;
}

function reasonOf(e: PlatformError): string {
  const errs = (e.details as { errors?: unknown } | undefined)?.errors;
  return errs ? `${e.message}: ${JSON.stringify(errs)}` : e.message;
}
