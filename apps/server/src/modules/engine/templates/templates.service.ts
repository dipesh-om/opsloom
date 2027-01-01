import { Injectable } from '@nestjs/common';
import { WORKFLOW_TEMPLATES_MAX, type WorkflowTemplate, type WorkflowTemplateCreate, type WorkflowTemplateUse } from '@wb/types';
import { type Selectable, sql } from 'kysely';
import { notFound, PlatformError } from '../../../common/errors';
import { isObject } from '../../../common/is-object';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { WorkflowTemplates } from '../../../db/schema.generated';
import { AuditService } from '../../workspace/audit.service';
import { requirePermission } from '../../functions/functions.service';
import { WorkflowExportDocSchema } from '../workflow-export';
import { WorkflowsService, type ImportResult } from '../workflows.service';

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
/** The list shape: counts instead of the document. */
const COLUMNS = ['id', 'name', 'description', 'source_workflow_key', 'created_by', 'created_at'] as const;

/**
 * SP-T4: workspace workflow templates. A template is the masked export document of a version, kept under a name
 * (`design_workflows` for every route). "Use" starts a new workflow from it through the ordinary import, so forms, roles,
 * functions and tables are matched by key in this workspace and the same report comes back. A template is a snapshot.
 */
@Injectable()
export class WorkflowTemplatesService {
  constructor(
    private readonly db: DbService,
    private readonly workflows: WorkflowsService,
    private readonly audit: AuditService,
  ) {}

  list(ctx: TenantContext): Promise<WorkflowTemplate[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      const rows = await tx
        .selectFrom('workflow_templates')
        .select([...COLUMNS, sql<number>`jsonb_array_length(document->'states')`.as('states'), sql<number>`jsonb_array_length(document->'transitions')`.as('transitions')])
        .where('workspace_id', '=', ctx.workspaceId)
        .orderBy('name')
        .execute();
      return rows.map(toDTO);
    });
  }

  /** The version must be in this workspace (404 otherwise) and the actor must be able to design its workflow. */
  async create(ctx: TenantContext, req: WorkflowTemplateCreate): Promise<WorkflowTemplate> {
    return this.#write(() =>
      this.db.withTenant(ctx, async (tx) => {
        await requirePermission(tx, ctx, 'design_workflows');
        const { doc, key } = await this.workflows.docForTemplate(tx, ctx, req.versionId);
        // one writer at a time per workspace, so the count below cannot be raced past the cap
        await sql`select pg_advisory_xact_lock(hashtextextended(${`wb-templates:${ctx.workspaceId}`}, 0))`.execute(tx);
        const count = Number((await tx.selectFrom('workflow_templates').select((eb) => eb.fn.countAll().as('n')).where('workspace_id', '=', ctx.workspaceId).executeTakeFirstOrThrow()).n);
        if (count >= WORKFLOW_TEMPLATES_MAX) throw new PlatformError('quota_exceeded', `A workspace keeps at most ${WORKFLOW_TEMPLATES_MAX} templates`, { limit: WORKFLOW_TEMPLATES_MAX });
        const row = await tx
          .insertInto('workflow_templates')
          .values({ workspace_id: ctx.workspaceId, name: req.name, description: req.description ?? '', source_workflow_key: key, document: JSON.stringify(doc), created_by: ctx.actor.userId })
          .returning([...COLUMNS])
          .executeTakeFirstOrThrow();
        await this.audit.write(tx, ctx, { action: 'workflow_template.created', targetType: 'workflow_template', targetId: row.id, data: { name: row.name, sourceWorkflowKey: key, versionId: req.versionId, states: doc.states.length, transitions: doc.transitions.length } });
        return toDTO({ ...row, states: doc.states.length, transitions: doc.transitions.length });
      }),
    );
  }

  async remove(ctx: TenantContext, id: string): Promise<void> {
    await this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      const row = await tx.deleteFrom('workflow_templates').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).returning(['id', 'name']).executeTakeFirst();
      if (!row) throw notFound();
      await this.audit.write(tx, ctx, { action: 'workflow_template.deleted', targetType: 'workflow_template', targetId: id, data: { name: row.name } });
    });
  }

  /** A new workflow (draft v1) from the template. 409 duplicate_key when the key is taken. */
  async use(ctx: TenantContext, id: string, over: WorkflowTemplateUse): Promise<ImportResult> {
    const row = await this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      return tx.selectFrom('workflow_templates').select(['name', 'document']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
    });
    if (!row) throw notFound();
    const parsed = WorkflowExportDocSchema.safeParse(row.document);
    if (!parsed.success) throw new PlatformError('conflict', 'This template can no longer be read; save it again from a workflow');
    const result = await this.workflows.importDoc(ctx, parsed.data, over);
    await this.db.withTenant(ctx, (tx) => this.audit.write(tx, ctx, { action: 'workflow_template.used', targetType: 'workflow_template', targetId: id, data: { name: row.name, workflowId: result.workflow.id, key: result.workflow.key } }));
    return result;
  }

  async #write<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (isObject(err) && err.code === UNIQUE_VIOLATION) throw new PlatformError('duplicate_key', 'A template with this name already exists in this workspace');
      if (isObject(err) && err.code === CHECK_VIOLATION) throw new PlatformError('validation_failed', 'The workflow is too large to keep as a template (at most 1 MB)');
      throw err;
    }
  }
}

function toDTO(r: Pick<Selectable<WorkflowTemplates>, 'id' | 'name' | 'description' | 'source_workflow_key' | 'created_by' | 'created_at'> & { states: number; transitions: number }): WorkflowTemplate {
  return { id: r.id, name: r.name, description: r.description, sourceWorkflowKey: r.source_workflow_key, states: r.states, transitions: r.transitions, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString() };
}
