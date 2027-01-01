import { sql, type Transaction } from 'kysely';
import { traceOf } from './trace-binding';
import type { DB } from './schema.generated';

type StepKind = 'run' | 'event' | 'job' | 'call' | 'inflow_run' | 'timer' | 'row';
export interface StepRef {
  kind: StepKind;
  id: string;
  /** `kind = 'row'` only: the table of the row. */
  tableId?: string;
}

/** At most this many links leave one step; the rest are dropped (a `fanout_capped` link records the cap, spec §12). */
const FANOUT_CAP = 1000;

/** The trace id to write into a ledger row's `trace_id` column in this transaction, or null (a scheduled or system transaction). */
export function traceIdOf(tx: Transaction<DB>): string | null {
  return traceOf(tx)?.traceId ?? null;
}

/**
 * Writes the causal edge `from -> to` of the trace bound to `tx` (no-op without one), in the same transaction as the step
 * it describes. `from` defaults to the step that is running (`causedBy`), else the action itself (the root edge).
 * Idempotent (`on conflict do nothing`: a retry or redelivery adds nothing). Ids only: no payload, no names.
 */
export async function linkStep(tx: Transaction<DB>, ws: string, to: StepRef, via: string, from?: { kind: string; id: string }): Promise<void> {
  await linkSteps(tx, ws, [to], via, from);
}

export async function linkSteps(tx: Transaction<DB>, ws: string, tos: StepRef[], via: string, from?: { kind: string; id: string }): Promise<void> {
  const t = traceOf(tx);
  if (!t || tos.length === 0) return;
  const f = from ?? t.causedBy ?? { kind: 'action', id: t.traceId };
  const taken = Number(
    (
      await sql<{ n: string }>`
        select count(*)::text n from public.trace_links
         where workspace_id = ${ws}::uuid and trace_id = ${t.traceId}::uuid and from_kind = ${f.kind} and from_id = ${f.id}::uuid`.execute(tx)
    ).rows[0]?.n ?? 0,
  );
  const room = Math.max(0, FANOUT_CAP - taken);
  const keep = tos.slice(0, room);
  const dropped = tos.length - keep.length;
  const rows = keep.map((s) => ({ k: s.kind, i: s.id, tb: s.tableId ?? null }));
  if (rows.length > 0) {
    await sql`
      insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, to_table_id, via)
      select ${ws}::uuid, ${t.traceId}::uuid, ${f.kind}, ${f.id}::uuid, r.k, r.i, r.tb, ${via}
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(k text, i uuid, tb uuid)
      on conflict do nothing`.execute(tx);
  }
  if (dropped > 0) {
    // one summary edge; wb_app cannot update it, so `count` is the cap that was reached
    await sql`
      insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via, count)
      values (${ws}::uuid, ${t.traceId}::uuid, ${f.kind}, ${f.id}::uuid, 'fanout', ${f.id}::uuid, 'fanout_capped', ${FANOUT_CAP})
      on conflict do nothing`.execute(tx);
  }
}

/** At most this many keys per trace; further ones are dropped (spec §5.3). */
const KEYS_CAP = 200;

export type TraceKey =
  | { kind: 'record'; tableId: string; rowId: string }
  | { kind: 'run' | 'job' | 'sync'; refId: string }
  | { kind: 'correlation' | 'custom'; localKey: string };

/** Adds search keys to the trace bound to `tx` (no-op without one). Typed columns, idempotent, capped per trace. */
export async function addTraceKeys(tx: Transaction<DB>, ws: string, keys: TraceKey[]): Promise<void> {
  const t = traceOf(tx);
  if (!t || keys.length === 0) return;
  const have = Number(
    (await sql<{ n: string }>`select count(*)::text n from public.trace_keys where workspace_id = ${ws}::uuid and trace_id = ${t.traceId}::uuid`.execute(tx)).rows[0]?.n ?? 0,
  );
  const rows = keys.slice(0, Math.max(0, KEYS_CAP - have)).map((k) => ({
    kind: k.kind,
    tb: k.kind === 'record' ? k.tableId : null,
    rw: k.kind === 'record' ? k.rowId : null,
    rf: 'refId' in k ? k.refId : null,
    lk: 'localKey' in k ? k.localKey.slice(0, 128) : null,
  }));
  if (rows.length === 0) return;
  await sql`
    insert into public.trace_keys (workspace_id, trace_id, key_kind, table_id, row_id, ref_id, local_key)
    select ${ws}::uuid, ${t.traceId}::uuid, r.kind, r.tb, r.rw, r.rf, r.lk
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(kind text, tb uuid, rw uuid, rf uuid, lk text)
    on conflict do nothing`.execute(tx);
}
