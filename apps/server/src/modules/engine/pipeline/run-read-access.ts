import { Injectable } from '@nestjs/common';
import { isUuid } from '@wb/types';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { RunReadAccess } from '../../integrations/run-access.port';
import { RunAccess } from './run-access';

/**
 * (Task 18b) D's `RUN_READ_ACCESS` (O's token, `EngineModule` binds it): the same rule as the runs endpoints, `RunAccess.canRead`
 * (workspace-scoped; an unknown run is unreadable).
 */
@Injectable()
export class EngineRunReadAccess implements RunReadAccess {
  constructor(
    private readonly db: DbService,
    private readonly access: RunAccess,
  ) {}

  async canRead(ctx: TenantContext, runId: string): Promise<boolean> {
    if (!isUuid(runId)) return false;
    const run = await this.db.withTenant(ctx, (tx) =>
      tx
        .selectFrom('workflow_runs')
        .select(['id', 'workflow_id', 'table_id', 'row_id', 'started_by'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', runId.toLowerCase())
        .executeTakeFirst(),
    );
    if (!run) return false;
    return this.access.canRead(ctx, { id: run.id, workflowId: run.workflow_id, tableId: run.table_id, rowId: run.row_id, startedBy: run.started_by });
  }
}
