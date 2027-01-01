import { isUuid, isRecord } from '@wb/types';
import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import type { AccessLevel, CreateFormRequest, FormCheckReport, FormDefinition, FormDTO, FormErrors, FormRoot, FormSummaryDTO, FormVersionDTO, RowDTO, RowOrigin, TableMeta } from '@wb/types';
import { checkDefinition, formDefinitionSchema, optionLabelEntries, type OptionLabelEntry, planFormWrites, overlayFields, resolveDefinition, todayIn, validateForm } from '@wb/forms/logic';
import type { RuleSource } from '@wb/logic';
import { sql } from 'kysely';
import { z } from 'zod';
import { COLUMN_LEVEL_RANK, isHidden, levelOf } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import type { TenantContext } from '../../common/request-context';
import { StorageService } from '../../common/storage/storage.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { DbService } from '../../db/db.service';
import { FunctionsService } from '../functions/functions.service';
import { RuleResolver } from '../rules/rule-resolver';
import { RuleUsages } from '../rules/usages';
import { toCell } from '../rows/row-mapper';
import { rowSatisfiesPredicate } from '../rows/row-queries';
import { RowWriter } from '../rows/row-writer';
import { rowStatuses } from '../rows/state-locks';
import { checklistWriteRefusals } from './photo-checklist-access';
import { buildServerChecks, NO_NEW_ROW, normalizeUnique, panelProblems } from './form-server-checks';
import { TableCatalog } from '../tables/table-catalog';
import { assertPermission } from '../tables/permission';
import { loadCheckContext } from './form-check-context';
import { formLockReadWarnings, hiddenStatesOfForm } from './form-lock-reads';
import { calledKey, computedColumnReads, dateOfValue, formAsOf, formCalledRuleProblems, formRuleRefs, formRuleRoots, formRules, markServerOnly, rulesVersionOf, type CalledVersions } from './form-rules';
import { publishedRuleVersions } from '../rules/rule-explain.service';
import { FormsRepo, toFormDTO, toFormSummary, toFormVersion } from './forms.repo';
import { tableRef } from '../tables/ddl/physical';

/**
 * `SaveFormVersionRequest` with the definition parsed by `@wb/forms` (strict, defaults filled, bound fields may omit
 * `type`): the frozen `@wb/types` schema is looser and would reject the builder's own output (03, Track O notes Q1).
 */
export const SaveFormRequestSchema = z.strictObject({ definition: formDefinitionSchema });
export type SaveFormRequest = z.output<typeof SaveFormRequestSchema>;

/** A new form's first draft (and what `EMPTY_FORM_DEFINITION` in the test factories mirrors). */
const SAVE_CHANGE_WORKFLOW = 'Saving on change is only for forms that edit a row; a start or transition form saves on submit';
const EMPTY_DEFINITION = Object.freeze({
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
  sections: [],
  actions: [],
});

/** A read-only field's value: its prefill when that resolves to a value, else its default. */

const isFormDefinitionLike = (d: unknown): d is { sections: { fields: { key: string; serverOnly?: boolean }[] }[] } =>
  typeof d === 'object' && d !== null && Array.isArray((d as { sections?: unknown }).sections) && (d as { sections: unknown[] }).sections.every((s) => typeof s === 'object' && s !== null && Array.isArray((s as { fields?: unknown }).fields));

/** FormsModule (02 §3): the form library, versions, drafts, publish and checks, and the submission validator (Task 9). */
@Injectable()
export class FormsService {
  constructor(
    private readonly db: DbService,
    private readonly repo: FormsRepo,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly rowAccess: RowAccessPort,
    private readonly functions: FunctionsService,
    private readonly writer: RowWriter,
    private readonly resolver: RuleResolver,
    private readonly usages: RuleUsages,
    private readonly storage: StorageService,
    private readonly integrations: IntegrationsService,
  ) {}

  /** Every form of the workspace (archived included), by key. */
  list(ctx: TenantContext): Promise<FormSummaryDTO[]> {
    return this.db.withTenant(ctx, async (tx) => (await this.repo.list(tx, ctx.workspaceId)).map(toFormSummary));
  }

  /** `manage_forms`; a taken key → 409 `duplicate_key`; a `tableId` outside the workspace → 404. Seeds an empty draft v1. */
  create(ctx: TenantContext, req: CreateFormRequest): Promise<FormDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      return this.createInTx(tx, ctx, req);
    });
  }

  /**
   * Transaction-composable `create`: inside the caller's transaction, NO permission check (the public `create` checks `manage_forms`;
   * a caller of this helper must have checked it, or be a config apply, whose gate has checked). Same errors as `create`. No post-commit work.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, req: CreateFormRequest): Promise<FormDTO> {
    assertTxWorkspace(tx, ctx);
    const tableId = req.tableId ?? null;
    if (tableId !== null && !(isUuid(tableId) && (await this.repo.tableExists(tx, ctx.workspaceId, tableId)))) throw notFound();
    const form = await this.repo.insert(tx, {
      ws: ctx.workspaceId,
      key: req.key,
      name: req.name,
      description: req.description ?? null,
      tableId,
      createdBy: ctx.actor.userId,
    });
    const draft = await this.repo.insertVersion(tx, {
      ws: ctx.workspaceId,
      formId: form.id,
      version: 1,
      definition: EMPTY_DEFINITION,
      createdBy: ctx.actor.userId,
    });
    return toFormDTO(form, draft.id);
  }

  get(ctx: TenantContext, formId: string): Promise<FormDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const form = await this.repo.find(tx, ctx.workspaceId, formId);
      if (!form) throw notFound();
      return toFormDTO(form, await this.repo.draftId(tx, ctx.workspaceId, formId));
    });
  }

  /**
   * `manage_forms`. The existing draft, or a new one at `version = max + 1` cloned from the latest version's
   * definition. The form row is locked first, so concurrent calls return the same draft.
   */
  draft(ctx: TenantContext, formId: string): Promise<FormVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      if (!(await this.repo.find(tx, ctx.workspaceId, formId, true))) throw notFound();
      const versions = await this.repo.versionsOf(tx, ctx.workspaceId, formId);
      const existing = versions.find((v) => v.status === 'draft');
      if (existing) return toFormVersion(existing, await formRules(tx, ctx.workspaceId, existing.definition));
      const latest = versions[0];
      const row = await this.repo.insertVersion(tx, {
        ws: ctx.workspaceId,
        formId,
        version: (latest?.version ?? 0) + 1,
        definition: latest?.definition ?? EMPTY_DEFINITION,
        createdBy: ctx.actor.userId,
      });
      return toFormVersion(row, await formRules(tx, ctx.workspaceId, row.definition));
    });
  }

  /** `manage_forms`; archiving is idempotent and keeps published versions readable by the runs pinned to them. */
  archive(ctx: TenantContext, formId: string): Promise<FormDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      return this.archiveInTx(tx, ctx, formId);
    });
  }

  /**
   * Transaction-composable `archive`: NO permission check (the public `archive` checks `manage_forms`). Locks the form row first, then
   * archives. No post-commit work.
   */
  async archiveInTx(tx: Transaction<DB>, ctx: TenantContext, formId: string, opts: { refuseInUse?: boolean } = {}): Promise<FormDTO> {
    assertTxWorkspace(tx, ctx);
    const found = await this.repo.find(tx, ctx.workspaceId, formId, true);
    if (!found) throw notFound();
    // config apply: a form a live workflow version still uses cannot go (the route keeps its own behaviour)
    if (opts.refuseInUse && found.archived_at === null && (await this.usedByWorkflow(tx, ctx.workspaceId, formId))) {
      throw new PlatformError('conflict', 'This form is still used by a workflow; remove it from the workflow first', { reason: 'in_use' });
    }
    const form = await this.repo.archive(tx, ctx.workspaceId, formId);
    return toFormDTO(form, await this.repo.draftId(tx, ctx.workspaceId, formId));
  }

  getVersion(ctx: TenantContext, versionId: string): Promise<FormVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await this.repo.findVersion(tx, ctx.workspaceId, versionId);
      if (!row) throw notFound();
      return toFormVersion(row, await formRules(tx, ctx.workspaceId, row.definition));
    });
  }

  /** `manage_forms`; only a draft can be saved (409 `not_draft`; the `form_version_frozen` trigger backs this up). */
  save(ctx: TenantContext, versionId: string, req: SaveFormRequest): Promise<FormVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      return this.saveInTx(tx, ctx, versionId, req);
    });
  }

  /**
   * Transaction-composable `save`: NO permission check (the public `save` checks `manage_forms`). Locks the form row, then the version row (the order `publishInTx`
   * takes), before reading the status and the definition. Same errors as `save`. No post-commit work.
   */
  async saveInTx(tx: Transaction<DB>, ctx: TenantContext, versionId: string, req: SaveFormRequest): Promise<FormVersionDTO> {
    assertTxWorkspace(tx, ctx);
    // Lock order form → version, as publishInTx and draft() take it: the unlocked peek reads only the immutable `form_id`.
    const peek = await this.repo.findVersion(tx, ctx.workspaceId, versionId);
    if (!peek) throw notFound();
    if (!(await this.repo.find(tx, ctx.workspaceId, peek.form_id, true))) throw notFound();
    const current = await this.repo.findVersion(tx, ctx.workspaceId, versionId, true);
    if (!current) throw notFound();
    if (current.status !== 'draft') throw new PlatformError('not_draft', 'Only a draft version can be edited');
    // Track R Task 58: save on change is for forms that edit a stored row, so a start or transition form of a workflow cannot have it.
    if (req.definition.settings.save === 'change' && (await this.usedByWorkflow(tx, ctx.workspaceId, current.form_id))) {
      throw new PlatformError('invalid_definition', SAVE_CHANGE_WORKFLOW, { problems: [{ path: 'settings.save', message: SAVE_CHANGE_WORKFLOW }] });
    }
    // ... and a computed field whose rule reads a column some role cannot see is marked server-only (what the client sent for the flag never counts).
    const form = await this.repo.find(tx, ctx.workspaceId, current.form_id);
    const definition = markServerOnly(req.definition, await this.hiddenColumns(tx, ctx.workspaceId, form?.table_id ?? null, req.definition));
    const saved = await this.repo.updateDefinition(tx, ctx.workspaceId, versionId, definition);
    return toFormVersion(saved, await formRules(tx, ctx.workspaceId, saved.definition));
  }

  /** The form's published version id, or null (D pins it at workflow publish and warns on newer versions). */
  currentPublishedVersionId(ctx: TenantContext, formId: string): Promise<string | null> {
    return this.db.withTenant(ctx, async (tx) => {
      const form = await this.repo.find(tx, ctx.workspaceId, formId);
      if (!form) throw notFound();
      return form.archived_at === null ? form.published_version_id : null;
    });
  }

  /** `manage_forms`; the publish problems of a version's stored definition (any status), nothing is changed. */
  check(ctx: TenantContext, versionId: string): Promise<FormCheckReport> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      const version = await this.repo.findVersion(tx, ctx.workspaceId, versionId);
      if (!version) throw notFound();
      const problems = await this.problemsOf(tx, ctx.workspaceId, version.form_id, version.definition);
      return { ok: problems.length === 0, problems, warnings: await this.lockWarnings(tx, ctx.workspaceId, version.form_id, version.definition) };
    });
  }

  /**
   * `manage_forms`. One transaction: lock the version and its form, re-run the checks on the stored draft (409 `conflict` for an archived form; 422
   * `invalid_definition`, details `{problems}`), archive the previous published version, publish the draft
   * (`published_at`, `published_by`) and move `forms.published_version_id`. Not a draft → 409 `not_draft`.
   * No audit row: the spec asks none for form writes (§2.13; not in the §5 audit coverage list).
   */
  publish(ctx: TenantContext, versionId: string): Promise<FormVersionDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_forms');
      return this.publishInTx(tx, ctx, versionId);
    });
  }

  /**
   * Transaction-composable `publish`: NO permission check (the public `publish` checks `manage_forms`). The unlocked peek only reads the
   * immutable `form_id`; the form row is locked before anything mutable (archived flag, published version, status, definition) is read.
   * Same errors as `publish`. No post-commit work.
   */
  async publishInTx(tx: Transaction<DB>, ctx: TenantContext, versionId: string): Promise<FormVersionDTO> {
    assertTxWorkspace(tx, ctx);
    // Lock order form → version (as draft() does); a racing publish waits on the form lock, then sees the new status.
    const peek = await this.repo.findVersion(tx, ctx.workspaceId, versionId);
    if (!peek) throw notFound();
    const form = await this.repo.find(tx, ctx.workspaceId, peek.form_id, true);
    if (!form) throw notFound();
    if (form.archived_at !== null) throw new PlatformError('conflict', 'An archived form cannot be published');
    const version = await this.repo.findVersion(tx, ctx.workspaceId, versionId, true);
    if (!version) throw notFound();
    if (version.status !== 'draft') throw new PlatformError('not_draft', 'Only a draft version can be published');
    const problems = await this.problemsOf(tx, ctx.workspaceId, version.form_id, version.definition, form.table_id);
    if (problems.length > 0) throw new PlatformError('invalid_definition', 'The form has problems that block publishing', { problems });
    if (form.published_version_id) await this.repo.setVersionStatus(tx, ctx.workspaceId, form.published_version_id, 'archived');
    const published = await this.repo.publishVersion(tx, ctx.workspaceId, versionId, ctx.actor.userId);
    await this.repo.setPublished(tx, ctx.workspaceId, form.id, versionId);
    // the rules the version calls (Track R Task 57): a new version of one is re-checked against this form. An archived version
    // keeps its usages: a run pinned to it still validates with the same calls.
    await this.usages.replaceFor(tx, ctx.workspaceId, { kind: 'form_version', id: versionId }, formRuleRefs(published.definition));
    return toFormVersion(published, await formRules(tx, ctx.workspaceId, published.definition));
  }

  /**
   * `modules/tables` only (the column rename): replaces the published definition of a form with `definition` as a new published version,
   * in the caller's transaction, with the checks and bookkeeping of `publishInTx`: the form row is locked first, the definition must pass the
   * publish checks (422 `invalid_definition`), the previous published version is archived, `published_version_id` moves, the rule usages are
   * replaced. It does not go through a draft because the form may already have one (one draft per form): that draft is somebody's unfinished
   * work and stays as it is. NO permission check. Returns the new version id.
   */
  async publishReplacementInTx(tx: Transaction<DB>, ctx: TenantContext, formId: string, replacement: unknown): Promise<string> {
    assertTxWorkspace(tx, ctx);
    const form = await this.repo.find(tx, ctx.workspaceId, formId, true);
    if (!form) throw notFound();
    if (form.archived_at !== null) throw new PlatformError('conflict', 'An archived form cannot be published');
    // as on every save: what the caller sent for `serverOnly` never counts, a computed field over a column hidden from a role that can open the form is marked
    const definition = isFormDefinitionLike(replacement) ? markServerOnly(replacement, await this.hiddenColumns(tx, ctx.workspaceId, form.table_id ?? null, replacement)) : replacement;
    const problems = await this.problemsOf(tx, ctx.workspaceId, formId, definition as FormDefinition, form.table_id);
    if (problems.length > 0) throw new PlatformError('invalid_definition', 'The form has problems that block publishing', { problems });
    const versions = await this.repo.versionsOf(tx, ctx.workspaceId, formId);
    const top = versions.reduce((m, v) => Math.max(m, v.version), 0);
    // The draft stays the highest version: `draft()` clones the top version, and publishing the draft later must not leave an archived
    // replacement above it. So the replacement takes the draft's number and the draft moves up one.
    const draft = versions.find((v) => v.status === 'draft');
    if (draft) await this.repo.setVersionNumber(tx, ctx.workspaceId, draft.id, top + 1);
    const next = draft ? draft.version : top + 1;
    if (form.published_version_id) await this.repo.setVersionStatus(tx, ctx.workspaceId, form.published_version_id, 'archived');
    const row = await this.repo.insertPublished(tx, { ws: ctx.workspaceId, formId, version: next, definition, by: ctx.actor.userId });
    await this.repo.setPublished(tx, ctx.workspaceId, formId, row.id);
    await this.usages.replaceFor(tx, ctx.workspaceId, { kind: 'form_version', id: row.id }, formRuleRefs(row.definition));
    return row.id;
  }

  /**
   * `modules/tables` only (the column rename's dry run): the publish problems `publishReplacementInTx` would raise for `definition`, read
   * only. The caller passes the definition as it is now: the rename changes the key and the form together, so the problems are the same.
   */
  async replacementProblems(tx: Transaction<DB>, ctx: TenantContext, formId: string, definition: unknown): Promise<FormCheckReport['problems']> {
    assertTxWorkspace(tx, ctx);
    const form = await this.repo.find(tx, ctx.workspaceId, formId);
    if (!form) throw notFound();
    return this.problemsOf(tx, ctx.workspaceId, formId, definition as FormDefinition, form.table_id);
  }

  /**
   * The authoritative validation of a submission against a published (or archived, for runs pinned to it) version:
   * `validateForm` with the server checks of `form-server-checks.ts`. Access is applied first: the definition is resolved
   * against the table's columns and the submitter's column levels (`hidden` fields are dropped, `read` ones take the row
   * value), composed with the state column locks of an existing row. `root.actor` is always rebuilt from `ctx`; `root.row`
   * is cut down to the columns the submitter can read (for a form with a table); a non-empty `root.row` must carry the uuid `id`
   * of a stored row of that table (else `not_found`), which is read once for state locks and current column values. For a stored row
   * the stored values (as cells) are what conditions see: caller-sent column values never override them. A draft, an unknown or a foreign version
   * is `not_found`. Lookups run in short transactions of their own, never across a Function run.
   */
  async validateSubmission(
    ctx: TenantContext,
    formVersionId: string,
    input: Record<string, unknown>,
    root: FormRoot,
  ): Promise<{ values: Record<string, unknown>; errors: FormErrors; labels: Record<string, OptionLabelEntry[]> }> {
    const r = await this.validateResolved(ctx, formVersionId, input, root);
    return { values: r.values, errors: r.errors, labels: optionLabelEntries(r.values, r.optionLabels) };
  }

  /** `validateSubmission` plus the access-resolved definition it validated against (what `planFormWrites` needs). */
  private async validateResolved(
    ctx: TenantContext,
    formVersionId: string,
    input: Record<string, unknown>,
    root: FormRoot,
    newRowId?: string,
  ): Promise<{ values: Record<string, unknown>; errors: FormErrors; optionLabels: Record<string, string | string[]> | undefined; definition: FormDefinition; readOnly: Set<string> }> {
    const ws = ctx.workspaceId;
    const loaded = await this.db.withTenant(ctx, async (tx) => {
      if (!isUuid(formVersionId)) throw notFound();
      const version = await this.repo.findVersion(tx, ws, formVersionId);
      if (!version || version.status === 'draft') throw notFound();
      const form = await this.repo.find(tx, ws, version.form_id);
      if (!form) throw notFound();
      const parsed = formDefinitionSchema.safeParse(version.definition);
      if (!parsed.success) throw new PlatformError('invalid_definition', 'The form definition is not valid');
      const meta = form.table_id === null ? null : await this.catalog.load(tx, form.table_id, { workspaceId: ws });
      const tz = (await sql<{ tz: string | null }>`select settings ->> 'timezone' as tz from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.tz;
      return { version, formId: form.id, parsed: parsed.data, meta, timeZone: tz ?? 'UTC' };
    });
    const { meta } = loaded;
    const access = meta ? await this.rowAccess.effectiveAccess(ctx, meta.table.id) : null;
    const rawRow = isRecord(root?.row) ? root.row : undefined;
    // A given (non-empty) row must be a stored row of this form's table: no id, a non-uuid or an id that is not in this table
    // is `not_found`. The stored row is read once and decides the state locks and the current column values.
    let storedRec: Record<string, unknown> | null = null;
    let rowId: string | null = null;
    if (meta && rawRow && Object.keys(rawRow).length > 0) {
      rowId = isUuid(rawRow.id) ? rawRow.id : null;
      if (rowId === null) throw notFound();
      const ref = tableRef(meta);
      storedRec = await this.db.withTenant(ctx, async (tx) => (await sql<Record<string, unknown>>`select r.* from ${ref.rel} r where ${ref.guard} and r.id = ${rowId}::uuid`.execute(tx)).rows[0] ?? null);
      if (storedRec === null) throw notFound();
    }

    // The stored row as cells (numbers as numbers, dates as ISO strings, links as LinkRef): what conditions and the
    // server checks compare against.
    const storedCells: Record<string, unknown> | null = meta && storedRec ? Object.fromEntries([...meta.columnsByKey.values()].filter((c) => c.deletedAt === null).map((c) => [c.key, toCell(c, storedRec![c.physicalName])])) : null;
    // Column levels for the actor: a column the access map does not list is hidden (fail closed); a state column lock of
    // the row's current status can only tighten a level.
    const levels: Record<string, AccessLevel> = {};
    if (meta && access) {
      for (const key of meta.columnsByKey.keys()) levels[key] = levelOf(access.columns, key);
      if (storedRec) {
        const locked = await this.rowAccess.lockedColumns(ctx, meta, rowStatuses(meta, storedRec));
        for (const [key, level] of Object.entries(locked)) {
          if (Object.hasOwn(levels, key) && COLUMN_LEVEL_RANK[level] < COLUMN_LEVEL_RANK[levels[key]!]) levels[key] = level;
        }
      }
    }
    const definition = meta ? resolveDefinition(loaded.parsed, [...meta.columnsByKey.values()], levels) : (loaded.parsed as never);

    const roles = ctx.actor.roles;
    const safeRoot: FormRoot = {
      // For an existing row the STORED values (CellValue shapes, as `toRowDTO` gives them; readable columns only) win over
      // anything the caller sent: only `id` comes from the caller. The caller's readable values count only for columns the
      // stored row does not carry, and for forms without a stored row as before.
      row: rawRow && meta
        ? {
            ...Object.fromEntries(Object.entries(rawRow).filter(([k]) => k === 'id' || (meta.columnsByKey.has(k) && levels[k] !== 'hidden'))),
            ...(storedCells ? Object.fromEntries(Object.entries(storedCells).filter(([k]) => levels[k] !== 'hidden')) : {}),
            ...(rowId ? { id: rowId } : {}),
          }
        : (rawRow ?? {}),
      run: root?.run ?? null,
      workflow: root?.workflow ?? null,
      actor: { id: ctx.actor.userId, role: ctx.actor.kind === 'user' ? (roles[0] ?? 'member') : ctx.actor.kind, roles: [...roles], attributes: { ...ctx.actor.attributes } },
    };
    const checks = buildServerChecks(null, ctx, { id: loaded.version.id, formId: loaded.formId, definition }, meta, {
      deps: { db: this.db, catalog: this.catalog, rowAccess: this.rowAccess, functions: this.functions, storage: this.storage, integrations: this.integrations },
      root: safeRoot,
      access,
      stored: meta && rowId && storedCells ? { rowId, values: storedCells } : null,
      ...(newRowId !== undefined ? { newRowId } : {}),
    });
    const submitted = isRecord(input) ? input : {};
    await checks.prefetch(submitted);
    const readOnly = new Set<string>();
    const now = new Date();
    // Rule calls (Track R Task 57): the rules the form calls, read as of today or the `as_of_field` date, resolved once in a short
    // transaction of their own (like the other lookups). A form that calls none reads nothing extra.
    const roots = formRuleRoots(definition);
    const asOfKey = definition.settings.as_of_field ?? null;
    const asOfField = asOfKey === null ? undefined : definition.sections.flatMap((sec) => sec.fields).find((f) => f.key === asOfKey);
    // The rules are resolved once per date, in a short transaction of their own (like the other lookups).
    const attempt = async (day: string | undefined): Promise<Awaited<ReturnType<typeof validateForm>>> => {
      readOnly.clear();
      if (day === undefined) return validateForm(definition, submitted, safeRoot, { ...checks, now, timeZone: loaded.timeZone, readOnlyOut: readOnly }, {});
      const rules = await this.db.withTenant(ctx, (tx) => this.resolver.sourceFor(tx, ws, roots.map((ref) => ({ ref, asOf: day }))));
      return validateForm(definition, submitted, safeRoot, { ...checks, now, timeZone: loaded.timeZone, readOnlyOut: readOnly }, { rules, asOf: day });
    };
    let asOf: string | undefined;
    if (roots.length > 0) {
      // The date field's value as the validator will see it: read-only prefill/default and read_only_if applied over the same
      // `{...base, form: raw}` root the overlay uses (a conditional that calls a rule cannot be known yet, and is settled below).
      const given = asOfField === undefined ? undefined : overlayFields(definition.sections.flatMap((sec) => sec.fields), submitted, safeRoot, 'form').input[asOfField.key];
      asOf = formAsOf(definition, given, loaded.timeZone, now);
    }
    let r = await attempt(asOf);
    // The date the rules were read as of must be the one the cleaned form holds. When the validator dropped or rewrote the field
    // (hidden by a condition, read-only by a rule), validate again as of the date the cleaned form holds; a form whose date still
    // moves is refused.
    if (asOf !== undefined && asOfField !== undefined && r.errors[asOfField.key] === undefined) {
      const usedOf = (v: Record<string, unknown>) => dateOfValue(asOfField.type, v[asOfField.key], loaded.timeZone) ?? todayIn(now, loaded.timeZone);
      if (usedOf(r.values) !== asOf) {
        asOf = usedOf(r.values);
        r = await attempt(asOf);
        if (r.errors[asOfField.key] === undefined && usedOf(r.values) !== asOf) r.errors[asOfField.key] = "Couldn't use this date";
      }
    }
    // a checklist the submitter cannot edit is refused whole, never saved without its photos (the validator would drop it silently)
    if (meta && access) Object.assign(r.errors, checklistWriteRefusals(definition, levels, submitted, storedCells));
    return { values: r.values, errors: r.errors, optionLabels: r.optionLabels, definition, readOnly };
  }

  /**
   * The rows form path (`formVersionId` on POST/PATCH `/v1/tables/:id/rows`, Task 11). Before anything is validated: the
   * version must be the form's current published one (`400 bad_request` for a draft, a superseded version, an archived
   * form, another table's form or an unknown id: one answer, nothing to probe), the actor needs `create` (new row,
   * `forbidden`) or, for an existing row, `view` plus a matching view scope (else `not_found`, exactly like `RowsService.get`)
   * and a matching `edit` scope (`row_scope`), the stored row must exist and not be archived (`not_found`). Only then
   * does `validateSubmission` read the row (it trusts its caller). Errors → `422 invalid_form {errors}`. `planFormWrites`
   * decides the row values (hidden and read-only columns are dropped by the resolved definition, `RowWriter` enforces
   * access again); run-local values are validated, not stored (no run). The write is one transaction with `expectedVersion`
   * honoured; a `RowWriter` value error (a unique column taken between the check and the write, ...) is mapped from column
   * keys to field keys as `invalid_form`. `opts.id` is a client-chosen create id; `opts.bind` runs first in the write
   * transaction (the caller's idempotency binding).
   */
  async submitRowForm(
    ctx: TenantContext,
    table: TableMeta,
    rowId: string | null,
    formVersionId: string,
    input: Record<string, unknown>,
    opts: { expectedVersion?: number; id?: string; origin?: RowOrigin; bind?: (tx: Transaction<DB>) => Promise<void> } = {},
  ): Promise<RowDTO> {
    const badForm = (): PlatformError => new PlatformError('bad_request', 'This form cannot be used here');
    const ws = ctx.workspaceId;
    if (!isUuid(formVersionId)) throw badForm();
    if (rowId !== null && !isUuid(rowId)) throw notFound();
    if (rowId !== null && !Number.isInteger(opts.expectedVersion)) throw new PlatformError('bad_request', 'expectedVersion is required to edit a row');
    const usable = (version: { id: string; status: string } | undefined, form: { archived_at: unknown; published_version_id: string | null; table_id: string | null } | undefined): boolean =>
      !!version && !!form && version.status === 'published' && form.archived_at === null && form.published_version_id === version.id && form.table_id === table.table.id;
    let formId = '';
    await this.db.withTenant(ctx, async (tx) => {
      const version = await this.repo.findVersion(tx, ws, formVersionId);
      const form = version ? await this.repo.find(tx, ws, version.form_id) : undefined;
      if (!version || !form || !usable(version, form)) throw badForm();
      formId = form.id;
      const access = await this.rowAccess.effectiveAccess(ctx, table.table.id);
      if (rowId === null) {
        if (!access.actions.includes('create')) throw new PlatformError('forbidden', 'You cannot do that here');
        return;
      }
      if (!access.actions.includes('edit')) throw new PlatformError('forbidden', 'You cannot do that here');
      const { rel, guard } = tableRef(table);
      const stored = (await sql<{ archived_at: unknown }>`select archived_at from ${rel} where ${guard} and id = ${rowId}::uuid`.execute(tx)).rows[0];
      const visible = stored !== undefined && stored.archived_at === null && access.actions.includes('view') && (await rowSatisfiesPredicate(tx, table, access.rowPredicate.view ?? null, rowId));
      if (!visible) throw notFound();
      if (!(await rowSatisfiesPredicate(tx, table, access.rowPredicate.edit ?? null, rowId))) throw new PlatformError('row_scope', 'This row is outside your edit scope');
    });

    const r = await this.validateResolved(ctx, formVersionId, input, rowId === null ? {} : { row: { id: rowId } }, rowId === null ? (opts.id ?? NO_NEW_ROW) : undefined);
    if (Object.keys(r.errors).length > 0) throw new PlatformError('invalid_form', 'Some values are invalid', { errors: r.errors });
    const plan = planFormWrites(r.definition, r.values, { mode: rowId === null ? 'create' : 'edit', readOnly: r.readOnly });
    const fieldOfColumn = new Map<string, string>();
    for (const sec of r.definition.sections) for (const f of sec.fields) if (f.column !== undefined) fieldOfColumn.set(f.column, f.key);

    try {
      return await this.db.withTenant(ctx, async (tx) => {
        if (opts.bind) await opts.bind(tx);
        // The checks above ran in another transaction: hold the form row (share) so a publish/archive cannot slip in
        // between, and re-check. Lock order: idempotency bind, form share lock, then RowWriter's locks.
        const locked = await this.repo.find(tx, ws, formId, false, true);
        const again = await this.repo.findVersion(tx, ws, formVersionId);
        if (!usable(again, locked)) throw badForm();
        if (rowId === null && opts.id !== undefined) {
          // Insert-only create: two form creates of one client id serialise on this lock, so the loser sees the row.
          await sql`select pg_advisory_xact_lock(hashtextextended(${'form-create:' + table.table.id + ':' + opts.id.toLowerCase()}, 0))`.execute(tx);
          const { rel, guard } = tableRef(table);
          if ((await sql`select 1 from ${rel} where ${guard} and id = ${opts.id}::uuid`.execute(tx)).rows.length > 0) {
            throw new PlatformError('duplicate_key', 'A record with this id already exists');
          }
        }
        const writeOpts = rowId === null ? {} : { expectedVersion: opts.expectedVersion };
        const written = await this.writer.write(tx, table, rowId ?? opts.id ?? null, plan.row, opts.origin ?? 'ui', ctx.actor, writeOpts);
        if (rowId === null || r.definition.settings.save !== 'change') return written;
        // Track R Task 58: an edit form that saves on change gets the server's answer: the row (calculated columns recomputed in the same write),
        // the values of its server-only computed fields (the browser has no preview of them) and the hash of the rule versions in force.
        const computed = Object.fromEntries(
          r.definition.sections.flatMap((sec) => sec.fields).filter((f) => f.type === 'computed' && f.serverOnly === true && r.values[f.key] !== undefined).map((f) => [f.key, r.values[f.key]]),
        );
        return { ...written, rulesVersion: rulesVersionOf(await formRules(tx, ws, again!.definition)), ...(Object.keys(computed).length > 0 ? { computed } : {}) };
      });
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'invalid_values') {
        const errors = (err.details as { errors?: Record<string, string> } | undefined)?.errors ?? {};
        // A column that is not bound in the form must not surface under a key that could equal a field key.
        throw new PlatformError('invalid_form', 'Some values are invalid', {
          errors: Object.fromEntries(
            Object.entries(errors).map(([col, msg]) => [fieldOfColumn.get(col) ?? '_form', msg.startsWith('Already used by') ? 'Already used by another record' : msg]),
          ),
        });
      }
      throw err;
    }
  }

  /**
   * Commit-time re-check of run-local `unique` fields (D calls it inside the commit transaction): for each unique
   * run-local value in `values` it takes `pg_advisory_xact_lock(hashtextextended('unique:<workflow>:<store_at>:<key>:<value>', 0))`
   * (locks in sorted order, so two submissions never deadlock), then looks for another run holding the value, in
   * the caller's transaction. Two concurrent submissions of the same value therefore serialise: the second sees the
   * first's committed run. Column-bound unique fields are the database constraint's job. No workflow in `root` → `{}`.
   */
  async lockRunLocalUnique(tx: Transaction<DB>, ctx: TenantContext, formVersionId: string, values: Record<string, unknown>, root: FormRoot): Promise<FormErrors> {
    const ws = ctx.workspaceId;
    if (!isUuid(formVersionId)) throw notFound();
    const version = await this.repo.findVersion(tx, ws, formVersionId);
    if (!version || version.status === 'draft') throw notFound();
    const parsed = formDefinitionSchema.safeParse(version.definition);
    if (!parsed.success) throw new PlatformError('invalid_definition', 'The form definition is not valid');
    const definition = parsed.data as never as Parameters<typeof buildServerChecks>[2]['definition'];
    const wf = root?.workflow?.id;
    if (!isUuid(wf)) return {};
    const storeAt = parsed.data.settings.store_at ?? null;
    const fields = parsed.data.sections.flatMap((s) => s.fields).filter((f) => f.unique === true && f.column === undefined && f.type !== 'group' && f.type !== 'display');
    const todo = fields
      .map((f) => ({ f, v: values[f.key] }))
      .filter((x): x is { f: (typeof fields)[number]; v: string | number } => typeof x.v === 'string' || typeof x.v === 'number')
      .map((x) => ({ ...x, lockText: `unique:${wf}:${storeAt ?? ''}:${x.f.key}:${normalizeUnique(x.v)}` }))
      .sort((a, b) => (a.lockText < b.lockText ? -1 : a.lockText > b.lockText ? 1 : 0));
    // hashtextextended runs in SQL over the raw value, so the lock text matches lower(btrim(v)) exactly
    for (const x of todo) {
      await sql`select pg_advisory_xact_lock(hashtextextended('unique:' || ${wf}::text || ':' || coalesce(${storeAt}::text, '') || ':' || ${x.f.key}::text || ':' || lower(btrim(${String(x.v)}::text)), 0))`.execute(tx);
    }
    const checks = buildServerChecks(tx, ctx, { id: version.id, formId: version.form_id, definition }, null, {
      deps: { db: this.db, catalog: this.catalog, rowAccess: this.rowAccess, functions: this.functions, storage: this.storage, integrations: this.integrations },
      root: { workflow: root.workflow ?? null, run: root.run ?? null },
      access: null,
      stored: null,
    });
    const errors: FormErrors = {};
    for (const x of todo) {
      const message = await checks.unique!(x.f as never, x.f.key, x.v);
      if (message !== null) errors[x.f.key] = message;
    }
    return errors;
  }

  /** Whether a draft or published workflow version uses the form as its start form or a transition form. */
  private async usedByWorkflow(tx: Transaction<DB>, ws: string, formId: string): Promise<boolean> {
    const live = (await sql<{ n: number }>`
      select 1 as n from public.workflow_versions v
      where v.workspace_id = ${ws}::uuid and v.status in ('draft', 'published') and v.start_form_id = ${formId}::uuid
      union all
      select 1 from public.transitions t join public.workflow_versions v on v.id = t.version_id and v.workspace_id = t.workspace_id
      where t.workspace_id = ${ws}::uuid and v.status in ('draft', 'published') and t.form_id = ${formId}::uuid
      limit 1`.execute(tx)).rows;
    return live.length > 0;
  }

  /**
   * The columns of the form's table that some role able to open the table (a `view` action) cannot read, among those a computed field of the
   * definition reads. Empty without a table or without computed reads; throws when the access port cannot resolve a role inside a transaction.
   */
  private async hiddenColumns(tx: Transaction<DB>, ws: string, tableId: string | null, definition: unknown): Promise<Set<string>> {
    const hidden = new Set<string>();
    if (tableId === null) return hidden;
    const wanted = new Set([...computedColumnReads(definition).values()].flatMap((c) => [...c]));
    if (wanted.size === 0) return hidden;
    // fail closed: without the access port the roles' column levels are unknown, so the check cannot say a column is readable
    if (!this.rowAccess.effectiveAccessIn) throw new PlatformError('internal', 'The access port cannot resolve access inside a transaction');
    const roles = await tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).execute();
    for (const r of roles) {
      const access = await this.rowAccess.effectiveAccessIn(tx, { kind: 'user', userId: null, roles: [r.key], attributes: {} }, tableId);
      if (!access.actions.includes('view')) continue; // this role cannot open the form
      for (const key of wanted) if (isHidden(access.columns, key)) hidden.add(key);
    }
    return hidden;
  }

  /** D13: the computed fields a `hidden` state lock makes compute on a missing value for members (a warning, never a publish blocker). */
  private async lockWarnings(tx: Transaction<DB>, ws: string, formId: string, definition: unknown): Promise<FormCheckReport['warnings']> {
    const tableId = (await this.repo.find(tx, ws, formId))?.table_id ?? null;
    if (tableId === null) return [];
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    return formLockReadWarnings(definition, await hiddenStatesOfForm(tx, ws, formId, meta));
  }

  /**
   * `checkDefinition` problems plus the table rules that need the row: a form must not stay bound to an archived table
   * (reported as path `table`; the smaller change than refusing at create, since a table can be archived later).
   */
  private async problemsOf(tx: Transaction<DB>, ws: string, formId: string, definition: unknown, knownTableId?: string | null): Promise<FormCheckReport['problems']> {
    const tableId = knownTableId !== undefined ? knownTableId : ((await this.repo.find(tx, ws, formId))?.table_id ?? null);
    const problems: FormCheckReport['problems'] = [];
    let meta: Awaited<ReturnType<TableCatalog['load']>> | null = null;
    if (tableId !== null) {
      meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      if (meta.table.archivedAt !== null) problems.push({ path: 'table', message: "The form's table is archived" });
    }
    problems.push(...panelProblems(definition, meta));
    problems.push(...checkDefinition(definition, await loadCheckContext(tx, ws, tableId, this.catalog)));
    if (isRecord(definition) && isRecord(definition.settings) && definition.settings.save === 'change' && (await this.usedByWorkflow(tx, ws, formId))) {
      problems.push({ path: 'settings.save', message: SAVE_CHANGE_WORKFLOW });
    }
    // the rules the definition calls (as a workflow publish checks its calls): each has a published version and its inputs bind
    const versions = new Map<string, Awaited<ReturnType<typeof publishedRuleVersions>>>();
    for (const root of formRuleRoots(definition)) versions.set(calledKey(root.key, root.version), await publishedRuleVersions(tx, ws, root));
    problems.push(...formCalledRuleProblems(definition, versions as CalledVersions));
    return problems;
  }
}
