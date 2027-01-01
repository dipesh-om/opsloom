import { AuditService } from '../workspace/audit.service';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  CreateWorkflowRequest,
  EmitterDTO,
  EmitterInput,
  MappingTarget,
  StateDTO,
  RenameKeyRequest,
  RenameKeyResult,
  StateInput,
  StateTimer,
  StateTimerInput,
  TransitionDTO,
  TransitionInput,
  TypeSchema,
  UpdateWorkflowRequest,
  WorkflowDTO,
  WorkflowSummaryDTO,
  WorkflowVersionDTO,
} from '@wb/types';
import { STATE_KIND_COLORS } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { lockWorkflowAdvisory } from '../../common/workflow-advisory-lock';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { requirePermission } from '../functions/functions.service';
import { TableCatalog } from '../tables/table-catalog';
import { AccessService } from '../access/access.service';
import { redactGraph, redactWorkflow } from './graph-redact';
import { diffDocs, type WorkflowDiff } from './workflow-diff';
import { docToRows, formIdsOf, importReport, importReportKeys, refIdsOf, rowsToDoc, type WorkflowExportDoc } from './workflow-export';
import { renameRunVariable as renameRunVariableKey, renameState as renameStateKey, renameTransition as renameTransitionKey } from './rename-key';
import { checkEmitterPayload, type CheckEnv, checkTransitionMappings, checkWriteBack, invalidDefinition } from './graph-check';
import { assertBulkCapableForm } from './bulk-capable';
import {
  emitterValues,
  type GraphSnapshot,
  GraphRepo,
  timerValues,
  toEmitterDTO,
  toStateDTO,
  toTimerDTO,
  toTransitionDTO,
  toVersionDTO,
  transitionValues,
} from './graph.repo';

/** `importDoc` result: the new workflow and what the author still has to do (masked values to fill in, functions/tables not found here, ids copied from the source workspace). */
export interface ImportResult {
  workflow: WorkflowDTO;
  maskedPaths: string[];
  unresolved: string[];
  foreignIds: string[];
}

const locked = (): PlatformError => new PlatformError('workflow_locked', 'Only a draft version can be edited');

/** The default first graph of a workflow: `start` (initial) → `done` (final) by `finish`. */
export const START: StateInput = { key: 'start', name: 'Start', kind: 'initial', color: STATE_KIND_COLORS.initial, position: { x: 0, y: 0 } };
export const DONE: StateInput = { key: 'done', name: 'Done', kind: 'final', color: STATE_KIND_COLORS.final, position: { x: 280, y: 0 } };

type Tx = Transaction<DB>;

/**
 * Definitions (02 §3, Track D Task 3): workflows, drafts and graph editing. Permission "design" is the workspace
 * `design_workflows` or `workflow_access.can_design` for one of the actor's roles (`requireDesign`). Graph writes run in
 * `withTenant`; the trigger of 0003 (`lock_published_graph`) is the lock, and the explicit check here only answers the
 * same `workflow_locked` before touching a row.
 */
@Injectable()
export class WorkflowsService {
  constructor(
    private readonly db: DbService,
    private readonly graph: GraphRepo,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------------------------------------- workflows

  /** Designers see every workflow; a viewer only the ones the §6.2 gate lets them open, without the draft pointer. */
  async list(ctx: TenantContext): Promise<WorkflowSummaryDTO[]> {
    const all = await this.db.withTenant(ctx, (tx) => this.graph.summaries(tx, ctx.workspaceId));
    const out: WorkflowSummaryDTO[] = [];
    for (const w of all) {
      const a = await this.audience(ctx, w.id);
      if (a === 'designer') out.push(w);
      else if (a === 'viewer') out.push({ ...w, draftVersionId: null });
    }
    return out;
  }

  /**
   * Design rights get everything; a viewer (`canViewRuns`, `canStart`, or a role in some `allowedRoles` of a non-draft
   * version) gets the drafts hidden and the start checks/effects removed (`graph-redact.ts`); anyone else 404.
   */
  async get(ctx: TenantContext, workflowId: string): Promise<WorkflowDTO> {
    const wf = await this.db.withTenant(ctx, (tx) => this.graph.workflow(tx, ctx.workspaceId, workflowId));
    const audience = await this.audience(ctx, workflowId);
    if (audience === 'none') throw notFound();
    return audience === 'designer' ? wf : redactWorkflow(wf);
  }

  /** `design_workflows`. Draft v1 with `start` (initial, "Start") → `done` (final, "Done") and transition `finish`; a taken key → 409 `duplicate_key`. */
  create(ctx: TenantContext, req: CreateWorkflowRequest): Promise<WorkflowDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      return this.graph.workflow(tx, ctx.workspaceId, await this.createInTx(tx, ctx, req));
    });
  }

  /**
   * The rows of `create` in the caller's transaction (no permission check; as `wb_app`): the workflow, its draft v1 and
   * the `start` → `done` graph. Track D's binding creation calls it inside a `withDdl` transaction. Returns the workflow id.
   */
  async createInTx(tx: Tx, ctx: TenantContext, req: CreateWorkflowRequest): Promise<string> {
    const ws = ctx.workspaceId;
    const wf = await tx
      .insertInto('workflows')
      .values({ workspace_id: ws, key: req.key, name: req.name, description: req.description ?? null, created_by: ctx.actor.userId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const draft = await this.graph.insertDraft(tx, ws, wf.id, 1, null, new Set());
    const start = await this.graph.insertState(tx, ws, draft.id, START);
    const done = await this.graph.insertState(tx, ws, draft.id, DONE);
    await tx
      .insertInto('transitions')
      .values({ workspace_id: ws, version_id: draft.id, key: 'finish', name: 'Finish', from_state_id: start.id, to_state_id: done.id })
      .execute();
    return wf.id;
  }

  /**
   * `GET workflow-versions/:id/export`: design permission. The version's graph as a keyed JSON document
   * (`workflow-export.ts`); published and archived versions export too. Secret-looking config values are masked.
   */
  exportVersion(ctx: TenantContext, versionId: string): Promise<WorkflowExportDoc> {
    return this.db.withTenant(ctx, async (tx) => {
      const { doc, workflowId, key, version } = await this.#docOf(tx, ctx, versionId);
      await this.audit.write(tx, ctx, { action: 'workflow.exported', targetType: 'workflow_version', targetId: versionId, data: { workflowId, key, version } });
      return doc;
    });
  }

  /** The masked export document of a version for a template: design permission checked, no audit row (the caller writes its own). */
  async docForTemplate(tx: Tx, ctx: TenantContext, versionId: string): Promise<{ doc: WorkflowExportDoc; key: string }> {
    const { doc, key } = await this.#docOf(tx, ctx, versionId);
    return { doc, key };
  }

  /** The masked export document of a version, design permission checked (shared by export and diff). */
  async #docOf(tx: Tx, ctx: TenantContext, versionId: string): Promise<{ doc: WorkflowExportDoc; workflowId: string; key: string; version: number }> {
    const ws = ctx.workspaceId;
    const rows = await this.graph.rows(tx, ws, versionId);
    await this.requireDesign(tx, ctx, rows.version.workflow_id);
    const wf = await tx.selectFrom('workflows').select(['key', 'name', 'description', 'correlation_path']).where('workspace_id', '=', ws).where('id', '=', rows.version.workflow_id).executeTakeFirstOrThrow();
    const ids = formIdsOf(rows);
    const forms = ids.length === 0 ? [] : await tx.selectFrom('forms').select(['id', 'key']).where('workspace_id', '=', ws).where('id', 'in', ids).execute();
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const refs0 = refIdsOf(rows); // non-uuid values can sit in a draft: a function binding's table is a key and exports as it is; any other value exports as ''
    const refs = { functions: refs0.functions.filter((x) => UUID_RE.test(x)), tables: refs0.tables.filter((x) => UUID_RE.test(x)) };
    const fns = refs.functions.length === 0 ? [] : await tx.selectFrom('functions').select(['id', 'key']).where('workspace_id', '=', ws).where('id', 'in', refs.functions).execute();
    const tbls = refs.tables.length === 0 ? [] : await tx.selectFrom('data_tables').select(['id', 'key']).where('workspace_id', '=', ws).where('id', 'in', refs.tables).execute();
    const doc = rowsToDoc({
      workflow: wf,
      rows,
      formKeys: new Map(forms.map((f) => [f.id, f.key])),
      functionKeys: new Map(fns.map((f) => [f.id, f.key])),
      tableKeys: new Map(tbls.map((t) => [t.id, t.key])),
    });
    return { doc, workflowId: rows.version.workflow_id, key: wf.key, version: rows.version.version };
  }

  /**
   * `GET workflow-versions/:id/diff?against=:other`: design permission on both. What changed going from `against` to `:id`,
   * over the two masked export documents (`workflow-diff.ts`), so a secret never shows (and a changed secret does not
   * show either: `empty` means no visible difference). Both must belong to one workflow, else 404.
   */
  diffVersions(ctx: TenantContext, versionId: string, against: string): Promise<{ from: { id: string; version: number; status: string }; to: { id: string; version: number; status: string }; diff: WorkflowDiff }> {
    return this.db.withTenant(ctx, async (tx) => {
      // same workflow first (a cheap lookup), so a version of a workflow the caller cannot design answers 404, not 403
      const meta = await tx.selectFrom('workflow_versions').select(['id', 'workflow_id', 'status']).where('workspace_id', '=', ctx.workspaceId).where('id', 'in', [versionId, against]).execute();
      const m = new Map(meta.map((r) => [r.id, r]));
      const mt = m.get(versionId);
      const mf = m.get(against);
      if (!mt || !mf || mt.workflow_id !== mf.workflow_id) throw notFound();
      const to = await this.#docOf(tx, ctx, versionId);
      const from = await this.#docOf(tx, ctx, against);
      return {
        from: { id: against, version: from.version, status: mf.status },
        to: { id: versionId, version: to.version, status: mt.status },
        diff: diffDocs(from.doc, to.doc),
      };
    });
  }

  /**
   * `POST workflow-versions/:id/rollback`: design permission. A new draft at `max + 1` copying the published or archived
   * version `:id` (as `createDraft` copies the published one: unknown role keys dropped, function versions unpinned). 409
   * `conflict` while a draft exists (publish or discard it first) or when `:id` is itself a draft.
   */
  rollbackTo(ctx: TenantContext, versionId: string): Promise<WorkflowVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const src = await this.graph.rows(tx, ws, versionId);
      const workflowId = src.version.workflow_id;
      await this.#workflowRow(tx, ctx, workflowId, true);
      await this.requireDesign(tx, ctx, workflowId);
      if (src.version.status === 'draft') throw new PlatformError('conflict', 'A draft is not a version to roll back to');
      const versions = await tx.selectFrom('workflow_versions').select(['version', 'status']).where('workspace_id', '=', ws).where('workflow_id', '=', workflowId).execute();
      if (versions.some((v) => v.status === 'draft')) throw new PlatformError('conflict', 'This workflow already has a draft. Publish or discard it before rolling back.');
      const roles = await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).execute();
      const next = versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
      const draft = await this.graph.insertDraft(tx, ws, workflowId, next, src, new Set(roles.map((r) => r.key)));
      await this.audit.write(tx, ctx, { action: 'workflow.rolled_back', targetType: 'workflow_version', targetId: draft.id, data: { workflowId, fromVersion: src.version.version, version: next } });
      return toVersionDTO(draft);
    });
  }

  /**
   * `POST workspaces/:ws/workflows/import`: `design_workflows`. A new workflow whose draft v1 is the document's graph.
   * `key` / `name` override the document's. Forms are matched by key (a missing one becomes null), role keys that do not
   * exist here are dropped and function versions unpinned (`GraphRepo.insertDraft`); a taken key → 409 `duplicate_key`.
   */
  importDoc(ctx: TenantContext, doc: WorkflowExportDoc, over: { key?: string; name?: string }): Promise<ImportResult> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      const ws = ctx.workspaceId;
      const { forms, lookups, roles } = await this.#docRefs(tx, ws, doc);
      const wf = await tx
        .insertInto('workflows')
        .values({ workspace_id: ws, key: over.key ?? doc.workflow.key, name: over.name ?? doc.workflow.name, description: doc.workflow.description, correlation_path: doc.workflow.correlationPath, created_by: ctx.actor.userId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.graph.insertDraft(tx, ws, wf.id, 1, docToRows(doc, new Map(forms.map((f) => [f.key, f.id])), lookups), new Set(roles.map((r) => r.key)));
      const report = importReport(doc, lookups, { forms: new Set(forms.map((f) => f.key)), roles: new Set(roles.map((r) => r.key)) });
      await this.audit.write(tx, ctx, {
        action: 'workflow.imported',
        targetType: 'workflow',
        targetId: wf.id,
        data: { key: over.key ?? doc.workflow.key, states: doc.states.length, transitions: doc.transitions.length, emitters: doc.emitters.length, timers: doc.timers.length, maskedPaths: report.maskedPaths.length, unresolved: report.unresolved.length },
      });
      return { workflow: await this.graph.workflow(tx, ws, wf.id), ...report };
    });
  }

  /** The forms (by key), functions, tables and roles of the workspace a document refers to: what `docToRows` and `GraphRepo.insertDraft` resolve its keys against. */
  async #docRefs(tx: Tx, ws: string, doc: WorkflowExportDoc): Promise<{ forms: { id: string; key: string }[]; lookups: { functions: Map<string, string>; tables: Map<string, string> }; roles: { key: string }[] }> {
    const formKeys = [...new Set([doc.version.startFormKey, ...doc.transitions.map((t) => t.formKey)].filter((k): k is string => k !== null))];
    const forms = formKeys.length === 0 ? [] : await tx.selectFrom('forms').select(['id', 'key']).where('workspace_id', '=', ws).where('key', 'in', formKeys).execute();
    const rk = importReportKeys(doc);
    const fnKeys = [...new Set(rk.functions)];
    const tblKeys = [...new Set(rk.tables)];
    const fns = fnKeys.length === 0 ? [] : await tx.selectFrom('functions').select(['id', 'key']).where('workspace_id', '=', ws).where('key', 'in', fnKeys).execute();
    const tbls = tblKeys.length === 0 ? [] : await tx.selectFrom('data_tables').select(['id', 'key']).where('workspace_id', '=', ws).where('key', 'in', tblKeys).execute();
    const lookups = { functions: new Map(fns.map((f) => [f.key, f.id])), tables: new Map(tbls.map((t) => [t.key, t.id])) };
    const roles = await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).execute();
    return { forms, lookups, roles };
  }

  /**
   * The config apply's way to a workflow (no permission check; as `wb_app`; the caller checked `design_workflows`): a
   * new workflow (`target.create`) with the document's graph as draft v1, or, for an existing one (`target.workflowId`), a draft at `max + 1` with
   * the document's graph and the document's name, description and correlation path on the workflow. The workflow row is locked first. An existing
   * draft is somebody's unfinished work and is never replaced: 409 `conflict`, reason `draft_exists`. Keys resolve as `importDoc` resolves them
   * (a form, function or table the workspace lacks stays unresolved and the publish says so); the version is not published here. No post-commit work.
   */
  async draftFromDocInTx(tx: Tx, ctx: TenantContext, doc: WorkflowExportDoc, target: { create: true } | { workflowId: string }): Promise<{ workflowId: string; versionId: string }> {
    const ws = ctx.workspaceId;
    const { forms, lookups, roles } = await this.#docRefs(tx, ws, doc);
    const rows = docToRows(doc, new Map(forms.map((f) => [f.key, f.id])), lookups);
    const roleKeys = new Set(roles.map((r) => r.key));
    if ('create' in target) {
      const wf = await tx
        .insertInto('workflows')
        .values({ workspace_id: ws, key: doc.workflow.key, name: doc.workflow.name, description: doc.workflow.description, correlation_path: doc.workflow.correlationPath, created_by: ctx.actor.userId })
        .returning('id')
        .executeTakeFirstOrThrow();
      const draft = await this.graph.insertDraft(tx, ws, wf.id, 1, rows, roleKeys);
      await this.#auditDraftFromDoc(tx, ctx, wf.id, doc);
      return { workflowId: wf.id, versionId: draft.id };
    }
    await this.#workflowRow(tx, ctx, target.workflowId, true);
    const versions = await tx.selectFrom('workflow_versions').select(['version', 'status']).where('workspace_id', '=', ws).where('workflow_id', '=', target.workflowId).execute();
    if (versions.some((v) => v.status === 'draft')) throw new PlatformError('conflict', 'This workflow already has a draft', { reason: 'draft_exists' });
    await tx
      .updateTable('workflows')
      .set({ name: doc.workflow.name, description: doc.workflow.description, correlation_path: doc.workflow.correlationPath })
      .where('workspace_id', '=', ws)
      .where('id', '=', target.workflowId)
      .execute();
    const draft = await this.graph.insertDraft(tx, ws, target.workflowId, versions.reduce((m, v) => Math.max(m, v.version), 0) + 1, rows, roleKeys);
    await this.#auditDraftFromDoc(tx, ctx, target.workflowId, doc);
    return { workflowId: target.workflowId, versionId: draft.id };
  }

  /** Counts and the key only, as `importDoc` writes: never a template, a message or a value. */
  #auditDraftFromDoc(tx: Tx, ctx: TenantContext, workflowId: string, doc: WorkflowExportDoc): Promise<void> {
    return this.audit.write(tx, ctx, {
      action: 'workflow.imported',
      targetType: 'workflow',
      targetId: workflowId,
      data: { key: doc.workflow.key, states: doc.states.length, transitions: doc.transitions.length, emitters: doc.emitters.length, timers: doc.timers.length },
    });
  }

  /** Design permission on the workflow. */
  update(ctx: TenantContext, workflowId: string, req: UpdateWorkflowRequest): Promise<WorkflowDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#workflowRow(tx, ctx, workflowId);
      await this.requireDesign(tx, ctx, workflowId);
      const set = {
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.description !== undefined ? { description: req.description } : {}),
        ...(req.correlationPath !== undefined ? { correlation_path: req.correlationPath } : {}),
      };
      if (Object.keys(set).length > 0) await tx.updateTable('workflows').set(set).where('workspace_id', '=', ctx.workspaceId).where('id', '=', workflowId).execute();
      return this.graph.workflow(tx, ctx.workspaceId, workflowId);
    });
  }

  /**
   * Design permission. The existing draft, else a new one at `max + 1` copying the published graph (else the latest non-draft version) by keys: role keys that
   * no longer exist are dropped, `form_id` is copied but `form_version_id` is null, every `FunctionRef.versionId` is null.
   * The workflow row is locked first, so concurrent calls return the same draft.
   */
  createDraft(ctx: TenantContext, workflowId: string): Promise<WorkflowVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      await this.#workflowRow(tx, ctx, workflowId, true);
      await this.requireDesign(tx, ctx, workflowId);
      const versions = await tx.selectFrom('workflow_versions').selectAll().where('workspace_id', '=', ws).where('workflow_id', '=', workflowId).execute();
      const existing = versions.find((v) => v.status === 'draft');
      if (existing) return toVersionDTO(existing);

      const wf = await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirstOrThrow();
      const next = versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
      const roles = await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).execute();
      const roleKeys = new Set(roles.map((r) => r.key));
      // The published graph, else the latest non-draft one (after an unpublish to none the pointer is null but the design must survive), else blank.
      const sourceId = wf.published_version_id ?? (await this.graph.latestNonDraft(tx, ws, workflowId))?.id ?? null;
      const from = sourceId ? await this.graph.rows(tx, ws, sourceId) : null;
      const draft = await this.graph.insertDraft(tx, ws, workflowId, next, from, roleKeys);
      if (!from) {
        const start = await this.graph.insertState(tx, ws, draft.id, START);
        const done = await this.graph.insertState(tx, ws, draft.id, DONE);
        await tx
          .insertInto('transitions')
          .values({ workspace_id: ws, version_id: draft.id, key: 'finish', name: 'Finish', from_state_id: start.id, to_state_id: done.id })
          .execute();
      }
      return toVersionDTO(draft);
    });
  }

  /**
   * The graph of a version. Design rights (`workflowRights().canDesign`, never a break-glass session) get it whole; a viewer
   * gets the redacted graph of a published or archived version (`graph-redact.ts`); a draft for a non-designer and any
   * non-viewer get 404 (diagrams spec 6.2).
   */
  async loadGraph(ctx: TenantContext, versionId: string): Promise<GraphSnapshot> {
    const g = await this.db.withTenant(ctx, (tx) => this.graph.load(tx, versionId, ctx.workspaceId));
    const audience = await this.audience(ctx, g.workflow.id);
    if (audience === 'designer') return g;
    if (audience === 'none' || g.version.status === 'draft') throw notFound();
    return redactGraph(g);
  }

  /** `designer` = `workflowRights().canDesign`; `viewer` = can view runs, can start, or holds a role in some `allowedRoles` of a non-draft version. */
  async audience(ctx: TenantContext, workflowId: string): Promise<'designer' | 'viewer' | 'none'> {
    const r = await this.access.workflowRights(ctx, workflowId);
    if (r.canDesign) return 'designer';
    if (r.canViewRuns || r.canStart) return 'viewer';
    const roles = ctx.actor.roles;
    if (!roles?.length) return 'none';
    const hit = await this.db.withTenant(ctx, async (tx) =>
      (
        await sql<{ ok: boolean }>`
          select exists (
            select 1 from public.transitions t join public.workflow_versions v on v.id = t.version_id and v.workspace_id = t.workspace_id
            where t.workspace_id = ${ctx.workspaceId}::uuid and v.workflow_id = ${workflowId}::uuid and v.status <> 'draft'
              and t.allowed_roles && ${roles}::text[]
          ) as ok`.execute(tx)
      ).rows[0]?.ok,
    );
    return hit ? 'viewer' : 'none';
  }

  // ------------------------------------------------------------------------------------------- permissions

  /** `design_workflows` or `can_design` on the workflow for one of the actor's roles (owner/admin hold `design_workflows`). */
  async canDesign(tx: Tx, ctx: TenantContext, workflowId: string): Promise<boolean> {
    const r = await sql<{ ok: boolean }>`
      select (
        private.has_permission(${ctx.workspaceId}::uuid, 'design_workflows')
        or exists (
          select 1 from public.workflow_access
          where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid
            and role_key = any(${ctx.actor.roles}::text[]) and can_design
        )
      ) as ok`.execute(tx);
    return !!r.rows[0]?.ok;
  }

  /** `canDesign` or `missing_permission`. */
  async requireDesign(tx: Tx, ctx: TenantContext, workflowId: string): Promise<void> {
    if (!(await this.canDesign(tx, ctx, workflowId))) throw new PlatformError('missing_permission', 'You need the design_workflows permission or design access to this workflow', { permission: 'design_workflows' });
  }

  async #workflowRow(tx: Tx, ctx: TenantContext, workflowId: string, lock = false): Promise<void> {
    // a lifecycle write (a new draft) takes the workflow's advisory lock first, before its `workflows` row: LIM-UNPUBLISH §6.1, `lockWorkflowAdvisory`
    if (lock) await lockWorkflowAdvisory(tx, [workflowId]);
    let q = tx.selectFrom('workflows').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', workflowId);
    if (lock) q = q.forUpdate();
    if (!(await q.executeTakeFirst())) throw notFound();
  }

  /**
   * The draft version an edit targets: design permission on its workflow, the version row locked `for share` (a concurrent
   * publish waits), `workflow_locked` unless it is a draft.
   */
  async #editableVersion(tx: Tx, ctx: TenantContext, versionId: string, lock: 'share' | 'update' = 'share'): Promise<{ id: string; workflowId: string; version: number; runVariables: TypeSchema | null }> {
    const v = await this.graph.version(tx, ctx.workspaceId, versionId, lock);
    await this.requireDesign(tx, ctx, v.workflow_id);
    if (v.status !== 'draft') throw locked();
    return { id: v.id, workflowId: v.workflow_id, version: v.version, runVariables: toVersionDTO(v).runVariablesSchema };
  }

  /**
   * A failure policy's `notify` roles must exist when it is written (`unknown_role`), so a typo is refused where it is typed. Whether its
   * fallback transition exists is not asked here: a draft is built in any order, and `validateGraph` (so publish) checks it.
   */
  async #assertPolicyRoles(tx: Tx, ws: string, policy: { notify?: string[] } | null | undefined, field: string): Promise<void> {
    const keys = [...new Set(policy?.notify ?? [])];
    if (keys.length === 0) return;
    const known = new Set((await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).where('key', 'in', keys).execute()).map((r) => r.key));
    const missing = keys.find((k) => !known.has(k));
    if (missing !== undefined) throw new PlatformError('unknown_role', `There is no role "${missing}" in this workspace.`, { key: missing, field });
  }

  /** The bound table's columns and the run variables schema a mapping is checked against. */
  async #checkEnv(tx: Tx, ctx: TenantContext, version: { workflowId: string; runVariables: TypeSchema | null }): Promise<CheckEnv> {
    const binding = await this.graph.binding(tx, ctx.workspaceId, version.workflowId);
    const columns = binding ? (await this.catalog.load(tx, binding.tableId, { workspaceId: ctx.workspaceId })).table.columns : null;
    return { columns, runVariables: version.runVariables };
  }

  // ------------------------------------------------------------------------------------------------ states

  createState(ctx: TenantContext, versionId: string, input: StateInput): Promise<StateDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const v = await this.#editableVersion(tx, ctx, versionId);
      return this.graph.placedStateDTO(tx, ctx.workspaceId, await this.graph.insertState(tx, ctx.workspaceId, v.id, input), null);
    });
  }

  updateState(ctx: TenantContext, stateId: string, patch: Partial<StateInput>): Promise<StateDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('states').select('version_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', stateId).executeTakeFirst();
      if (!row) throw notFound();
      const v = await this.#editableVersion(tx, ctx, row.version_id);
      const updated = await this.graph.updateState(tx, ctx.workspaceId, stateId, patch);
      return this.graph.placedStateDTO(tx, ctx.workspaceId, updated, (await this.graph.signalUrls(tx, ctx.workspaceId, v.workflowId, v.id)).get(updated.id) ?? null);
    });
  }

  /** (SP3-00 R2) Rename a state key in a draft, rewriting the references to it; see `rename-key.ts`. */
  renameState(ctx: TenantContext, stateId: string, req: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('states').select(['version_id', 'key']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', stateId).executeTakeFirst();
      if (!row) throw notFound();
      const v = await this.#editableVersion(tx, ctx, row.version_id);
      return renameStateKey(tx, ctx.workspaceId, v, { id: stateId, key: row.key }, req.key, req.dryRun ?? false);
    });
  }

  /** (SP3-00 R2c) Rename a run variable of a draft version, rewriting the references to it; the version row is locked FOR UPDATE first. See `rename-key.ts`. */
  renameRunVariable(ctx: TenantContext, versionId: string, name: string, req: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const v = await this.#editableVersion(tx, ctx, versionId, 'update');
      const result = await renameRunVariableKey(tx, ctx.workspaceId, v.id, name, req.key, req.dryRun ?? false);
      // keys and counts only: never a value, a message or a template
      if (!result.dryRun) {
        await this.audit.write(tx, ctx, {
          action: 'workflow.run_variable_renamed',
          targetType: 'workflow_version',
          targetId: v.id,
          data: { workflowId: v.workflowId, version: v.version, from: name, to: result.key, rewritten: result.rewritten, kept: result.kept },
        });
      }
      return result;
    });
  }

  deleteState(ctx: TenantContext, stateId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('states').select('version_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', stateId).executeTakeFirst();
      if (!row) throw notFound();
      await this.#editableVersion(tx, ctx, row.version_id);
      await tx.deleteFrom('states').where('workspace_id', '=', ctx.workspaceId).where('id', '=', stateId).execute();
    });
  }

  // -------------------------------------------------------------------------------------------- transitions

  createTransition(ctx: TenantContext, versionId: string, input: TransitionInput): Promise<TransitionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const v = await this.#editableVersion(tx, ctx, versionId);
      const states = await this.graph.stateIds(tx, ws, v.id);
      const from = this.#stateId(states, input.fromStateKey, 'fromStateKey');
      const to = this.#stateId(states, input.toStateKey, 'toStateKey');
      checkTransitionMappings(await this.#checkEnv(tx, ctx, v), input.key, input.inputSchema ?? null, input.mappings ?? {});
      await this.#assertPolicyRoles(tx, ws, input.onPrecheckFailure, 'onPrecheckFailure');
      if (input.bulkCapable && input.formId) await assertBulkCapableForm(tx, ws, input.key, input.formId, null);
      const row = await tx
        .insertInto('transitions')
        .values({ workspace_id: ws, version_id: v.id, key: input.key, name: input.name, from_state_id: from, to_state_id: to, ...transitionValues(input, {}) })
        .returningAll()
        .executeTakeFirstOrThrow();
      const keys = new Map([...states].map(([k, id]) => [id, k]));
      return toTransitionDTO(row, (id) => (id ? (keys.get(id) ?? '') : ''));
    });
  }

  updateTransition(ctx: TenantContext, transitionId: string, patch: Partial<TransitionInput>): Promise<TransitionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const cur = await tx.selectFrom('transitions').selectAll().where('workspace_id', '=', ws).where('id', '=', transitionId).executeTakeFirst();
      if (!cur) throw notFound();
      const v = await this.#editableVersion(tx, ctx, cur.version_id);
      const states = await this.graph.stateIds(tx, ws, v.id);
      const ids = {
        from: patch.fromStateKey !== undefined ? this.#stateId(states, patch.fromStateKey, 'fromStateKey') : undefined,
        to: patch.toStateKey !== undefined ? this.#stateId(states, patch.toStateKey, 'toStateKey') : undefined,
      };
      if (patch.mappings !== undefined || patch.inputSchema !== undefined || patch.key !== undefined) {
        const curMappings = Array.isArray(cur.mappings) ? {} : (cur.mappings as Record<string, MappingTarget>);
        const mappings = patch.mappings ?? curMappings;
        const inputSchema = patch.inputSchema !== undefined ? patch.inputSchema : ((cur.input_schema as TypeSchema | null) ?? null);
        checkTransitionMappings(await this.#checkEnv(tx, ctx, v), patch.key ?? cur.key, inputSchema, mappings);
      }
      await this.#assertPolicyRoles(tx, ws, patch.onPrecheckFailure, 'onPrecheckFailure');
      if (patch.bulkCapable !== undefined || patch.formId !== undefined) {
        const formId = patch.formId !== undefined ? patch.formId : cur.form_id;
        if ((patch.bulkCapable ?? cur.bulk_capable) && formId) await assertBulkCapableForm(tx, ws, patch.key ?? cur.key, formId, null);
      }
      const set = transitionValues(patch, ids);
      const row =
        Object.keys(set).length === 0
          ? cur
          : await tx.updateTable('transitions').set(set).where('workspace_id', '=', ws).where('id', '=', transitionId).returningAll().executeTakeFirstOrThrow();
      const keys = new Map([...states].map(([k, id]) => [id, k]));
      return toTransitionDTO(row, (id) => (id ? (keys.get(id) ?? '') : ''));
    });
  }

  /** (SP3-00 R2) Rename a transition key in a draft, rewriting the references to it; see `rename-key.ts`. */
  renameTransition(ctx: TenantContext, transitionId: string, req: RenameKeyRequest): Promise<RenameKeyResult> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('transitions').select(['version_id', 'key']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', transitionId).executeTakeFirst();
      if (!row) throw notFound();
      const v = await this.#editableVersion(tx, ctx, row.version_id);
      return renameTransitionKey(tx, ctx.workspaceId, v, { id: transitionId, key: row.key }, req.key, req.dryRun ?? false);
    });
  }

  deleteTransition(ctx: TenantContext, transitionId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('transitions').select('version_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', transitionId).executeTakeFirst();
      if (!row) throw notFound();
      await this.#editableVersion(tx, ctx, row.version_id);
      await tx.deleteFrom('transitions').where('workspace_id', '=', ctx.workspaceId).where('id', '=', transitionId).execute();
    });
  }

  // ----------------------------------------------------------------------------------------------- emitters

  createEmitter(ctx: TenantContext, versionId: string, input: EmitterInput): Promise<EmitterDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const v = await this.#editableVersion(tx, ctx, versionId);
      const { states, transitions, ids } = await this.#placement(tx, ws, v.id, input);
      const id = randomUUID();
      await this.#checkEmitter(tx, ctx, v, `emitter:${id}`, input, input, transitions);
      await this.#assertPolicyRoles(tx, ws, input.onFailure, 'onFailure');
      const row = await tx
        .insertInto('emitters')
        .values({ id, workspace_id: ws, version_id: v.id, emit_on: input.emitOn, target: input.target, ...emitterValues(input, ids) })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toEmitterDTO(row, invert(states), invert(transitions));
    });
  }

  updateEmitter(ctx: TenantContext, emitterId: string, patch: Partial<EmitterInput>): Promise<EmitterDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const cur = await tx.selectFrom('emitters').selectAll().where('workspace_id', '=', ws).where('id', '=', emitterId).executeTakeFirst();
      if (!cur) throw notFound();
      const v = await this.#editableVersion(tx, ctx, cur.version_id);
      const { states, transitions, ids } = await this.#placement(tx, ws, v.id, patch);
      const merged: EmitterInput = {
        emitOn: cur.emit_on as EmitterInput['emitOn'],
        target: cur.target as EmitterInput['target'],
        config: cur.config as EmitterInput['config'],
        condition: (cur.condition as EmitterInput['condition']) ?? null,
        payloadMapping: (cur.payload_mapping as EmitterInput['payloadMapping'] | null) ?? {},
        retry: (cur.retry as EmitterInput['retry']) ?? null,
        onFailure: (cur.on_failure as EmitterInput['onFailure']) ?? null,
        writeBack: (cur.write_back as EmitterInput['writeBack']) ?? null,
        transform: (cur.transform as EmitterInput['transform']) ?? null,
        enabled: cur.enabled,
        ...patch,
      };
      const transitionKey = patch.transitionKey !== undefined ? patch.transitionKey : invert(transitions).get(cur.transition_id ?? '');
      await this.#checkEmitter(tx, ctx, v, `emitter:${emitterId}`, merged, { transitionKey }, transitions);
      await this.#assertPolicyRoles(tx, ws, patch.onFailure, 'onFailure');
      const set = emitterValues(patch, ids);
      const row =
        Object.keys(set).length === 0
          ? cur
          : await tx.updateTable('emitters').set(set).where('workspace_id', '=', ws).where('id', '=', emitterId).returningAll().executeTakeFirstOrThrow();
      return toEmitterDTO(row, invert(states), invert(transitions));
    });
  }

  deleteEmitter(ctx: TenantContext, emitterId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('emitters').select('version_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', emitterId).executeTakeFirst();
      if (!row) throw notFound();
      await this.#editableVersion(tx, ctx, row.version_id);
      await tx.deleteFrom('emitters').where('workspace_id', '=', ctx.workspaceId).where('id', '=', emitterId).execute();
    });
  }

  /** State and transition keys of the emitter's placement resolved to ids (`invalid_definition` for an unknown key). */
  async #placement(tx: Tx, ws: string, versionId: string, p: { stateKey?: string; transitionKey?: string }) {
    const [states, transitions] = await Promise.all([this.graph.stateIds(tx, ws, versionId), this.graph.transitionIds(tx, ws, versionId)]);
    const ids: { state?: string; transition?: string } = {};
    if (p.stateKey !== undefined) ids.state = this.#stateId(states, p.stateKey);
    if (p.transitionKey !== undefined) {
      const t = transitions.get(p.transitionKey);
      if (!t) throw invalidDefinition([{ level: 'error', code: 'unknown_transition', message: `Unknown transition '${p.transitionKey}'`, path: 'transitionKey' }]);
      ids.transition = t;
    }
    return { states, transitions, ids };
  }

  /** `payloadMapping` against the event type's `payload_schema` (target `event`) and `writeBack` against the bound table. */
  async #checkEmitter(
    tx: Tx,
    ctx: TenantContext,
    v: { workflowId: string; runVariables: TypeSchema | null },
    boundary: string,
    e: EmitterInput,
    at: { transitionKey?: string },
    transitionIds: Map<string, string>,
  ): Promise<void> {
    const env = await this.#checkEnv(tx, ctx, v);
    checkWriteBack(env, boundary, e.writeBack);
    if (e.target !== 'event') return;
    const eventType = typeof e.config.eventType === 'string' ? e.config.eventType : null;
    if (!eventType) return;
    const et = await tx.selectFrom('event_types').select('payload_schema').where('workspace_id', '=', ctx.workspaceId).where('key', '=', eventType).executeTakeFirst();
    if (!et) return; // an unknown event type is a validation problem, not a save error
    let transitionInput: TypeSchema | null = null;
    const tId = at.transitionKey ? transitionIds.get(at.transitionKey) : undefined;
    if (tId) {
      const t = await tx.selectFrom('transitions').select('input_schema').where('workspace_id', '=', ctx.workspaceId).where('id', '=', tId).executeTakeFirst();
      transitionInput = (t?.input_schema as TypeSchema | null) ?? null;
    }
    const schema = et.payload_schema as unknown as TypeSchema;
    checkEmitterPayload(env, boundary, e.payloadMapping, schema && Object.keys(schema).length > 0 ? schema : null, { transitionInput });
  }

  // ------------------------------------------------------------------------------------------------ timers

  createTimer(ctx: TenantContext, versionId: string, input: StateTimerInput): Promise<StateTimer> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      reserveTimerKey(input.key);
      const v = await this.#editableVersion(tx, ctx, versionId);
      const stateId = this.#stateId(await this.graph.stateIds(tx, ws, v.id), input.stateKey);
      const row = await tx
        .insertInto('state_timers')
        .values({
          workspace_id: ws,
          version_id: v.id,
          state_id: stateId,
          key: input.key,
          after_minutes: input.afterMinutes,
          action: input.action,
          ...timerValues(input, undefined),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toTimerDTO(row);
    });
  }

  updateTimer(ctx: TenantContext, timerId: string, patch: Partial<StateTimerInput>): Promise<StateTimer> {
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const cur = await tx.selectFrom('state_timers').selectAll().where('workspace_id', '=', ws).where('id', '=', timerId).executeTakeFirst();
      if (!cur) throw notFound();
      if (patch.key !== undefined) reserveTimerKey(patch.key);
      const v = await this.#editableVersion(tx, ctx, cur.version_id);
      const stateId = patch.stateKey !== undefined ? this.#stateId(await this.graph.stateIds(tx, ws, v.id), patch.stateKey) : undefined;
      const set = timerValues(patch, stateId);
      const row =
        Object.keys(set).length === 0
          ? cur
          : await tx.updateTable('state_timers').set(set).where('workspace_id', '=', ws).where('id', '=', timerId).returningAll().executeTakeFirstOrThrow();
      return toTimerDTO(row);
    });
  }

  deleteTimer(ctx: TenantContext, timerId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await tx.selectFrom('state_timers').select('version_id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', timerId).executeTakeFirst();
      if (!row) throw notFound();
      await this.#editableVersion(tx, ctx, row.version_id);
      await tx.deleteFrom('state_timers').where('workspace_id', '=', ctx.workspaceId).where('id', '=', timerId).execute();
    });
  }

  #stateId(states: Map<string, string>, key: string, path = 'stateKey'): string {
    const id = states.get(key);
    if (!id) throw invalidDefinition([{ level: 'error', code: 'unknown_state', message: `Unknown state '${key}'`, path }]);
    return id;
  }
}

/** The `escalate:` key prefix belongs to the timers publish materialises from `escalate_after_hours` (it replaces them on every publish). */
function reserveTimerKey(key: string): void {
  if (key.startsWith('escalate:')) throw invalidDefinition([{ level: 'error', code: 'reserved_key', message: "Timer keys starting with 'escalate:' are reserved for escalation timers", path: 'key' }]);
}

const invert = (m: Map<string, string>): Map<string, string> => new Map([...m].map(([k, v]) => [v, k]));
