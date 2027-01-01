import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';

/** A successful earlier `pre_call` row of the same run, operation and inputs. */
export interface ReusableCall {
  callId: string;
  status: number | null;
  output: unknown;
}

/** O logs at most 64 KB of an output (track O limits); a row at or above that size may have been cut, so it is never reused. */
const MAX_REUSE_OUTPUT_BYTES = 64 * 1024;

/** O's marker for a cut output is exactly `{truncated: true, bytes}`; any other object with such a key is real data. */
const isTruncatedMarker = (o: unknown): boolean => {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return false;
  const keys = Object.keys(o);
  return keys.length === 2 && keys.includes('bytes') && (o as Record<string, unknown>).truncated === true;
};

/** What stage 4 reads from the integrations ledger (`integration_calls`, `connector_operations`): reads the tables O owns (`wb_app` has select on both); the migration is on this branch, the service is not. */
@Injectable()
export class SqlPreCallLedger {
  constructor(private readonly db: DbService) {}

  /** The operation's facts by `"connector.operation"`; null when the workspace has no such operation. */
  async operation(ctx: TenantContext, key: string): Promise<{ readOnly: boolean } | null> {
    const [connector, op] = split(key);
    return this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
      const r = await sql<{ read_only: boolean }>`
        select o.read_only from public.connector_operations o
        join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
        where o.workspace_id = ${ctx.workspaceId}::uuid and c.key = ${connector} and o.key = ${op}`.execute(tx);
      return r.rows[0] ? { readOnly: r.rows[0].read_only } : null;
    });
  }

  /**
   * SP2-02 slice 4: the answer the newest successful `pre_call` of this run, operation and EXACT rendered inputs got (what a dry
   * run just made), for a sample to record. The inputs are the saver's own render, so a call made over data the saver cannot see
   * (another input value) never matches. Null when there is none, or when its logged output is cut or at the log size.
   */
  async latestAnswer(ctx: TenantContext, q: { runId: string; operation: string; inputs: unknown }): Promise<{ status: number | null; output: unknown } | null> {
    const [connector, op] = split(q.operation);
    return this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
      const r = await sql<{ status_code: number | null; output: unknown; size: number | null }>`
        select status_code, output, octet_length(output::text) as size
        from public.integration_calls
        where workspace_id = ${ctx.workspaceId}::uuid and run_id = ${q.runId}::uuid and context = 'pre_call' and ok
          and connector_key = ${connector} and operation_key = ${op}
          and inputs = ${JSON.stringify(q.inputs ?? {})}::jsonb
        order by created_at desc, id desc limit 1`.execute(tx);
      const row = r.rows[0];
      if (!row || (row.size ?? 0) >= MAX_REUSE_OUTPUT_BYTES || isTruncatedMarker(row.output)) return null;
      return { status: row.status_code, output: row.output };
    });
  }

  /**
   * The newest successful `pre_call` row for this run, operation and (rendered) inputs younger than `maxAgeMinutes`, whose
   * logged output is not truncated; null when there is none.
   */
  async findReusable(ctx: TenantContext, q: { runId: string; operation: string; inputs: unknown; maxAgeMinutes: number }): Promise<ReusableCall | null> {
    if (!(q.maxAgeMinutes > 0)) return null;
    const [connector, op] = split(q.operation);
    return this.db.withWorker(ctx.workspaceId, ctx.requestId, async (tx) => {
      const r = await sql<{ id: string; status_code: number | null; output: unknown; size: number | null }>`
        select id, status_code, output, octet_length(output::text) as size
        from public.integration_calls
        where workspace_id = ${ctx.workspaceId}::uuid and run_id = ${q.runId}::uuid and context = 'pre_call' and ok
          and connector_key = ${connector} and operation_key = ${op}
          -- a switched-off connector answers nothing, not even from the ledger (SP-CB-02)
          and exists (select 1 from public.connectors c where c.workspace_id = integration_calls.workspace_id and c.key = ${connector} and c.enabled)
          and inputs = ${JSON.stringify(q.inputs ?? {})}::jsonb
          and created_at > now() - (${q.maxAgeMinutes}::float8 * interval '1 minute')
          -- an operation edited after the call answers differently now: its old output is not reused
          and not exists (
            select 1 from public.connector_operations o
            join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
            where o.workspace_id = integration_calls.workspace_id and c.key = ${connector} and o.key = ${op}
              and o.updated_at > integration_calls.created_at)
        order by created_at desc, id desc limit 1`.execute(tx);
      const row = r.rows[0];
      if (!row || (row.size ?? 0) >= MAX_REUSE_OUTPUT_BYTES || isTruncatedMarker(row.output)) return null;
      return { callId: row.id, status: row.status_code, output: row.output };
    });
  }
}

function split(key: string): [string, string] {
  const i = key.indexOf('.');
  return i < 0 ? [key, ''] : [key.slice(0, i), key.slice(i + 1)];
}
