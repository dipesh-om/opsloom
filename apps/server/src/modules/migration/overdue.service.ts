import { Injectable } from '@nestjs/common';
import type { MigrationOverdueItem, MigrationOverduePage, MigrationOverdueQuery, MigrationRestartTimersResult } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { EngineService } from '../engine/engine.service';
import { AuditService } from '../workspace/audit.service';

const ISO_US = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;
const CURSOR_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const encodeCursor = (since: string, runId: string): string => Buffer.from(`${since}|${runId}`).toString('base64url');
function decodeCursor(cursor: string): { since: string; runId: string } {
  const m = CURSOR_RE.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!m) throw new PlatformError('invalid_values', 'The cursor is not valid', { errors: { cursor: 'invalid' } });
  return { since: m[1]!, runId: m[2]! };
}

/**
 * MIG1-T4: the queue of runs adopted with `overduePolicy: 'hold'` whose timers were already due, and the restart that starts their timers
 * from now. Both need `migration_overdue_manage` (the controller checks it); the restart is audited and writes the run's history.
 */
@Injectable()
export class OverdueService {
  constructor(
    private readonly db: DbService,
    private readonly engine: EngineService,
    private readonly audit: AuditService,
  ) {}

  /** Oldest overdue first, keyset-paged on (overdue_since, run id); `cursor` is null on the last page. */
  async list(ctx: TenantContext, q: MigrationOverdueQuery): Promise<MigrationOverduePage> {
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const rows = (
        await sql<MigrationOverdueItem>`
          select a.run_id as "runId", a.row_id as "rowId", a.workflow_id as "workflowId", a.table_id as "tableId", a.state_key as "stateKey",
                 to_char(a.overdue_since at time zone 'UTC', ${sql.raw(`'${ISO_US}'`)}) as "overdueSince"
            from public.migration_adoptions a
            join public.workflow_runs r on r.workspace_id = a.workspace_id and r.id = a.run_id and r.status = 'running'
           where a.workspace_id = ${ws}::uuid and a.migration_overdue
             ${q.workflowId ? sql`and a.workflow_id = ${q.workflowId}::uuid` : sql``}
             ${q.tableId ? sql`and a.table_id = ${q.tableId}::uuid` : sql``}
             ${q.minAgeHours !== undefined ? sql`and a.overdue_since <= now() - make_interval(secs => ${q.minAgeHours * 3600})` : sql``}
             ${after ? sql`and (a.overdue_since, a.run_id) > (${after.since}::timestamptz, ${after.runId}::uuid)` : sql``}
           order by a.overdue_since, a.run_id
           limit ${q.limit + 1}`.execute(tx)
      ).rows;
      const items = rows.slice(0, q.limit);
      const last = items[items.length - 1];
      return { items, cursor: rows.length > q.limit && last ? encodeCursor(last.overdueSince, last.runId) : null };
    });
  }

  async restart(ctx: TenantContext, runId: string): Promise<MigrationRestartTimersResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const result = await this.engine.restartMigrationTimers(tx, ctx, runId);
      await this.audit.write(tx, ctx, { action: 'migration.timers.restart', targetType: 'workflow_run', targetId: runId, data: { timers: result.timers } });
      return result;
    });
  }
}
