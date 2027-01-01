import { SensitiveValueService } from '../../common/secrets/sensitive-value.service';
import { namesColumn } from './rename-rewrite';
import { purgeSensitiveValues } from './sensitive-purge';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  type AccessLevel,
  type ResolvedAccess,
  type AddColumnRequest,
  type AlterTableRequest,
  type CalcSpec,
  type CellValue,
  type TableMeta,
  type ChangeColumnTypeRequest,
  type ChangeColumnTypeResult,
  COLUMN_KEY_RE,
  COLUMN_TYPES,
  PhotoChecklistOptionsSchema,
  type ColumnDTO,
  type MaskSpec,
  type ColumnType,
  type ConstraintChangeResult,
  type CreateModuleRequest,
  type CreateTableRequest,
  isUuid,
  LIMITS,
  type ModuleDTO,
  type Problem,
  type QueueMessage,
  type SelectOption,
  type SetColumnOptionsRequest,
  type SetConstraintRequest,
  SYSTEM_COLUMN_KEYS,
  type TableDTO,
  type TableSummaryDTO,
  type UpdateColumnRequest,
  type UpdateModuleRequest,
  uuidv7,
  validateCell,
} from '@wb/types';
import { CONFIG_FILE_COLUMN_TYPES, configColumnProblem, type BirthdayRule } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { canonicalJson } from '../idempotency/request-hash';
import { assertBirthdayRule } from './birthday-rule-check';
import { assertConfigColumn, isConfigTable, type ConfigRoles } from './config-column-rules';
import { assertRelatedViews } from './related-views';
import { notFound, PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import type { Actor, TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { canBeUnique, isEngineType, isSystemType, physicalOf, SYSTEM_PHYSICAL, takesChoices, type SystemColumnType } from './ddl/column-types';
import { optionsInUse, requiredViolators, uniqueViolators, type Violator } from './ddl/constraints';
import { bumpSchemaVersion } from './ddl/schema-version';
import {
  addColumnSql,
  createTableSql,
  dropIndexesSql,
  dropOptionsCheckSql,
  dropRequiredSql,
  dropUniqueSql,
  dropWorkspaceSchemaSql,
  dropShadowColumnSql,
  dropShadowTriggerSql,
  indexSql,
  ruleIssuesColumnSql,
  MAX_CHOICE_LENGTH,
  MAX_CHOICES,
  optionsCheckSql,
  requiredSql,
  shadowColumnSql,
  shadowMarkerSql,
  shadowTriggerSql,
  systemIndexesSql,
  triggersSql,
  uniqueIndexSql,
  workspaceSchemaSql,
} from './ddl/ddl-builder';
import { provisionSql } from '../platform/db-roles.logic';
import { DdlExecutor } from './ddl/ddl-executor';
import { BUILD_INDEX_KIND, type BuildIndexPayload, buildIndexSpecs, type IndexSpec } from './ddl/index-builder';
import { assertPhysicalKey, deletedColumnName, quoteIdent, shadowColumnName, tableRef } from './ddl/physical';
import { SwapGuard } from './ddl/swap-guard';
import { WorkspaceSchemas } from './workspace-schemas';
import { conversion, defaultAfterTypeChange, NO_DEFAULT_TYPES } from './ddl/type-change';
import { CHANGE_TYPE_BACKFILL_KIND, type ChangeTypeBackfillPayload, TypeChangeConfig } from './ddl/type-backfill.consumer';
import { writeDdlAudit } from './ddl-audit';
import { calcReadSet, isHidden, isVisible, MASKABLE_TYPES, raisedLevels, readsMasked } from '../../common/access/column-levels';
import { calcCapColumns } from '../access/levels';
import { assertPermission } from './permission';
import { dropSql, reportObjects } from '../reports/report-sql';
import { reportsOnTable, reportsUsingColumn, type DependentReport } from './report-dependents';
import { CalcBackfillProducer } from './ddl/calc-backfill.consumer';
import { isDeepStrictEqual } from 'node:util';
import { retypeProblems } from './calc/calc-retype';
import { calcColumnsAfterRetype, enqueueRetypeRecompute } from './calc/calc-recompute-retype';
import { calcUsageRefs, checkUsageRefs, readersOf, throwIfProblems, validateCalc, validateChecks } from './calc/calc-spec';
import { RuleResolver } from '../rules/rule-resolver';
import { RuleUsages } from '../rules/usages';
import { type PhysicalColumnDTO, TableCatalog } from './table-catalog';

/** More distinct role sets held by members than this: only single roles, the actor's set and the union are compared. */
/**
 * Hard bound on the distinct role sets a calc change compares (`#levelsOfTable`). Above it the change is REFUSED (fail closed, 422
 * `calc_exposes_hidden_inputs`): a union of the sets is not a covering of their subsets, so nothing is compared through one.
 * An object so a test can lower it.
 */
export const levelLimits = { maxRoleSets: 500 };

/** Effective column levels of a table: per role set (key = the sorted roles), and the actor's own (`#levelsOfTable`). */
interface TableLevels {
  roles: Map<string, Record<string, AccessLevel>>;
  actor: Record<string, AccessLevel>;
}

interface ModuleRow {
  id: string;
  workspace_id: string;
  key: string;
  name: string;
  icon: string | null;
  color: string | null;
  position: number;
  description: string | null;
}

interface TableSummaryRow {
  id: string;
  module_id: string;
  key: string;
  name: string;
  icon: string | null;
  color: string | null;
  position: number;
  physical_name: string;
  schema_version: string;
  /** pg_class.reltuples of the physical table: -1 until the first VACUUM/ANALYZE, null if the table is missing */
  reltuples: number | null;
}

/** One entry of `deleteColumn`'s `409 column_in_use` details (`#columnUsedBy`). */
interface ColumnUsedBy {
  kind: 'binding' | 'inflow_sync' | 'form' | 'access_scope' | 'hub_scope' | 'calc' | 'row_check' | 'row_key' | 'table_key';
  id: string;
  name: string;
}

/** `409 in_use_by_report` lists at most this many reports. */
const MAX_REPORTS_LISTED = 10;

const MODULE_COLS = sql`id, workspace_id, key, name, icon, color, position, description`;

/** Parallel ROW_ACCESS lookups per module list (each is its own pooled transaction). */
const VIEW_CHECK_CONCURRENCY = 4;

const INT4_MAX = 2_147_483_647;

/** A calc spec with its defaults filled (`pin`/`asOf` null, `inputs` {}) and no undefined keys, for comparing. */
const normalizeCalc = (c: CalcSpec | null): CalcSpec | null =>
  c === null ? null : (JSON.parse(JSON.stringify({ ...c, pin: c.pin ?? null, inputs: c.inputs ?? {}, asOf: c.asOf ?? null })) as CalcSpec);

/** The five system columns of every generated table (§2.4), in `SYSTEM_COLUMN_KEYS` order. */
const SYSTEM_COLUMNS: readonly { key: (typeof SYSTEM_COLUMN_KEYS)[number]; type: SystemColumnType; label: string }[] = [
  { key: 'row_no', type: 'auto_number', label: 'ID' },
  { key: 'created_at', type: 'created_at', label: 'Created at' },
  { key: 'updated_at', type: 'updated_at', label: 'Updated at' },
  { key: 'created_by', type: 'created_by', label: 'Created by' },
  { key: 'updated_by', type: 'updated_by', label: 'Updated by' },
];
if (SYSTEM_COLUMNS.map((c) => c.key).join() !== SYSTEM_COLUMN_KEYS.join()) throw new Error('SYSTEM_COLUMNS out of sync with SYSTEM_COLUMN_KEYS');

const isPrefixRace = (err: unknown): boolean => isPgError(err) && err.code === '23505' && err.constraint === 'data_tables_record_prefix_uidx';
const prefixTaken = (prefix: string | null | undefined): PlatformError =>
  new PlatformError('record_prefix_taken', `Record prefix ${prefix ?? ''} is already used by another table`, { recordPrefix: prefix ?? null });

/** `record_prefix` default: the first three letters of the key, upper-cased (`orders` → `ORD`, `p_o_items` → `POI`). */
export function defaultRecordPrefix(key: string): string {
  return key.replace(/[^a-z]/g, '').slice(0, 3).toUpperCase();
}

/** AlterTableRequest field → data_tables column. */
const ALTER_FIELDS = {
  name: 'name',
  singularName: 'singular_name',
  recordPrefix: 'record_prefix',
  icon: 'icon',
  color: 'color',
  position: 'position',
  titleColumnId: 'title_column_id',
  settings: 'settings',
  checks: 'checks',
} as const satisfies Record<Exclude<keyof AlterTableRequest, 'dataRole' | 'rowKeyColumn'>, string>;

/** Select types: their options carry the choices, checked by `ck_<id>_opts` (descriptor option facet, minus the engine's). */
const SELECT_TYPES = { has: (t: string): boolean => takesChoices(t) && !isEngineType(t) };

/** Violator samples returned by `constraint_violators` (as Task 7's `requiredViolators`). */
const VIOLATOR_SAMPLES = 20;

const validationFailed = (path: string[], message: string): PlatformError =>
  new PlatformError('validation_failed', message, { issues: [{ path, message }] });

/** `width` / positions are int4 in `data_columns`; a fraction or out-of-range number would otherwise fail in Postgres (500). */
function assertInt4(value: number | null | undefined, path: string): void {
  if (value === undefined || value === null) return;
  if (!(Number.isInteger(value) && Math.abs(value) <= INT4_MAX)) throw validationFailed([path], `${path} must be an integer`);
}

/**
 * Choice validation shared by `addColumn`'s `options.choices` and `setColumnOptions`/`syncStatusOptions`: 1 to
 * `MAX_CHOICES` options, each a non-empty value of at most `MAX_CHOICE_LENGTH` characters (no NUL), values unique.
 */
function checkChoices(choices: readonly { value: string; label: string; color?: string }[] | undefined): void {
  if (!choices || choices.length === 0) throw new PlatformError('invalid_options', 'Add at least one option', { reason: 'no_choices' });
  if (choices.length > MAX_CHOICES) throw new PlatformError('invalid_options', `At most ${MAX_CHOICES} options`, { reason: 'too_many' });
  const seen = new Set<string>();
  for (const ch of choices) {
    if (typeof ch.value !== 'string' || ch.value.length === 0 || ch.value.length > MAX_CHOICE_LENGTH || ch.value.includes('\u0000')) {
      throw new PlatformError('invalid_options', `Option values are 1 to ${MAX_CHOICE_LENGTH} characters`, { reason: 'bad_value', value: ch.value });
    }
    if (seen.has(ch.value)) throw new PlatformError('invalid_options', `Option ${ch.value} is listed twice`, { reason: 'duplicate', value: ch.value });
    seen.add(ch.value);
  }
}

/**
 * CE-O3: a photo checklist column carries `options.checklist` (valid groups and shots); every other type has none.
 * `ColumnOptionsSchema` already shapes the request, this adds the presence rule and the cross-field limits.
 */
/** Forms cannot bind a photo checklist column until CE-O3 PR 2, so a required one would fail every form submit with "Required". */
const codeSequenceRequired = (): PlatformError =>
  new PlatformError('invalid_options', 'A code_sequence column is always filled by the database; it cannot be marked required', { reason: 'code_sequence_enforced', constraint: 'required' });
const photoChecklistRequired = (): PlatformError =>
  new PlatformError('invalid_options', 'A photo checklist column cannot be required yet', { reason: 'checklist_required_unsupported' });

function checkChecklist(type: string, checklist: unknown): void {
  if (type !== 'photo_checklist') {
    if (checklist !== undefined) throw new PlatformError('invalid_options', `A ${type} column has no checklist`, { reason: 'not_a_checklist' });
    return;
  }
  const r = PhotoChecklistOptionsSchema.safeParse(checklist);
  if (!r.success) {
    throw new PlatformError('invalid_options', r.error.issues[0]?.message ?? 'Add a checklist with at least one shot', { reason: 'bad_checklist', issues: r.error.issues.map((i) => ({ path: i.path, message: i.message })) });
  }
}

/**
 * Request-level checks of an added column that need no database: key, type, options (choices on select types only,
 * ≥ 1, unique non-empty values ≤ 100 chars, ≤ 500), unique on a type that allows it, link fields on links only, rules
 * pattern compiles, width int4. Runs before the DDL builders, so they never throw a plain Error on user input.
 */
function checkAddColumn(req: AddColumnRequest, statusWorkflowId: string | undefined): void {
  if (typeof req.key !== 'string' || !COLUMN_KEY_RE.test(req.key)) {
    throw new PlatformError('invalid_key', 'Keys start with a lowercase letter and use only a-z, 0-9 and _ (at most 63)', { key: req.key });
  }
  assertPhysicalKey('column', req.key);
  // (Rev 7 H10) the registry decides: an unregistered type is a validation error, `kind` engine/system are refused,
  // any registered `kind: 'user'` type is accepted.
  if (!COLUMN_TYPES.has(req.type)) throw validationFailed(['type'], 'Unknown column type');
  if (isEngineType(req.type) && !statusWorkflowId) {
    throw new PlatformError('status_column', 'Status columns are created by binding a workflow to the table');
  }
  if (!isEngineType(req.type) && statusWorkflowId) throw new PlatformError('internal', 'statusWorkflowId is only for status columns');
  if (isSystemType(req.type)) throw new PlatformError('system_column', `${req.type} is a system column type`);

  const choices = req.options?.choices;
  if (SELECT_TYPES.has(req.type)) {
    checkChoices(choices);
  } else if (choices !== undefined) {
    throw new PlatformError('invalid_options', `A ${req.type} column has no options`, { reason: 'not_a_select' });
  }
  checkChecklist(req.type, req.options?.checklist);
  if (req.options?.pattern !== undefined && req.type !== 'code_sequence') {
    throw new PlatformError('invalid_options', `A ${req.type} column has no code pattern`, { reason: 'not_a_code_sequence' });
  }
  if (req.required && req.type === 'photo_checklist') throw photoChecklistRequired();
  if (req.required && req.type === 'code_sequence') throw codeSequenceRequired();
  if (req.unique && !canBeUnique(req.type)) {
    throw new PlatformError('invalid_options', `A ${req.type} column cannot be unique`, { reason: 'unique_not_allowed' });
  }
  if (req.type === 'link') {
    if (req.linkTableId === undefined) throw validationFailed(['linkTableId'], 'A link column needs linkTableId');
    if (req.required && (req.linkOnDelete ?? 'set_null') === 'set_null') {
      throw new PlatformError('invalid_options', 'A required link column needs linkOnDelete restrict or cascade', {
        reason: 'link_on_delete_set_null',
      });
    }
  } else {
    if (req.linkTableId !== undefined) throw validationFailed(['linkTableId'], 'Only link columns take linkTableId');
    if (req.linkOnDelete !== undefined) throw validationFailed(['linkOnDelete'], 'Only link columns take linkOnDelete');
  }
  if (req.rules?.pattern !== undefined) {
    try {
      new RegExp(req.rules.pattern); // compiled as validateCell's validate() does (no flags)
    } catch {
      throw validationFailed(['rules', 'pattern'], 'pattern is not a valid regular expression');
    }
  }
  assertInt4(req.width, 'width');
}

/**
 * Request-level checks of `POST /v1/columns/:id/change-type` that need no database: the target type refuses `status`
 * (engine-bound) and the system types, and its choices follow `checkChoices` on a select target / are refused on
 * any other target (as `checkAddColumn`).
 */
function checkChangeColumnType(req: ChangeColumnTypeRequest): void {
  if (!COLUMN_TYPES.has(req.type)) throw validationFailed(['type'], 'Unknown column type');
  if (isEngineType(req.type)) throw new PlatformError('status_column', 'Status columns are created by binding a workflow to the table');
  if (isSystemType(req.type)) throw new PlatformError('system_column', `${req.type} is a system column type`);
  const choices = req.options?.choices;
  if (SELECT_TYPES.has(req.type)) checkChoices(choices);
  else if (choices !== undefined) throw new PlatformError('invalid_options', `A ${req.type} column has no options`, { reason: 'not_a_select' });
  checkChecklist(req.type, req.options?.checklist);
}

/** A column without its server-side physical name (the API shape). */
function toPublicColumn(c: ColumnDTO): ColumnDTO {
  const { physicalName: _physical, ...rest } = c as PhysicalColumnDTO;
  return rest;
}

/**
 * The API shape of a table: physical names stay server-side. With `levels` (the caller's access map) a column missing from
 * it or marked `hidden` is left out; without `levels` the caller is a builder path that sees every column.
 */
export function toPublicTable(t: TableDTO, levels?: Record<string, AccessLevel>): TableDTO {
  return {
    ...t,
    columns: (t.columns as PhysicalColumnDTO[])
      .filter((c) => !levels || isVisible(levels, c.key))
      .map(({ physicalName: _physical, ...c }) => c),
  };
}

/** data_tables.position is int4: a fraction or an out-of-range number would otherwise fail in Postgres (500) */
function assertTablePosition(req: AlterTableRequest): void {
  if (req.position !== undefined && !(Number.isInteger(req.position) && Math.abs(req.position) <= INT4_MAX)) {
    throw new PlatformError('validation_failed', 'position must be an integer', {
      issues: [{ path: ['position'], message: 'position must be an integer' }],
    });
  }
}

const toModuleDTO = (m: ModuleRow, tables: TableSummaryDTO[]): ModuleDTO => ({
  id: m.id,
  workspaceId: m.workspace_id,
  key: m.key,
  name: m.name,
  icon: m.icon,
  color: m.color,
  position: m.position,
  description: m.description,
  tables,
});

/**
 * TablesModule orchestration: the only code that changes the schema of builder tables (spec §2.5). Later tasks add
 * modules, tables and columns operations; each runs in one `DbService.withDdl` transaction.
 */
@Injectable()
export class TablesService {
  /** Resolved lazily (never in the constructor) to avoid a module cycle: `AccessModule` imports `WorkspaceModule`,
   * which imports `TablesModule` for `createWorkspaceSchema` — the same lazy-`ModuleRef` pattern `AccessService`
   * uses for `WORKFLOW_ACCESS`/`EXPLAIN` (03-interface-resolutions.md "Track K notes"). */
  #accessService?: AccessService;

  constructor(
    private readonly ddl: DdlExecutor,
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    private readonly moduleRef: ModuleRef,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly typeCfg: TypeChangeConfig = new TypeChangeConfig(), // a hand-built service (tests) keeps the frozen threshold
    private readonly calcBackfill: CalcBackfillProducer,
    @Optional() private readonly swapGuard?: SwapGuard,
    @Optional() private readonly vault?: SensitiveValueService,
  ) {}

  #accessSvc(): AccessService {
    return (this.#accessService ??= this.moduleRef.get(AccessService, { strict: false }));
  }

  /**
   * Creates `data_<workspace key>` (owned by `wb_ddl`, usage for `wb_app`, nothing for PUBLIC/anon/authenticated) if
   * missing. Callable from any service transaction (e.g. K's workspace create): reads the key as `wb_app` (the workspace
   * row is tenant-walled), then switches to `wb_ddl` and back.
   */
  async createWorkspaceSchema(tx: Transaction<DB>, ws: string): Promise<void> {
    const schema = await this.ddl.withRole(tx, 'wb_app', () => WorkspaceSchemas.of(tx, ws));
    // the workspace's own database role (X2, D7) is provisioned with its schema, in the same transaction
    const stmts = [...workspaceSchemaSql(schema), ...provisionSql(ws, schema)];
    await this.ddl.withRole(tx, 'wb_ddl', () => this.ddl.run(tx, stmts));
  }

  /** Drops `data_<workspace key>` with every generated table in it (K's workspace delete). Switches to `wb_ddl` and back. */
  async dropWorkspaceSchema(tx: Transaction<DB>, ws: string): Promise<void> {
    const stmts = dropWorkspaceSchemaSql(await this.ddl.withRole(tx, 'wb_app', () => WorkspaceSchemas.of(tx, ws)));
    await this.ddl.withRole(tx, 'wb_ddl', () => this.ddl.run(tx, stmts));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Modules (Task 4): metadata only, `withTenant`, no DDL. Writes need `manage_modules`.
  // ---------------------------------------------------------------------------------------------------------------

  /** The workspace's modules by position, each with its live tables the actor may `view` (ROW_ACCESS). */
  async listModules(ctx: TenantContext): Promise<ModuleDTO[]> {
    return this.#modules(ctx, null);
  }

  async createModule(ctx: TenantContext, req: CreateModuleRequest): Promise<ModuleDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      return (await this.createModuleInTx(tx, ctx, req)).module;
    });
  }

  /**
   * `createModule` inside the caller's transaction (a `withTenant` one, or a `withDdl` one: the writes run as `wb_app` through `withRole`): NO permission
   * check (the route checks `manage_modules`). `position` is the module's place (default: last). Same errors and audit row (`module.create`); the
   * module's default grants are seeded in the same transaction. No post-commit work.
   */
  async createModuleInTx(tx: Transaction<DB>, ctx: TenantContext, req: CreateModuleRequest & { position?: number }): Promise<{ id: string; module: ModuleDTO }> {
    return this.ddl.withRole(tx, 'wb_app', async () => {
      const row = (
        await sql<ModuleRow>`
          insert into public.modules (workspace_id, key, name, icon, color, description, position)
          values (${ctx.workspaceId}::uuid, ${req.key}, ${req.name}, ${req.icon ?? null}, ${req.color ?? null},
                  ${req.description ?? null},
                  ${req.position ?? sql`(select coalesce(max(position) + 1, 0) from public.modules where workspace_id = ${ctx.workspaceId}::uuid)`})
          on conflict (workspace_id, key) do nothing
          returning ${MODULE_COLS}`.execute(tx)
      ).rows[0];
      if (!row) {
        throw new PlatformError('duplicate_key', `A module with key ${req.key} already exists`, {
          constraint: 'modules_workspace_id_key_key',
          key: req.key,
        });
      }
      await writeDdlAudit(tx, ctx, { action: 'module.create', targetType: 'module', targetId: row.id, data: { key: row.key } });
      await this.#accessSvc().seedModuleDefaults(tx, ctx, row.id);
      return { id: row.id, module: toModuleDTO(row, []) };
    });
  }

  /** Updates the given fields (`key` is immutable); unknown or foreign module → `not_found`. */
  async updateModule(ctx: TenantContext, moduleId: string, req: UpdateModuleRequest): Promise<ModuleDTO> {
    await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      await this.updateModuleInTx(tx, ctx, moduleId, req);
    });
    const [m] = await this.#modules(ctx, moduleId);
    if (!m) throw notFound();
    return m;
  }

  /** `updateModule` inside the caller's transaction (see `createModuleInTx`): NO permission check. `position` moves the module. Same errors and audit row (`module.update`). */
  async updateModuleInTx(tx: Transaction<DB>, ctx: TenantContext, moduleId: string, req: UpdateModuleRequest & { position?: number }): Promise<void> {
    const fields = (['name', 'icon', 'color', 'description', 'position'] as const).filter((f) => req[f] !== undefined);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const sets = fields.map((f) => sql`${sql.id(f)} = ${req[f] ?? null}`);
      const row = (
        await sql<{ id: string }>`
          update public.modules set ${sql.join([sql`updated_at = now()`, ...sets])}
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${moduleId}::uuid
          returning id`.execute(tx)
      ).rows[0];
      if (!row) throw notFound();
      const changes = Object.fromEntries(fields.map((f) => [f, req[f] ?? null]));
      await writeDdlAudit(tx, ctx, { action: 'module.update', targetType: 'module', targetId: moduleId, data: { changes } });
    });
  }

  /**
   * Sets `position` = index in `ids`. `ids` must be exactly the workspace's modules (each once), else
   * `422 validation_failed`.
   */
  async reorderModules(ctx: TenantContext, ids: string[]): Promise<void> {
    await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      const current = (
        await sql<{ id: string }>`
          select id from public.modules where workspace_id = ${ctx.workspaceId}::uuid order by id for update`.execute(tx)
      ).rows.map((r) => r.id);
      const wanted = new Set(ids.map((id) => id.toLowerCase()));
      const exact =
        ids.every(isUuid) && wanted.size === ids.length && ids.length === current.length && current.every((id) => wanted.has(id));
      if (!exact) {
        throw new PlatformError('validation_failed', 'ids must list every module of the workspace exactly once', {
          issues: [{ path: ['ids'], message: 'ids must list every module of the workspace exactly once' }],
        });
      }
      await sql`
        update public.modules m set position = v.ord - 1, updated_at = now()
        from unnest(${ids}::uuid[]) with ordinality as v(id, ord)
        where m.workspace_id = ${ctx.workspaceId}::uuid and m.id = v.id and m.position is distinct from v.ord - 1`.execute(tx);
      await writeDdlAudit(tx, ctx, { action: 'module.reorder', targetType: 'module', targetId: null, data: { ids } });
    });
  }

  /** Deletes an empty module; any table in it (archived too) → `409 module_not_empty`. */
  async deleteModule(ctx: TenantContext, moduleId: string): Promise<void> {
    await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_modules');
      await this.deleteModuleInTx(tx, ctx, moduleId);
    });
  }

  /** `deleteModule` inside the caller's transaction (see `createModuleInTx`): NO permission check. Same errors and audit row (`module.delete`). */
  async deleteModuleInTx(tx: Transaction<DB>, ctx: TenantContext, moduleId: string): Promise<void> {
    await this.ddl.withRole(tx, 'wb_app', async () => {
      // FOR UPDATE conflicts with the FOR KEY SHARE a concurrent table insert takes through its foreign key.
      const m = (
        await sql<{ key: string }>`
          select key from public.modules
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${moduleId}::uuid for update`.execute(tx)
      ).rows[0];
      if (!m) throw notFound();
      const tables = (
        await sql<{ n: number }>`
          select count(*)::int n from public.data_tables
          where workspace_id = ${ctx.workspaceId}::uuid and module_id = ${moduleId}::uuid`.execute(tx)
      ).rows[0].n;
      if (tables > 0) throw new PlatformError('module_not_empty', 'Move or delete the tables of this module first', { tables });
      await sql`delete from public.modules where workspace_id = ${ctx.workspaceId}::uuid and id = ${moduleId}::uuid`.execute(tx);
      await writeDdlAudit(tx, ctx, { action: 'module.delete', targetType: 'module', targetId: moduleId, data: { key: m.key } });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Tables (Task 5): one `withDdl` transaction per operation, locked on the table id. Metadata reads and writes run
  // as `wb_app` (RLS applies), DDL as `wb_ddl`. Writes need `manage_tables`.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Creates the metadata row, the five system columns and the generated table `data_<ws>.t_<id>` (§2.4: row_no
   * sequence, unique and search indexes, RLS, grants, the system indexes and both row triggers), creating the
   * workspace schema if it is missing, and audits `table.create`, all in one transaction. Unknown module → `not_found`;
   * key taken in the workspace → `409 duplicate_key`.
   */
  /** The default prefix of a new table, or the first of it with a digit suffix (`ORD`, `OR2`, `OR3`…) that no other table of the workspace uses. */
  async #freePrefix(tx: Transaction<DB>, ws: string, key: string): Promise<string> {
    const base = defaultRecordPrefix(key) || 'TBL';
    const used = new Set(
      (await sql<{ p: string }>`select record_prefix p from public.data_tables where workspace_id = ${ws}::uuid and record_prefix is not null`.execute(tx)).rows.map((r) => r.p),
    );
    if (!used.has(base)) return base;
    for (let n = 2; n < 1000; n++) {
      const cand = base.slice(0, 6 - String(n).length) + n;
      if (!used.has(cand)) return cand;
    }
    return base;
  }

  /** A lost race on `data_tables_record_prefix_uidx` is the 409, not a 500; a default prefix is chosen again once. */
  async createTable(ctx: TenantContext, moduleId: string, req: CreateTableRequest): Promise<TableDTO> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#createTable(ctx, moduleId, req);
      } catch (err) {
        if (!isPrefixRace(err)) throw err;
        if (req.recordPrefix == null && attempt < 2) continue;
        throw prefixTaken(req.recordPrefix);
      }
    }
  }

  async #createTable(ctx: TenantContext, moduleId: string, req: CreateTableRequest): Promise<TableDTO> {
    assertPhysicalKey('table', req.key);
    const tableId = uuidv7();
    const { table, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      return this.createTableInTx(tx, ctx, moduleId, req, tableId);
    });
    await runPostCommit(post);
    return table;
  }

  /**
   * `createTable` inside the caller's `withDdl` transaction (any lock key; `tableId` is the one it locked on, if it did): no
   * permission check, takes the new table's DDL advisory lock itself, nothing runs after the commit (`post` is what the caller runs once its own transaction committed).
   */
  async createTableInTx(tx: Transaction<DB>, ctx: TenantContext, moduleId: string, req: CreateTableRequest, tableId: string = uuidv7()): Promise<{ id: string; table: TableDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    assertPhysicalKey('table', req.key);
    await this.lockTableInTx(tx, tableId);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const m = (
        await sql<{ id: string }>`
          select id from public.modules where workspace_id = ${ws}::uuid and id = ${moduleId}::uuid for key share`.execute(tx)
      ).rows[0];
      if (!m) throw notFound();
      const prefix = req.recordPrefix ?? (await this.#freePrefix(tx, ws, req.key));
      if (req.recordPrefix != null) {
        const taken = await sql`select 1 from public.data_tables where workspace_id = ${ws}::uuid and record_prefix = ${prefix} limit 1`.execute(tx);
        if (taken.rows.length > 0) throw new PlatformError('record_prefix_taken', `Record prefix ${prefix} is already used by another table`, { recordPrefix: prefix });
      }
      const row = (
        await sql<{ id: string }>`
          insert into public.data_tables (workspace_id, id, module_id, key, name, singular_name, icon, color, position,
                                          record_prefix, physical_name, created_by)
          values (${ws}::uuid, ${tableId}::uuid, ${moduleId}::uuid, ${req.key}, ${req.name}, ${req.singularName ?? null},
                  ${req.icon ?? null}, ${req.color ?? null},
                  (select coalesce(max(position) + 1, 0) from public.data_tables
                   where workspace_id = ${ws}::uuid and module_id = ${moduleId}::uuid),
                  ${prefix}, ${req.key}, ${ctx.actor.userId ?? null}::uuid)
          on conflict (workspace_id, key) do nothing
          returning id`.execute(tx)
      ).rows[0];
      if (!row) {
        throw new PlatformError('duplicate_key', `A table with key ${req.key} already exists`, {
          constraint: 'data_tables_workspace_id_key_key',
          key: req.key,
        });
      }
      const cols = sql.join(
        SYSTEM_COLUMNS.map(
          (c, i) =>
            sql`(${ws}::uuid, ${tableId}::uuid, ${c.key}, ${c.label}, ${c.type}, ${SYSTEM_PHYSICAL[c.type]}, ${i}, true)`,
        ),
      );
      await sql`
        insert into public.data_columns (workspace_id, table_id, key, label, type, physical_name, position, is_system)
        values ${cols}`.execute(tx);
    });
    await this.createWorkspaceSchema(tx, ws);
    // withDdl runs as wb_ddl (the role withRole restored); run() asserts it before every batch
    const names = { id: tableId, schema: await this.ddl.withRole(tx, 'wb_app', () => WorkspaceSchemas.of(tx, ws)), physicalName: req.key };
    await this.ddl.run(tx, [...createTableSql(names, ws), ...systemIndexesSql(names)]);
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    await this.ddl.run(tx, triggersSql(meta));
    await writeDdlAudit(tx, ctx, { action: 'table.create', targetType: 'table', targetId: tableId, data: { key: req.key, moduleId } });
    return { id: tableId, table: toPublicTable(meta.table), post: [] };
  }

  /**
   * `t:view` (ROW_ACCESS) → the table with its live columns, minus the columns the caller's access hides. A table the
   * caller cannot view is `not_found`, like an unknown one. Archived tables are still readable.
   */
  async getTable(ctx: TenantContext, tableId: string): Promise<TableDTO> {
    const access = await this.access.effectiveAccess(ctx, tableId);
    if (!access.actions.includes('view')) throw notFound();
    const meta = await this.db.withTenant(ctx, (tx) => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const table = toPublicTable(meta.table, access.columns);
    if (access.canManage) return table;
    // CE-O6: related views are per-reader (GET /related-views); the raw setting names columns and tables the reader may not see
    const { relatedViews: _views, birthdayRule: _birthday, ...settings } = table.settings;
    // a binding's start condition, checks and effects are workflow design: only designers of that workflow see them
    const workflows = await Promise.all(
      table.workflows.map(async (b) =>
        (await this.#accessSvc().workflowRights(ctx, b.workflowId)).canDesign ? b : { ...b, startCondition: null, startChecks: [], startEffects: [] },
      ),
    );
    return { ...table, settings, workflows };
  }

  /**
   * Updates the given metadata fields (no DDL; `key` is immutable). Archived table → `409 table_archived`;
   * `titleColumnId` not a live column of this table → `422 unknown_column`. Audits `table.update`.
   */
  async alterTable(ctx: TenantContext, tableId: string, req: AlterTableRequest): Promise<TableDTO> {
    try {
      return await this.#alterTable(ctx, tableId, req);
    } catch (err) {
      if (isPrefixRace(err)) throw prefixTaken(req.recordPrefix);
      throw err;
    }
  }

  async #alterTable(ctx: TenantContext, tableId: string, req: AlterTableRequest): Promise<TableDTO> {
    assertTablePosition(req);
    const { table, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      return this.alterTableInTx(tx, ctx, tableId, req);
    });
    await runPostCommit(post);
    return table;
  }

  /** `alterTable` inside the caller's `withDdl` transaction for `tableId`: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  async alterTableInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, req: AlterTableRequest, opts: { roles?: ReadonlyMap<string, 'config' | 'operational'> } = {}): Promise<{ table: TableDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    const fields = (Object.keys(ALTER_FIELDS) as (keyof typeof ALTER_FIELDS)[]).filter((f) => req[f] !== undefined);
    assertTablePosition(req);
    await this.lockTableInTx(tx, tableId);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await this.#lockLiveTable(tx, ws, tableId);
      const title = req.titleColumnId;
      if (title !== undefined && title !== null) {
        const col = isUuid(title)
          ? (
              await sql<{ id: string }>`
                select id from public.data_columns
                where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and id = ${title}::uuid and deleted_at is null`.execute(tx)
            ).rows[0]
          : undefined;
        if (!col) throw new PlatformError('unknown_column', 'titleColumnId must be a live column of this table', { columnId: title });
      }
      if (req.dataRole !== undefined || req.rowKeyColumn !== undefined) await this.#changeDataRole(tx, ctx, tableId, req, opts.roles ?? new Map());
      if (fields.length === 0) return;
      if (req.settings?.relatedViews?.length) await assertRelatedViews({ catalog: this.catalog, access: this.access }, tx, ctx, tableId, req.settings.relatedViews);
      if (req.settings !== undefined) await this.#birthdayRuleChange(tx, ctx, tableId, req.settings.birthdayRule);
      if (req.checks !== undefined) await this.#saveChecks(tx, ws, tableId, req.checks);
      const sets = fields.map((f) =>
        f === 'settings'
          ? sql`settings = ${JSON.stringify(req.settings)}::jsonb`
          : f === 'checks'
            ? sql`checks = ${JSON.stringify(req.checks)}::jsonb`
            : sql`${sql.id(ALTER_FIELDS[f])} = ${req[f] ?? null}`,
      );
      if (req.recordPrefix != null) {
        const taken = await sql`
          select 1 from public.data_tables
          where workspace_id = ${ws}::uuid and record_prefix = ${req.recordPrefix} and id <> ${tableId}::uuid limit 1`.execute(tx);
        if (taken.rows.length > 0) throw new PlatformError('record_prefix_taken', `Record prefix ${req.recordPrefix} is already used by another table`, { recordPrefix: req.recordPrefix });
      }
      await sql`
        update public.data_tables set ${sql.join(sets)}
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx);
      const changes = Object.fromEntries(fields.map((f) => [f, req[f] ?? null]));
      await writeDdlAudit(tx, ctx, { action: 'table.update', targetType: 'table', targetId: tableId, data: { changes } });
    });
    if (req.checks !== undefined && req.checks.length > 0) await this.#ensureRuleIssues(tx, ws, tableId);
    return { table: toPublicTable((await this.catalog.load(tx, tableId, { workspaceId: ws })).table), post: [] };
  }

  /**
   * (CE-L2 17) Marks the table config data or operational and names its row key, inside `alterTableInTx` (`roles`: the roles tables of the same unit of work
   * end with, so a config apply that flips tables linking to each other judges the links by the final roles) (as `wb_app`, the table locked). Fail closed:
   *  - config needs a row key that is a live, exportable column of the table (not a link, calculated, masked, personal or a file);
   *  - no column of a config table may be personal, masked, restricted by column access or a file (`config_personal_column`, `config_file_column`:
   *    the lint's rule, read strictly), and every link column must point at a config table (`config_links_operational`);
   *  - an operational table that holds rows is never flipped (`config_table_has_rows`: its rows would be exported); a row key change on a config table
   *    needs every live row to have a distinct non-empty value in the new key column (`row_key_not_unique`);
   *  - a config table that another config table links to is not made operational (`config_links_operational`).
   * Codes and column keys only. Audited `table.update` with the field names (never a value).
   */
  async #changeDataRole(tx: Transaction<DB>, ctx: TenantContext, tableId: string, req: AlterTableRequest, roles: ReadonlyMap<string, 'config' | 'operational'>): Promise<void> {
    const ws = ctx.workspaceId;
    const cur = (
      await sql<{ data_role: string; row_key_column_id: string | null; physical_name: string; schema_version: string | number }>`
        select data_role, row_key_column_id, physical_name, schema_version from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx)
    ).rows[0];
    if (!cur) throw notFound();
    const role = req.dataRole ?? (cur.data_role as 'config' | 'operational');
    const refuse = (reason: string, extra: Record<string, unknown> = {}): PlatformError =>
      new PlatformError('invalid_definition', 'This table cannot hold config data', { reason, ...extra });
    if (role === 'operational' && req.rowKeyColumn != null) throw refuse('config_no_row_key', { detail: 'operational_with_row_key' });
    const next = role === 'operational' ? null : req.rowKeyColumn !== undefined ? req.rowKeyColumn : cur.row_key_column_id;
    if (role === cur.data_role && next === cur.row_key_column_id) return;

    const cols = (
      await sql<{ id: string; key: string; type: string; mask: unknown; is_system: boolean; calc: unknown; link_table_id: string | null; restricted: boolean; required: boolean; unique: boolean }>`
        select c.id, c.key, c.type, c.mask, c.is_system, c.calc, c.link_table_id, c.required, c."unique",
               exists (select 1 from public.column_access a where a.workspace_id = c.workspace_id and a.column_id = c.id and a.level in ('masked', 'hidden')) restricted
        from public.data_columns c where c.workspace_id = ${ws}::uuid and c.table_id = ${tableId}::uuid and c.deleted_at is null order by c.position, c.id`.execute(tx)
    ).rows;
    if (role === 'config') {
      if (next === null) throw refuse('config_no_row_key');
      const key = isUuid(next) ? cols.find((c) => c.id === next) : undefined;
      if (!key) throw new PlatformError('unknown_column', 'The row key must be a live column of this table');
      if (key.is_system || key.calc != null || key.type === 'link' || key.type === 'code_sequence') throw refuse('config_no_row_key', { column: key.key, detail: 'row_key_not_plain' });
      const user = cols.filter((c) => !c.is_system);
      const personal = user.filter((c) => configColumnProblem({ type: c.type, masked: c.mask != null, restricted: c.restricted }, true) === 'config_personal_column').map((c) => c.key);
      if (personal.length > 0) throw refuse('config_personal_column', { columns: personal });
      const files = user.filter((c) => CONFIG_FILE_COLUMN_TYPES.has(c.type)).map((c) => c.key);
      if (files.length > 0) throw refuse('config_file_column', { columns: files });
      const targets = [...new Set(user.flatMap((c) => (c.link_table_id !== null && c.link_table_id !== tableId ? [c.link_table_id] : [])))];
      if (targets.length > 0) {
        const operational = new Set(
          (await sql<{ id: string; data_role: string }>`select id, data_role from public.data_tables where workspace_id = ${ws}::uuid and id = any (${targets}::uuid[])`.execute(tx)).rows
            .filter((r) => (roles.get(r.id) ?? r.data_role) !== 'config')
            .map((r) => r.id),
        );
        const linking = user.filter((c) => c.link_table_id !== null && operational.has(c.link_table_id)).map((c) => c.key);
        if (linking.length > 0) throw refuse('config_links_operational', { columns: linking });
      }
      const keyCol = (await sql<{ physical_name: string }>`select physical_name from public.data_columns where workspace_id = ${ws}::uuid and id = ${next}::uuid`.execute(tx)).rows[0]!;
      const { rel, guard } = tableRef({ id: tableId, schema: await WorkspaceSchemas.of(tx, ws), physicalName: cur.physical_name, schemaVersion: Number(cur.schema_version) });
      const k = sql.id(keyCol.physical_name);
      const stats = (
        await sql<{ live: string; empty: string; dup: string }>`
          select count(*) live,
                 count(*) filter (where ${k} is null or ${k}::text = '') empty,
                 count(*) filter (where ${k} is not null and ${k}::text <> '') - count(distinct nullif(${k}::text, '')) dup
          from ${rel} where archived_at is null and ${guard}`.execute(tx)
      ).rows[0]!;
      const live = Number(stats.live);
      if (cur.data_role !== 'config' && live > 0) throw refuse('config_table_has_rows', { rows: live });
      if (live > 0 && (Number(stats.empty) > 0 || Number(stats.dup) > 0)) throw refuse('row_key_not_unique', { rows: live });
      // rows are upserted by the key: it must be required and unique, so a row can never lose it or share it
      if (!key.required || !key.unique) throw refuse('config_row_key_not_enforced', { column: key.key, required: key.required, unique: key.unique });
    } else {
      // another config table's link column points here: the lint would refuse that package, so the table stays config
      const linkedFrom = (
        await sql<{ id: string; key: string }>`
          select distinct t.id, t.key from public.data_columns c join public.data_tables t on t.id = c.table_id and t.workspace_id = c.workspace_id
          where c.workspace_id = ${ws}::uuid and c.link_table_id = ${tableId}::uuid and c.deleted_at is null and t.archived_at is null and t.data_role = 'config' and t.id <> ${tableId}::uuid`.execute(tx)
      ).rows;
      const stay = linkedFrom.filter((r) => (roles.get(r.id) ?? 'config') === 'config');
      if (stay.length > 0) throw refuse('config_links_operational', { tables: stay.map((r) => r.key).sort() });
    }
    await sql`
      update public.data_tables set data_role = ${role}, row_key_column_id = ${next}::uuid
      where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx);
    await writeDdlAudit(tx, ctx, { action: 'table.update', targetType: 'table', targetId: tableId, data: { changes: { data: role, rowKey: next !== null } } });
  }

  /**
   * Sets the exact `position` of live columns of one table, inside the caller's `withDdl` transaction (config apply: a package names each
   * column's position, which `addColumn` does not take). NO permission check; takes the table's DDL lock; metadata only, then the row triggers are
   * re-synced (their search order follows the positions). Audited `column.reorder`. Columns that already hold the position are left as they are.
   */
  async setColumnPositionsInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, positions: readonly { columnId: string; position: number }[]): Promise<{ post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    await this.lockTableInTx(tx, tableId);
    let moved = 0;
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await this.#lockLiveTable(tx, ws, tableId);
      if (positions.length === 0) return;
      const ids = positions.map((p) => p.columnId);
      const pos = positions.map((p) => p.position);
      moved = (
        await sql`
          update public.data_columns c set position = v.pos, updated_at = now()
          from unnest(${ids}::uuid[], ${pos}::int[]) as v(id, pos)
          where c.workspace_id = ${ws}::uuid and c.table_id = ${tableId}::uuid and c.id = v.id and c.deleted_at is null
            and c.position is distinct from v.pos`.execute(tx)
      ).numAffectedRows as unknown as number;
      if (Number(moved) > 0) await writeDdlAudit(tx, ctx, { action: 'column.reorder', targetType: 'table', targetId: tableId, data: { tableId, count: Number(moved) } });
    });
    if (Number(moved) > 0) await this.ddl.run(tx, triggersSql(await this.catalog.load(tx, tableId, { workspaceId: ws })));
    return { post: [] };
  }

  /**
   * Q19: the birthday rule posts to the ledger and sends messages on a schedule, so turning on or changing an enabled rule needs the
   * same rights as those effects (`ledger_post`, and `manage_integrations` for the channels) on top of `manage_tables`; a change is
   * audited as `birthday_rule.update` with the old and new rule. Removing or switching a rule off needs only `manage_tables`.
   */
  async #birthdayRuleChange(tx: Transaction<DB>, ctx: TenantContext, tableId: string, next: BirthdayRule | undefined): Promise<void> {
    const ws = ctx.workspaceId;
    const old = (await this.catalog.load(tx, tableId, { workspaceId: ws })).table.settings.birthdayRule ?? null;
    const now = next ?? null;
    // jsonb does not keep key order, so compare the canonical forms
    const changed = canonicalJson(old) !== canonicalJson(now);
    if (changed && now?.enabled) {
      await assertPermission(tx, ws, 'ledger_post');
      await assertPermission(tx, ws, 'manage_integrations');
    }
    if (next) await assertBirthdayRule({ catalog: this.catalog, access: this.access }, tx, ctx, tableId, next);
    if (!changed) return;
    await writeDdlAudit(tx, ctx, { action: 'birthday_rule.update', targetType: 'table', targetId: tableId, data: { old, new: now } });
  }

  /**
   * Soft-archives the table (`archived_at`; row writes then fail with `table_archived`, the module list leaves it out;
   * `purgeTable` drops it later). Archiving an archived table changes nothing. Audits `table.archive`.
   */
  async archiveTable(ctx: TenantContext, tableId: string): Promise<TableDTO> {
    const { table, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      return this.archiveTableInTx(tx, ctx, tableId);
    });
    await runPostCommit(post);
    return table;
  }

  /** `archiveTable` inside the caller's `withDdl` transaction for `tableId`: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  async archiveTableInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<{ table: TableDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    await this.lockTableInTx(tx, tableId);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const archived = (
        await sql<{ id: string }>`
          update public.data_tables set archived_at = now()
          where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and archived_at is null
          returning id`.execute(tx)
      ).rows[0];
      if (archived) await writeDdlAudit(tx, ctx, { action: 'table.archive', targetType: 'table', targetId: tableId, data: {} });
    });
    return { table: toPublicTable((await this.catalog.load(tx, tableId, { workspaceId: ws })).table), post: [] };
  }

  /**
   * POST /v1/tables/:id/purge: `manage_tables` → 204. Not archived → `409 table_not_archived`; a live (not
   * soft-deleted) link column of another table still targeting this one → `409 column_in_use`; a live Inflow sync
   * (Track E's 0006 `inflow_syncs.table_id`, `on delete` unspecified = `no action`) targeting this table →
   * `409 column_in_use` (details `usedBy: [{kind: 'inflow_sync', id, name}]` — checked here, before the drop, so the
   * refusal is a clean 409 instead of a raw FK-violation 500 from `delete from public.data_tables`; conservative fix,
   * Task 9 review: E's migration is not touched). Otherwise drops the physical table (`drop table … cascade`; its
   * row_no sequence goes with it, `owned by`), deletes the `data_tables` row (cascades to `data_columns`,
   * `table_workflows`, `table_access`/`column_access`, … per Task 1's FKs), audits `table.purge`, and enqueues
   * `purge_table {tableId}` on `wb_maintenance` — the job removes Storage objects and calls `EventBus.dispatch`
   * (decision C1: P's `CollabPurge.forTable` subscriber). `cascade` also covers the unlikely case of a stray
   * physical FK from a column that was soft-deleted (not yet purged) elsewhere.
   */
  async purgeTable(ctx: TenantContext, tableId: string): Promise<void> {
    const ws = ctx.workspaceId;
    if (!isUuid(tableId)) throw notFound();
    tableId = tableId.toLowerCase();
    await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await this.ddl.withRole(tx, 'wb_app', async () => {
        await this.#lockArchivedTable(tx, ws, tableId);
        const linkers = (
          await sql<{ id: string; key: string; table_id: string }>`
            select id, key, table_id from public.data_columns
            where workspace_id = ${ws}::uuid and link_table_id = ${tableId}::uuid and table_id <> ${tableId}::uuid
              and deleted_at is null`.execute(tx)
        ).rows;
        if (linkers.length > 0) {
          throw new PlatformError('column_in_use', 'Another table still links to this table', {
            usedBy: linkers.map((c) => ({ kind: 'link' as const, id: c.id, name: c.key, tableId: c.table_id })),
          });
        }
        // `inflow_syncs.table_id` has no `on delete` action (Track E's 0006): a row referencing this table would
        // otherwise fail the `delete from public.data_tables` below with a raw FK-violation error (500). Refuse
        // cleanly instead, same shape as deleteColumn's inflow_sync usedBy entry.
        const syncs = (
          await sql<{ id: string; name: string }>`
            select id, name from public.inflow_syncs
            where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx)
        ).rows;
        if (syncs.length > 0) {
          throw new PlatformError('column_in_use', 'An Inflow sync still targets this table', {
            usedBy: syncs.map((s) => ({ kind: 'inflow_sync' as const, id: s.id, name: s.name })),
          });
        }
      });

      await this.#breakDependentReports(tx, ctx, tableId);
      const storedRel = await this.#storedRel(tx, ws, tableId);
      // SP-CB-01: the vault rows of the table's sensitive cells go with it (the physical table is dropped next)
      await this.ddl.withRole(tx, 'wb_app', async () => {
        const live = (await sql<{ reg: string | null }>`select to_regclass(${storedRel}) reg`.execute(tx)).rows[0]?.reg;
        if (live != null) await purgeSensitiveValues(tx, this.vault, ws, tableId, storedRel);
      });
      await this.ddl.run(tx, [`drop table if exists ${storedRel} cascade`]);
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql`delete from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx),
      );
      await writeDdlAudit(tx, ctx, { action: 'table.purge', targetType: 'table', targetId: tableId, data: {} });

      const msg: QueueMessage = {
        workspaceId: ws,
        kind: 'purge_table',
        jobId: uuidv7(),
        idempotencyKey: `purge_table:${tableId}`,
        depth: 0,
        rootRunId: null,
        payload: { tableId },
      };
      await this.jobs.enqueue(tx, msg);
    });
  }

  /**
   * (Task 28, spec §Dependencies D1) Purging a table breaks the reports that read it. They are found through the catalog
   * (the matviews `r_<key>` and in-flight `r_<key>__n` that depend on the table's oid, mapped back by key), not only through
   * `source_table_ids`, which a draft edit overwrites; drafts that still name the table are included. Each report's objects go
   * first (the `drop table … cascade` would take them silently and leave it `ready` with nothing behind), its queued or
   * running refreshes are skipped, its schedule and dirty mark cleared (else `build.consumer` would turn `broken` into
   * `failed`), and it is set `status = 'broken'` with a `report.broken` audit row. Runs in `purgeTable`'s `withDdl`
   * transaction. Uses report-sql's pure helpers, not `ReportBuilder` (ReportsModule imports TablesModule).
   */
  async #breakDependentReports(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<void> {
    const ws = ctx.workspaceId;
    const rel = await this.#storedRel(tx, ws, tableId);
    const { schema, reports } = await this.ddl.withRole(tx, 'wb_app', async () => {
      const schema = await WorkspaceSchemas.of(tx, ws);
      const found = await reportsOnTable(tx, ws, tableId, { schema, rel });
      if (found.length === 0) return { schema, reports: found };
      // the reports rows are locked in id order (a swap or a delete of the same report waits for this commit)
      await sql`select id from public.reports where workspace_id = ${ws}::uuid and id = any(${found.map((r) => r.id)}::uuid[]) order by id for update`.execute(tx);
      return { schema, reports: found };
    });
    if (reports.length === 0) return;
    for (const r of reports) await this.ddl.run(tx, dropSql(reportObjects(schema, r.key)));
    const ids = reports.map((r) => r.id);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        update public.report_refreshes set status = 'skipped', finished_at = now(),
               error = '{"code":"cancelled","message":"the source table was purged"}'::jsonb
         where workspace_id = ${ws}::uuid and report_id = any(${ids}::uuid[]) and status in ('queued', 'running')`.execute(tx);
      await sql`
        update public.reports set status = 'broken', next_refresh_at = null, dirty_since = null, updated_at = now()
         where workspace_id = ${ws}::uuid and id = any(${ids}::uuid[])`.execute(tx);
    });
    for (const r of reports) {
      await writeDdlAudit(tx, ctx, { action: 'report.broken', targetType: 'report', targetId: r.id, data: { key: r.key, reason: 'source_table_purged', tableId } });
    }
  }

  /**
   * (Task 28) Reports (built, or building) that read the column, in the caller's transaction: by definition and by catalog
   * dependency. Builds do NOT take the table's lock, so a report can still appear between this check and the DDL: that is
   * caught by the `#swap` re-check in report-builder.ts (a deleted column is not published) and by the 0A000/2BP01 handling
   * around the ALTER; the large-table retype's swap re-checks under its own lock (type-backfill.consumer.ts).
   */
  async #reportsUsingColumn(tx: Transaction<DB>, ws: string, meta: TableMeta, column: { id: string; physicalName: string }): Promise<DependentReport[]> {
    return this.ddl.withRole(tx, 'wb_app', () =>
      reportsUsingColumn(tx, ws, column, { schema: meta.schema, rel: this.#relOf(meta.schema, meta.physicalName) }, MAX_REPORTS_LISTED),
    );
  }

  /** `409 in_use_by_report` when a report reads the column (details `reports`, at most 10). */
  async #assertNoLiveReports(tx: Transaction<DB>, ws: string, meta: TableMeta, column: { id: string; physicalName: string }): Promise<void> {
    const reports = await this.#reportsUsingColumn(tx, ws, meta, column);
    if (reports.length > 0) throw new PlatformError('in_use_by_report', 'A report reads this column; change or delete the report first', { reports });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Columns (Task 6): addColumn, updateColumn, reorderColumns; one `withDdl` transaction each, locked on the table.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * POST /v1/tables/:id/columns: `manage_tables`, then refuses `status` (`status_column`, D binds status columns
   * through `addStatusColumn`) and the system types (`system_column`), then `addColumnInTx`.
   */
  async addColumn(ctx: TenantContext, tableId: string, req: AddColumnRequest): Promise<ColumnDTO> {
    // the advisory lock key is the canonical (lowercase) id, as RowWriter's shared lock takes it
    return this.db.withDdl(ctx, tableId.toLowerCase(), async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      if (!COLUMN_TYPES.has(req.type)) throw validationFailed(['type'], 'Unknown column type');
      if (isEngineType(req.type)) throw new PlatformError('status_column', 'Status columns are created by binding a workflow to the table');
      if (isSystemType(req.type)) throw new PlatformError('system_column', `${req.type} is a system column type`);
      return this.addColumnInTx(tx, ctx, tableId, req);
    });
  }

  /**
   * (C7/A-4, for D) Adds the `status` column bound to `workflowId` (no options yet; `syncStatusOptions` sets the
   * states). Runs in the caller's `withDdl` transaction for `tableId`; the caller checks its own permission.
   */
  async addStatusColumn(
    tx: Transaction<DB>,
    ctx: TenantContext,
    tableId: string,
    col: { key: string; label: string },
    workflowId: string,
  ): Promise<ColumnDTO> {
    return this.addColumnInTx(tx, ctx, tableId, { key: col.key, label: col.label, type: 'status' }, { statusWorkflowId: workflowId });
  }

  /**
   * A-internal (not for other tracks): adds one column in the caller's `withDdl` transaction for `tableId` (as
   * `wb_ddl`; no permission check here). Checks the request (`invalid_key`, `invalid_options`, `validation_failed`,
   * `status_column`, `system_column`), the table (unknown or other workspace → `not_found`, archived →
   * `table_archived`), the live key (`duplicate_key`), a link target (same workspace, not archived, else
   * `unknown_table`), `defaultValue` (`validateCell`, else `invalid_values`) and `required` (only on a table without
   * rows, else `constraint_violators`); then inserts the metadata, runs `add column`, the per-type indexes (synchronous;
   * Task 15a moves tables with rows to `build_index` jobs), the choice check, `not null`, the unique index, re-syncs
   * both row triggers (their config lists every live user column) and audits `column.add`.
   */
  async addColumnInTx(
    tx: Transaction<DB>,
    ctx: TenantContext,
    tableId: string,
    req: AddColumnRequest,
    opts: { statusWorkflowId?: string; roles?: ConfigRoles } = {},
  ): Promise<ColumnDTO> {
    const ws = ctx.workspaceId;
    if (!isUuid(tableId)) throw notFound();
    tableId = tableId.toLowerCase(); // canonical id in metadata, audit and the returned DTO
    checkAddColumn(req, opts.statusWorkflowId);
    const columnId = uuidv7();
    let defaultValue: CellValue | null = null;

    await this.ddl.withRole(tx, 'wb_app', async () => {
      await this.#lockLiveTable(tx, ws, tableId);
      const taken = (
        await sql<{ id: string }>`
          select id from public.data_columns
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and key = ${req.key} and deleted_at is null`.execute(tx)
      ).rows[0];
      if (taken) {
        throw new PlatformError('duplicate_key', `A column with key ${req.key} already exists`, { constraint: 'data_columns_key_live', key: req.key });
      }
      if (req.type === 'link') {
        const id = req.linkTableId as string;
        const target = isUuid(id)
          ? (
              await sql<{ id: string }>`
                select id from public.data_tables
                where workspace_id = ${ws}::uuid and id = ${id}::uuid and archived_at is null for key share`.execute(tx)
            ).rows[0]
          : undefined;
        if (!target) throw new PlatformError('unknown_table', 'linkTableId must be a live table of this workspace', { tableId: id });
      }
      // a config table takes no personal, masked or file column and links only to config tables
      await assertConfigColumn(tx, ws, tableId, { key: req.key, type: req.type, linkTableId: req.type === 'link' ? (req.linkTableId as string).toLowerCase() : null }, opts.roles);
    });

    if (req.defaultValue !== undefined && req.defaultValue !== null) {
      if (NO_DEFAULT_TYPES.has(req.type)) {
        throw new PlatformError('invalid_values', 'Invalid default value', { errors: { [req.key]: `A ${req.type} column takes no default value` } });
      }
      const draft: ColumnDTO = {
        id: columnId,
        tableId,
        key: req.key,
        label: req.label,
        type: req.type,
        position: 0,
        required: false,
        unique: false,
        defaultValue: null,
        options: req.options ?? {},
        rules: req.rules ?? {},
        width: null,
        hidden: false,
        isSystem: false,
        linkTableId: null,
        linkOnDelete: null,
        statusWorkflowId: null,
        deletedAt: null,
        indexStatus: 'ready',
        calc: null,
        calcStatus: null,
        calcHiddenOverride: false,
      };
      const r = validateCell(draft, req.defaultValue);
      if (!r.ok) throw new PlatformError('invalid_values', 'Invalid default value', { errors: { [req.key]: r.message } });
      defaultValue = r.value;
    }

    // wb_ddl owns the generated table (RLS does not apply): archived rows count too
    const t = await this.#storedRel(tx, ws, tableId);
    if (req.required) {
      const rows = (await sql<{ id: string }>`select id from ${sql.raw(t)} order by id limit ${VIOLATOR_SAMPLES}`.execute(tx)).rows;
      if (rows.length > 0) {
        throw new PlatformError('constraint_violators', 'Existing rows would have no value; add the column first, fill it, then make it required', {
          violators: rows.map((r) => ({ rowId: r.id, value: null })),
        });
      }
    }

    await this.ddl.withRole(tx, 'wb_app', () =>
      sql`
        insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position, required,
                                         "unique", default_value, options, rules, width, link_table_id, link_on_delete,
                                         status_workflow_id, index_status)
        values (${ws}::uuid, ${columnId}::uuid, ${tableId}::uuid, ${req.key}, ${req.label}, ${req.type}, ${req.key},
                (select coalesce(max(position) + 1, 0) from public.data_columns
                 where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and deleted_at is null),
                ${req.required ?? false}, ${(req.unique ?? false) || req.type === 'code_sequence'},
                ${defaultValue === null ? null : JSON.stringify(defaultValue)}::jsonb,
                ${JSON.stringify(req.options ?? {})}::jsonb, ${JSON.stringify(req.rules ?? {})}::jsonb, ${req.width ?? null},
                ${req.type === 'link' ? (req.linkTableId as string) : null}::uuid,
                ${req.type === 'link' ? (req.linkOnDelete ?? 'set_null') : null},
                ${opts.statusWorkflowId ?? null}::uuid, 'ready')`.execute(tx),
    );

    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    let col = [...meta.columnsByKey.values()].find((c) => c.id === columnId) as PhysicalColumnDTO | undefined;
    if (!col) throw new PlatformError('internal', `column ${columnId} missing after insert`);
    // (Task 15a, Rev 7 H5) synchronous vs. job: an empty table builds its indexes here; a table with rows gets the
    // metadata-only nullable column now and a `build_index` job (index_status 'pending') for its indexes.
    const hasRows = await this.#tableHasRows(tx, t);
    const specs = hasRows ? buildIndexSpecs(meta, col) : [];
    if (req.calc) {
      await this.#saveCalc(tx, ctx, tableId, col, req.calc, hasRows && (await this.#tableHasLiveRows(tx, t)));
      col = (await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws })).column;
    }
    const stmts = [
      ...addColumnSql(meta, col, col.type === 'link' ? await this.#names(tx, ws, col.linkTableId as string) : undefined),
      ...(hasRows ? [] : indexSql(meta, col)),
      ...(SELECT_TYPES.has(col.type) ? optionsCheckSql(meta, col) : []),
      ...(col.required ? requiredSql(meta, col) : []),
      ...(col.unique && !hasRows ? uniqueIndexSql(meta, col) : []),
    ];
    await this.ddl.run(tx, stmts);
    await this.ddl.run(tx, triggersSql(meta));
    await bumpSchemaVersion(tx, tableId);
    const pending = hasRows && (await this.#deferIndexes(tx, ws, tableId, col, specs));
    await writeDdlAudit(tx, ctx, { action: 'column.add', targetType: 'column', targetId: columnId, data: { tableId, key: col.key, type: col.type } });
    return toPublicColumn(pending ? { ...col, indexStatus: 'pending' } : col);
  }

  /**
   * PATCH /v1/columns/:id: label, width, hidden (metadata only; a label never touches DDL). A system column may change
   * `width`/`hidden` only (`system_column`); archived table → `table_archived`. Audits `column.update`.
   */
  async updateColumn(ctx: TenantContext, columnId: string, req: UpdateColumnRequest): Promise<ColumnDTO> {
    const ws = ctx.workspaceId;
    assertInt4(req.width, 'width');
    const tableId = await this.#tableOfColumn(ctx, columnId);
    // (Task 51) the override widens who sees computed values: it takes manage on this table, not only the workspace permission
    if ((req.calcHiddenOverride !== undefined || req.mask !== undefined) && !(await this.access.effectiveAccess(ctx, tableId)).canManage) {
      throw new PlatformError('forbidden', 'Changing who sees a column needs manage access to the table');
    }
    const { column, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      // the override widens who reads computed values, which is what editing column_access does: it takes that permission too
      if (req.calcHiddenOverride !== undefined || req.mask !== undefined) await assertPermission(tx, ws, 'manage_access');
      return this.updateColumnInTx(tx, ctx, columnId, req);
    });
    await runPostCommit(post);
    return column;
  }

  /**
   * `updateColumn` inside the caller's `withDdl` transaction for the column's table: no permission check (the caller has the
   * ones `updateColumn` takes, including manage on the table for a mask or a calc override); `post` is for the caller to run after its commit.
   */
  async updateColumnInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string, req: UpdateColumnRequest, roles?: ConfigRoles): Promise<{ column: ColumnDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    assertInt4(req.width, 'width');
    const tableId = await this.#lockColumnTableInTx(tx, ws, columnId);
    const { column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    if (column.isSystem && req.label !== undefined) throw new PlatformError('system_column', 'System columns keep their label');
    // a mask on a column of a config table would put a masked column in config data
    if (req.mask != null) await this.ddl.withRole(tx, 'wb_app', () => assertConfigColumn(tx, ws, tableId, { key: column.key, type: column.type, masked: true }, roles));
    const fields = (['label', 'width', 'hidden'] as const).filter((f) => req[f] !== undefined);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await this.#lockLiveTable(tx, ws, tableId);
      if (fields.length === 0) return;
      const sets = fields.map((f) => sql`${sql.id(f)} = ${req[f] ?? null}`);
      await sql`
        update public.data_columns set ${sql.join([sql`updated_at = now()`, ...sets])}
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx);
      const changes = Object.fromEntries(fields.map((f) => [f, req[f] ?? null]));
      await writeDdlAudit(tx, ctx, { action: 'column.update', targetType: 'column', targetId: columnId, data: { tableId, changes } });
    });
    // a mask saved together with a calculation would put one on a calculated column
    if (req.mask != null && req.calc != null) {
      throw new PlatformError('mask_not_supported', `Column "${column.key}" can't be masked and calculated in one save.`, { columnId: column.id });
    }
    if (req.mask !== undefined) await this.#setMask(tx, ctx, tableId, column, req.mask);
    // a column that becomes calculated is no longer maskable: its stale format goes (the masked rows are refused at read, see levels.ts)
    if (req.mask === undefined && req.calc != null && column.mask) {
      await this.ddl.withRole(tx, 'wb_app', async () => {
        await sql`update public.data_columns set mask = null, updated_at = now() where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx);
        await writeDdlAudit(tx, ctx, { action: 'column.mask_set', targetType: 'column', targetId: columnId, data: { tableId, columnKey: column.key, before: column.mask, after: null, reason: 'calc' } });
      });
    }
    // an unchanged spec is a no-op on a `ready` column and on a `computing` one (the running chain is the one that fills it, a
    // second would only race it); a `failed` one re-runs the save (retries the backfill)
    const unchanged = req.calc !== undefined && isDeepStrictEqual(normalizeCalc(req.calc), normalizeCalc(column.calc ?? null));
    if (req.calc !== undefined && !(unchanged && (req.calc === null || column.calcStatus === 'ready' || column.calcStatus === 'computing'))) {
      await this.#saveCalc(tx, ctx, tableId, column, req.calc, await this.#tableHasLiveRows(tx, await this.#storedRel(tx, ws, tableId)));
    }
    if (req.calcHiddenOverride !== undefined) {
      // the calc saved above (if any) has already cleared a grant made for the old one; this one is recorded against what the column reads now
      const cur = req.calc === undefined ? column : (await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws })).column;
      if (req.calcHiddenOverride !== cur.calcHiddenOverride || req.calcHiddenOverride) await this.#setCalcOverride(tx, ctx, tableId, cur, req.calcHiddenOverride);
    }
    return { column: toPublicColumn((await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws })).column), post: [] };
  }

  /**
   * (CE-A3) Sets how a column renders where a role sees it masked (`null` = a full mask). Only a stored, non-calculated column of a
   * maskable type has a mask (`mask_not_supported`). The spec is already validated by `MaskSpecSchema` and the baseline check. Audited
   * `column.mask_set`. The caller has checked the permissions (manage_tables, manage_access, manage on the table).
   */
  async #setMask(tx: Transaction<DB>, ctx: TenantContext, tableId: string, column: PhysicalColumnDTO, mask: MaskSpec | null): Promise<void> {
    if (column.isSystem || column.calc || !MASKABLE_TYPES.has(column.type)) {
      throw new PlatformError('mask_not_supported', `Column "${column.key}" can't be masked: only text, number and contact columns that aren't calculated or built in can.`, { columnId: column.id });
    }
    // an email shape or first/last digits make no sense on a number: refused rather than rendering something misleading
    if (mask && (column.type === 'number' || column.type === 'currency') && (mask.kind === 'email' || mask.kind === 'first_last')) {
      throw new PlatformError('mask_not_supported', `Column "${column.key}" is numeric: use a full or last-digits mask.`, { columnId: column.id });
    }
    if (isDeepStrictEqual(mask, column.mask ?? null)) return;
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns set mask = ${mask === null ? null : JSON.stringify(mask)}::jsonb, updated_at = now()
        where workspace_id = ${ctx.workspaceId}::uuid and id = ${column.id}::uuid`.execute(tx);
      await writeDdlAudit(tx, ctx, { action: 'column.mask_set', targetType: 'column', targetId: column.id, data: { tableId, columnKey: column.key, before: column.mask ?? null, after: mask } });
    });
    await bumpSchemaVersion(tx, tableId);
  }

  /**
   * POST /v1/tables/:id/columns/reorder: `position` = index in `ids`, which must be exactly the table's live columns
   * (system columns included), each once, else `422 validation_failed`. Re-syncs the row triggers (their search order
   * follows the positions) and audits `column.reorder`.
   */
  async reorderColumns(ctx: TenantContext, rawTableId: string, ids: string[]): Promise<void> {
    const ws = ctx.workspaceId;
    if (!isUuid(rawTableId)) throw notFound();
    const tableId = rawTableId.toLowerCase();
    await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await this.ddl.withRole(tx, 'wb_app', async () => {
        await this.#lockLiveTable(tx, ws, tableId);
        const current = (
          await sql<{ id: string }>`
            select id from public.data_columns
            where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and deleted_at is null`.execute(tx)
        ).rows.map((r) => r.id);
        const wanted = new Set(ids.map((id) => id.toLowerCase()));
        const exact =
          ids.every(isUuid) && wanted.size === ids.length && ids.length === current.length && current.every((id) => wanted.has(id));
        if (!exact) throw validationFailed(['ids'], 'ids must list every live column of the table exactly once');
        await sql`
          update public.data_columns c set position = v.ord - 1, updated_at = now()
          from unnest(${ids}::uuid[]) with ordinality as v(id, ord)
          where c.workspace_id = ${ws}::uuid and c.table_id = ${tableId}::uuid and c.id = v.id
            and c.position is distinct from v.ord - 1`.execute(tx);
        await writeDdlAudit(tx, ctx, { action: 'column.reorder', targetType: 'table', targetId: tableId, data: { tableId, ids } });
      });
      await this.ddl.run(tx, triggersSql(await this.catalog.load(tx, tableId, { workspaceId: ws })));
    });
  }

  /**
   * DELETE /v1/columns/:id (Task 9): `manage_tables` → 204 (soft). A system column → `system_column`. A column still
   * referenced elsewhere → `409 column_in_use` (details `{usedBy: {kind, id, name}[]}`, `kind` one of `'binding'`
   * (a status column bound in `table_workflows`), `'inflow_sync'` (`upsertKeyColumnId` or a `mapping[].columnId`),
   * `'form'` (a `form_versions.definition` field with `column = key`, on a form of this table) or `'access_scope'`
   * (a `table_access.scopes` entry mentioning `row.<key>`) — nothing is changed. The table's own `titleColumnId` is
   * cleared instead of refused (title is not a "use" in the sense above). Otherwise, under the exclusive lock:
   * cancels a type change in flight (shadow trigger, function, column and `_n` indexes), renames the physical column to
   * its tombstone `d_<id hex>`, sets `physical_name` to that name, `hidden = true, deleted_at = now()`, bumps the
   * schema version, resyncs the row triggers (`TableCatalog` already excludes deleted columns, so the new config simply
   * omits it), takes `ddl_in_progress` through `SwapGuard`, audits `column.delete`, and enqueues
   * `purge_column {tableId, columnId, flagged}` on
   * `wb_maintenance` (`JOBS_PORT`; see common/jobs/jobs.port.ts — the insert is transactional with everything
   * above). The column's key becomes reusable immediately, in the catalogue (`data_columns_key_live` is a partial unique
   * index on `deleted_at is null`) and in the table (the name is renamed away); `purge_column` waits for the replicas
   * to replay the rename, clears `ddl_in_progress` and drops the `d_<hex>` column and its index/check/FK later.
   * Archived table → `table_archived`.
   */
  async deleteColumn(ctx: TenantContext, columnId: string): Promise<void> {
    const ws = ctx.workspaceId;
    const tableId = await this.#tableOfColumn(ctx, columnId);
    const { post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      return this.deleteColumnInTx(tx, ctx, columnId);
    });
    await runPostCommit(post);
  }

  /** `deleteColumn` inside the caller's `withDdl` transaction for the column's table: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  async deleteColumnInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string): Promise<{ post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    const tableId = await this.#lockColumnTableInTx(tx, ws, columnId);
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    if (column.isSystem) throw new PlatformError('system_column', 'System columns cannot be deleted');
    await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));

    const usedBy = await this.ddl.withRole(tx, 'wb_app', () => this.#columnUsedBy(tx, ws, tableId, column));
    // the row key of a config-data table names every row of its file: it cannot go while the table says so
    const isRowKey = (
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql<{ name: string }>`
          select name from public.data_tables
          where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and row_key_column_id = ${columnId}::uuid`.execute(tx),
      )
    ).rows[0];
    if (isRowKey) usedBy.unshift({ kind: 'row_key', id: tableId, name: isRowKey.name });
    // SP-CB-08: a column of a composite / partial key (or its filter) cannot go while the key says so
    for (const k of (
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql<{ id: string; key: string }>`
          select id, key from public.data_table_keys
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and (${columnId}::uuid = any(column_ids) or where_column_id = ${columnId}::uuid) order by key`.execute(tx),
      )
    ).rows) usedBy.push({ kind: 'table_key', id: k.id, name: k.key });
    if (usedBy.length > 0) {
      throw new PlatformError('column_in_use', 'This column is still used elsewhere; remove those uses first', { usedBy });
    }
    await this.#assertNoLiveReports(tx, ws, meta, column); // before the rename below (spec D1)

    // A type change in flight owns a shadow column, its conversion trigger and temporary indexes: the delete cancels it
    // (the trigger fires on writes to the column about to be renamed), and the queued backfill/swap messages find the
    // column deleted and stop (type-backfill.consumer). They go before the rename, under the same exclusive lock.
    const hadShadow = await this.#hasShadow(tx, ws, tableId, columnId);
    const tombstone = deletedColumnName(columnId);
    await this.ddl.run(tx, [
      ...(hadShadow ? [...dropShadowTriggerSql(meta, column), ...dropShadowColumnSql(meta, column)] : []),
      // the tombstone stays until the purge but RowWriter no longer writes it: a NOT NULL / non-empty check on it would
      // fail every insert in the meantime
      ...dropRequiredSql(meta, column),
      `alter table ${this.#relOf(meta.schema, meta.physicalName)} rename column ${quoteIdent(column.physicalName)} to ${quoteIdent(tombstone)}`,
    ]);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_tables set title_column_id = null, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and title_column_id = ${columnId}::uuid`.execute(tx);
      // the key is free from here on: the tombstone name is the column's own d_<hex>
      await sql`
        update public.data_columns
        set physical_name = ${tombstone}, hidden = true, deleted_at = now(), updated_at = now(),
            index_status = case when ${hadShadow} then 'ready' else index_status end
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx);
      if (column.calc) await this.#rules().usages.replaceFor(tx, ws, { kind: 'column', id: columnId }, []);
    });
    await bumpSchemaVersion(tx, tableId);
    await this.ddl.run(tx, triggersSql(await this.catalog.load(tx, tableId, { workspaceId: ws })));
    // The rename is a name change replicas must replay before they serve this table: hold ddl_in_progress (reads go to
    // the primary) until purge_column has seen the replicas pass the commit and clears it. A workspace whose slot is
    // taken by another table's swap goes unflagged: the schema_version guard still stops a stale statement on a replica.
    const flagged = this.swapGuard ? await this.swapGuard.begin(tx, ctx, tableId) : false;
    await writeDdlAudit(tx, ctx, { action: 'column.delete', targetType: 'column', targetId: columnId, data: { tableId, key: column.key } });

    const msg: QueueMessage = {
      workspaceId: ws,
      kind: 'purge_column',
      jobId: uuidv7(),
      idempotencyKey: `purge_column:${columnId}`,
      depth: 0,
      rootRunId: null,
      payload: { tableId, columnId, flagged },
    };
    await this.jobs.enqueue(tx, msg);
    return { post: [] };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Options and constraints (Task 7): one `withDdl` transaction each, locked on the column's table. Violator/in-use
  // reports run as `wb_app` (constraints.ts) before any DDL, in the same transaction, so they see what the DDL sees.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * PUT /v1/columns/:id/options: `manage_tables` → ColumnDTO. Replaces the choices of a `single_select`/`multi_select`
   * column and rewrites its check constraint. System column → `system_column`; a `status` column → `status_column`
   * (states are synced only through `syncStatusOptions`); any other type → `invalid_options`; a bad choice list (as
   * `addColumn`) or removing the column's current `defaultValue` → `invalid_options`; a value still held by a live or
   * archived row and dropped from the new list → `409 options_in_use` (details `{values: {value, count}[]}`, nothing
   * changed). Archived table → `table_archived`. Audits `column.set_options`.
   */
  async setColumnOptions(ctx: TenantContext, columnId: string, req: SetColumnOptionsRequest): Promise<ColumnDTO> {
    const ws = ctx.workspaceId;
    const tableId = await this.#tableOfColumn(ctx, columnId);
    const { column, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      return this.setColumnOptionsInTx(tx, ctx, columnId, req);
    });
    await runPostCommit(post);
    return column;
  }

  /** `setColumnOptions` inside the caller's `withDdl` transaction for the column's table: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  async setColumnOptionsInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string, req: SetColumnOptionsRequest): Promise<{ column: ColumnDTO; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    const tableId = await this.#lockColumnTableInTx(tx, ws, columnId);
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));
    if (column.isSystem) throw new PlatformError('system_column', 'System columns have no options');
    if (column.type === 'status') {
      throw new PlatformError('status_column', 'Status options are set by binding/editing the workflow, not this route');
    }
    if (!SELECT_TYPES.has(column.type)) throw new PlatformError('invalid_options', `A ${column.type} column has no options`, { reason: 'not_a_select' });
    checkChoices(req.choices);
    const values = req.choices.map((c) => c.value);
    const kept =
      column.defaultValue === null
        ? true
        : column.type === 'multi_select'
          ? (column.defaultValue as string[]).every((v) => values.includes(v))
          : values.includes(column.defaultValue as string);
    if (!kept) {
      throw new PlatformError('invalid_options', 'The default value is not one of the new options', {
        reason: 'default_removed',
        value: column.defaultValue,
      });
    }
    const inUse = await optionsInUse(tx, meta, column, values);
    if (inUse.length > 0) throw new PlatformError('options_in_use', 'Some values are still held by rows; remove them first', { values: inUse });

    const updated: PhysicalColumnDTO = { ...column, options: { ...column.options, choices: req.choices } };
    await this.ddl.withRole(tx, 'wb_app', () =>
      sql`
        update public.data_columns set options = ${JSON.stringify(updated.options)}::jsonb, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx),
    );
    await this.ddl.run(tx, optionsCheckSql(meta, updated));
    await writeDdlAudit(tx, ctx, { action: 'column.set_options', targetType: 'column', targetId: columnId, data: { tableId, values } });
    return { column: toPublicColumn(updated), post: [] };
  }

  /**
   * (C7/A-4, for D) Replaces the states of a `status` column and rewrites its check constraint `not valid` (rows
   * already holding a state key that is no longer one keep it; new writes are checked; D's publish moves such rows).
   * No in-use refusal. Runs in the caller's `withDdl` transaction for the column's table; the caller checks its own
   * permission. Not a status column → `invalid_options`.
   */
  async syncStatusOptions(tx: Transaction<DB>, ctx: TenantContext, columnId: string, states: SelectOption[]): Promise<void> {
    const ws = ctx.workspaceId;
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    if (column.type !== 'status') throw new PlatformError('invalid_options', 'syncStatusOptions is only for status columns', { reason: 'not_a_status_column' });
    checkChoices(states);
    const values = states.map((s) => s.value);
    const updated: PhysicalColumnDTO = { ...column, options: { choices: states } };
    await this.ddl.withRole(tx, 'wb_app', () =>
      sql`
        update public.data_columns set options = ${JSON.stringify(updated.options)}::jsonb, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx),
    );
    await this.ddl.run(tx, optionsCheckSql(meta, updated, { notValid: true }));
    await writeDdlAudit(tx, ctx, { action: 'column.sync_status_options', targetType: 'column', targetId: columnId, data: { tableId: column.tableId, values } });
  }

  /** PUT /v1/columns/:id/required: `manage_tables` → ConstraintChangeResult. See `#setConstraint`. */
  async setRequired(ctx: TenantContext, columnId: string, req: SetConstraintRequest): Promise<ConstraintChangeResult> {
    return this.#setConstraint(ctx, columnId, req, 'required');
  }

  /** `setRequired` inside the caller's `withDdl` transaction for the column's table: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  setRequiredInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string, req: SetConstraintRequest, roles?: ConfigRoles): Promise<{ result: ConstraintChangeResult; post: PostCommit[] }> {
    return this.#setConstraintInTx(tx, ctx, columnId, req, 'required', roles);
  }

  /** PUT /v1/columns/:id/unique: `manage_tables` → ConstraintChangeResult. See `#setConstraint`. */
  async setUnique(ctx: TenantContext, columnId: string, req: SetConstraintRequest): Promise<ConstraintChangeResult> {
    return this.#setConstraint(ctx, columnId, req, 'unique');
  }

  /** `setUnique` inside the caller's `withDdl` transaction for the column's table: no permission check; takes the table's DDL advisory lock itself; `post` is for the caller to run after its commit. */
  setUniqueInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string, req: SetConstraintRequest, roles?: ConfigRoles): Promise<{ result: ConstraintChangeResult; post: PostCommit[] }> {
    return this.#setConstraintInTx(tx, ctx, columnId, req, 'unique', roles);
  }

  /**
   * Shared by `setRequired`/`setUnique`: `manage_tables`, system column → `system_column`; turning **on** `required`
   * on a `link` column whose `linkOnDelete` is `set_null` (the default), or `unique` on a `multi_select`/`file`/
   * `status`/`checkbox` column → `invalid_options`. No change from the column's current value → returns without touching the
   * database (`{applied: !dryRun, violators: []}`; running the DDL again would fail — `create unique index` is not
   * idempotent). Otherwise, turning **on**: `requiredViolators`/`uniqueViolators` (≤ 20 samples) run first; `dryRun`
   * always returns `{applied: false, violators}` without writing; violators found and not `dryRun` → `422
   * constraint_violators` (details `{violators}`), nothing changed; else the constraint (or index) is added. Turning
   * **off** never has violators: `not null`/the unique index is dropped. Archived table → `table_archived`. Audits
   * `column.set_required`/`column.set_unique` (`{tableId, value}`).
   */
  async #setConstraint(ctx: TenantContext, columnId: string, req: SetConstraintRequest, kind: 'required' | 'unique'): Promise<ConstraintChangeResult> {
    const ws = ctx.workspaceId;
    const tableId = await this.#tableOfColumn(ctx, columnId);
    const { result, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      return this.#setConstraintInTx(tx, ctx, columnId, req, kind);
    });
    await runPostCommit(post);
    return result;
  }

  async #setConstraintInTx(tx: Transaction<DB>, ctx: TenantContext, columnId: string, req: SetConstraintRequest, kind: 'required' | 'unique', roles?: ConfigRoles): Promise<{ result: ConstraintChangeResult; post: PostCommit[] }> {
    const ws = ctx.workspaceId;
    const tableId = await this.#lockColumnTableInTx(tx, ws, columnId);
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));
    // the row key of a config table stays required and unique: the rows are upserted by it
    if (!req.value && meta.table.rowKeyColumnId === column.id && (await this.ddl.withRole(tx, 'wb_app', () => isConfigTable(tx, ws, tableId, roles)))) {
      throw new PlatformError('invalid_definition', 'The row key of a config table stays required and unique', { reason: 'config_row_key_enforced', columns: [column.key], constraint: kind });
    }
    if (column.isSystem) throw new PlatformError('system_column', `System columns cannot be made ${kind === 'required' ? 'required' : 'unique'}`);
    // a code_sequence column is always unique (a collision must fail loud, never repeat a code) and always filled
    if (!req.value && kind === 'unique' && column.type === 'code_sequence') {
      throw new PlatformError('invalid_options', 'A code_sequence column stays unique', { reason: 'code_sequence_enforced', constraint: kind });
    }
    if (req.value && column.calc) {
      throw new PlatformError('invalid_calc', `A calculated column cannot be ${kind === 'required' ? 'required' : 'unique'}`, {
        problems: [{ level: 'error', code: 'column_constraint', message: 'A calculated column takes no required, unique or default value.' }],
      });
    }
    if (req.value) {
      if (kind === 'required' && column.type === 'photo_checklist') throw photoChecklistRequired();
      if (kind === 'required' && column.type === 'code_sequence') throw codeSequenceRequired();
      if (kind === 'unique' && !canBeUnique(column.type)) {
        throw new PlatformError('invalid_options', `A ${column.type} column cannot be unique`, { reason: 'unique_not_allowed' });
      }
      if (kind === 'required' && column.type === 'link' && (column.linkOnDelete ?? 'set_null') === 'set_null') {
        throw new PlatformError('invalid_options', 'A required link column needs linkOnDelete restrict or cascade', {
          reason: 'link_on_delete_set_null',
        });
      }
    }

    const current = kind === 'required' ? column.required : column.unique;
    if (req.value === current) return { result: { applied: !req.dryRun, violators: [] }, post: [] };

    let violators: Violator[] = [];
    if (req.value) {
      violators = kind === 'required' ? await requiredViolators(tx, meta, column) : await uniqueViolators(tx, meta, column);
      if (violators.length > 0 && !req.dryRun) {
        throw new PlatformError('constraint_violators', `Existing rows would violate the new ${kind} constraint`, { violators });
      }
    }
    if (req.dryRun) return { result: { applied: false, violators }, post: [] };

    await this.ddl.withRole(tx, 'wb_app', () =>
      sql`
        update public.data_columns set ${sql.id(kind)} = ${req.value}, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx),
    );
    // (Task 15a) unique on a table with rows is built by a `build_index` job (pending; RowWriter pre-checks meanwhile)
    const deferUnique = kind === 'unique' && req.value && (await this.#tableHasRows(tx, await this.#storedRel(tx, ws, tableId)));
    const stmts =
      kind === 'required'
        ? req.value
          ? requiredSql(meta, column)
          : dropRequiredSql(meta, column)
        : req.value
          ? deferUnique
            ? []
            : uniqueIndexSql(meta, column)
          : dropUniqueSql(meta, column);
    await this.ddl.run(tx, stmts);
    if (deferUnique) {
      const uniqueCol = { ...column, unique: true };
      await this.#deferIndexes(tx, ws, tableId, uniqueCol, buildIndexSpecs(meta, uniqueCol));
    }
    await writeDdlAudit(tx, ctx, {
      action: kind === 'required' ? 'column.set_required' : 'column.set_unique',
      targetType: 'column',
      targetId: columnId,
      data: { tableId, value: req.value },
    });
    return { result: { applied: true, violators: [] }, post: [] };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Type change (Task 8): in place, one `withDdl` transaction locked on the column's table. `dryRun` and the failure
  // sample run as `wb_app` before any DDL (as Task 7's violator reports), so they see what the DDL would see; applying
  // changes nothing when it refuses. (Task 15b) the first look is a lock-free read transaction; a table above the
  // warn threshold takes the shadow-column path (ddl/type-backfill.consumer.ts) instead of the in-place alter.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * POST /v1/columns/:id/change-type: `manage_tables` → ChangeColumnTypeResult. `rowCount` is the table's live and
   * archived rows (exact `count(*)` for `reltuples <= LIMITS.exactCountMax`, else `reltuples`); `warnings` gains
   * `large_table` above `LIMITS.typeChangeWarnRows` (`TypeChangeConfig.warnRows`); above it (and not `dryRun`) the
   * change is NOT in place: the shadow column `n_<hex>` is added and a `change_type_backfill` job converts and swaps it
   * (Task 15b: warnings `['large_table', 'backfill_queued']`, `failures: []`, the column keeps its old type until the
   * swap; a second change of the column meanwhile → `409 conflict`). The dry run and the failure check run in a plain
   * read transaction, never under the exclusive lock. `failures` samples up to 20 rows whose value is non-null and does
   * not satisfy the conversion matrix's `convertible` (`ddl/type-change.ts`). `dryRun` always returns without
   * writing. Otherwise: failures and `!forceNull` → `422 conversion_failed {failures}`; `forceNull` on a `required`
   * column with failures → `422 constraint_violators` (nothing changed: nulling those cells would itself violate
   * `not null`); else the column's per-type indexes, choice check and unique index are dropped, `alter column …
   * type <pg> using (case when <convertible> then <using> else null end)` runs (a DDL rewrite: it fires no row
   * triggers, so `version`/`updated_at`/`row_history` are untouched), the new type's indexes/check/unique are
   * recreated from `req.options`, the row triggers resync (a column's `isSearchable` can change with its type),
   * `data_columns.type`/`options` update and `column.change_type` is audited. A live `defaultValue` is re-validated
   * against the new type/options (`validateCell`, as `addColumn` does for a fresh one); one that no longer fits (a
   * select value dropped from the new choices, a value out of the new type's range, a type that takes no default at
   * all) is cleared to `null` rather than carried forward stale, and `defaultValueCleared: true` is added to the
   * audit data when that happens (there is no separate endpoint to edit `defaultValue` alone, so refusing the type
   * change instead would leave the column stuck).
   *
   * No conversion between the two types → `422 conversion_failed` ("No conversion from <from> to <to>"); a `status`
   * source or target → `status_column`; a system column, or a system type as the target → `system_column`; the same
   * type → `422 validation_failed` (a no-op is refused rather than silently doing nothing). A target type that
   * cannot be unique (`multi_select`/`file`/`status`/`checkbox`) while the column is currently `unique` → `422 invalid_options`
   * (conservative: the caller drops `unique` first rather than losing it silently — Global Constraints ≤ 20 samples
   * and audit-every-write both favour an explicit, reversible step over a silent one). Archived table →
   * `table_archived`.
   */
  async changeColumnType(ctx: TenantContext, columnId: string, req: ChangeColumnTypeRequest): Promise<ChangeColumnTypeResult> {
    const ws = ctx.workspaceId;
    const tableId = await this.#tableOfColumn(ctx, columnId);

    // (Task 15b) The dry run and the pre-apply failure check read in a plain transaction with NO exclusive lock, so a
    // scan of a 1M-row table never blocks writers; the in-place path and the swap re-check under their own locks.
    const plan = await this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      checkChangeColumnType(req);
      return this.#typeChangePlan(tx, ws, tableId, columnId, req);
    });
    if (req.dryRun) {
      const reports = await this.db.withTenant(ctx, (tx) => this.#reportsUsingColumn(tx, ws, plan.meta, plan.column));
      const ok = plan.failures.length === 0 && plan.calcBreaks.length === 0 && reports.length === 0;
      return {
        ok,
        rowCount: plan.rowCount,
        failures: plan.failures,
        warnings: [...plan.warnings, ...plan.calcBreaks.map((m) => `invalid_calc: ${m}`), ...(reports.length > 0 ? [`in_use_by_report: ${reports.map((r) => r.key).join(', ')}`] : [])],
      };
    }
    this.#assertConvertible(plan.column, req, plan.failures);

    if (plan.rowCount > this.typeCfg.warnRows) return this.#changeTypeShadow(ctx, tableId, columnId, req, plan.rowCount);
    return this.#changeTypeInPlace(ctx, tableId, columnId, req);
  }

  /**
   * The request-level checks and the (lock-free) numbers of a type change, in the caller's transaction: the column, its
   * conversion, `rowCount`, the ≤ 20 failing rows and the warnings. Physical reads run as `wb_app`.
   */
  async #typeChangePlan(tx: Transaction<DB>, ws: string, tableId: string, columnId: string, req: ChangeColumnTypeRequest) {
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    if (column.tableId !== tableId) throw notFound();
    await this.ddl.withRole(tx, 'wb_app', () => this.#assertLiveTable(tx, ws, tableId));

    if (column.isSystem || isSystemType(column.type)) throw new PlatformError('system_column', 'System columns cannot change type');
    if (isEngineType(column.type)) throw new PlatformError('status_column', 'Status columns cannot change type');
    if (req.type === column.type) throw validationFailed(['type'], 'The column already has this type');
    await this.ddl.withRole(tx, 'wb_app', () => assertConfigColumn(tx, ws, tableId, { key: column.key, type: req.type, masked: column.mask != null, linkTableId: req.type === 'link' ? column.linkTableId : null }));
    if (column.unique && !canBeUnique(req.type)) {
      throw new PlatformError('invalid_options', `A ${req.type} column cannot be unique; drop unique before changing type`, {
        reason: 'unique_not_allowed',
      });
    }
    // SP-CB-08: the index of a composite / partial key was built for the old type
    const keyed = await this.ddl.withRole(tx, 'wb_app', () =>
      sql<{ id: string; key: string }>`
        select id, key from public.data_table_keys
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and (${columnId}::uuid = any(column_ids) or where_column_id = ${columnId}::uuid) order by key`.execute(tx),
    );
    if (keyed.rows.length > 0) {
      throw new PlatformError('column_in_use', 'A table key uses this column; delete the key before changing its type', { usedBy: keyed.rows.map((k) => ({ kind: 'table_key', id: k.id, name: k.key })) });
    }

    const conv = conversion(column.type, req.type, { options: req.options?.choices?.map((o) => o.value) });
    if (!conv) throw new PlatformError('conversion_failed', `No conversion from ${column.type} to ${req.type}`, { failures: [] });
    // a dry run reports a broken calc like any other conversion failure; a real change refuses with 422 invalid_calc
    const calcBreaks = await this.ddl.withRole(tx, 'wb_app', () => this.#calcBreaksAfterTypeChange(tx, ws, tableId, column, req.type, !req.dryRun));

    const t = this.#relOf(meta.schema, meta.physicalName);
    const c = quoteIdent(column.physicalName);
    const convertible = conv.convertible(c);
    const usingExpr = conv.using(c);

    const { rowCount, failures } = await this.ddl.withRole(tx, 'wb_app', async () => {
      const { rel, guard } = tableRef(meta);
      const rowCount = await this.#typeChangeRowCount(tx, meta);
      const failRows =
        convertible === 'true'
          ? []
          : (
              await sql<{ id: string; v: unknown }>`
                select id, ${sql.raw(c)} v from ${rel}
                where ${guard} and ${sql.raw(c)} is not null and not (${sql.raw(convertible)})
                order by id limit ${VIOLATOR_SAMPLES}`.execute(tx)
            ).rows;
      return { rowCount, failures: failRows.map((r) => ({ rowId: r.id, value: r.v })) };
    });
    const warnings = rowCount > this.typeCfg.warnRows ? ['large_table'] : [];
    return { meta, column, t, c, convertible, usingExpr, rowCount, failures, warnings, calcBreaks };
  }

  /** Failing rows: `422 conversion_failed` without `forceNull`; `forceNull` on a required column → `422 constraint_violators`. */
  #assertConvertible(column: PhysicalColumnDTO, req: ChangeColumnTypeRequest, failures: { rowId: string; value: unknown }[]): void {
    if (failures.length === 0) return;
    if (!req.forceNull) throw new PlatformError('conversion_failed', `Some rows do not convert from ${column.type} to ${req.type}`, { failures });
    if (column.required) {
      throw new PlatformError('constraint_violators', 'forceNull would leave required rows without a value', { violators: failures });
    }
  }

  /** The table exists in the workspace and is not archived (no lock; `#lockLiveTable` is the locking variant). */
  async #assertLiveTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const t = (
      await sql<{ archived: boolean }>`
        select archived_at is not null archived from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx)
    ).rows[0];
    if (!t) throw notFound();
    if (t.archived) throw new PlatformError('table_archived', 'The table is archived');
  }

  /** Whether the shadow column `n_<hex>` of this column exists (a type change in flight). */
  async #hasShadow(tx: Transaction<DB>, ws: string, tableId: string, columnId: string): Promise<boolean> {
    return (
      (
        await sql`
          select 1 from pg_catalog.pg_attribute
          where attrelid = to_regclass(${await this.#storedRel(tx, ws, tableId)}) and attname = ${shadowColumnName(columnId)} and not attisdropped`.execute(tx)
      ).rows.length > 0
    );
  }

  /** `409 conflict` while a shadow-column type change of this column is in flight (its shadow column exists). */
  async #assertNoShadow(tx: Transaction<DB>, ws: string, tableId: string, columnId: string): Promise<void> {
    const rows = (
      await sql`
        select 1 from pg_catalog.pg_attribute
        where attrelid = to_regclass(${await this.#storedRel(tx, ws, tableId)}) and attname = ${shadowColumnName(columnId)} and not attisdropped`.execute(tx)
    ).rows;
    if (rows.length > 0) throw new PlatformError('conflict', 'A type change of this column is already running', { reason: 'type_change_in_progress' });
  }

  /**
   * (Task 15b) Above the row threshold: the short `withDdl` that adds the shadow column `n_<hex>` (metadata-only), its
   * conversion trigger and the run marker, sets `index_status = 'building'` and enqueues the first `change_type_backfill`
   * message. The column keeps its old type and serves reads and writes unchanged until the swap.
   */
  async #changeTypeShadow(ctx: TenantContext, tableId: string, columnId: string, req: ChangeColumnTypeRequest, rowCount: number): Promise<ChangeColumnTypeResult> {
    const ws = ctx.workspaceId;
    return this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
      if (column.tableId !== tableId) throw notFound();
      await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));
      await this.#assertNoShadow(tx, ws, tableId, columnId);
      // SP-CB-08: a key created after the unlocked plan would lose its index at the swap
      const keyed = await this.ddl.withRole(tx, 'wb_app', () =>
        sql<{ id: string; key: string }>`
          select id, key from public.data_table_keys
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and (${columnId}::uuid = any(column_ids) or where_column_id = ${columnId}::uuid) order by key`.execute(tx),
      );
      if (keyed.rows.length > 0) throw new PlatformError('column_in_use', 'A table key uses this column; delete the key before changing its type', { usedBy: keyed.rows.map((k) => ({ kind: 'table_key', id: k.id, name: k.key })) });
      await this.#assertNoLiveReports(tx, ws, meta, column);
      await this.ddl.withRole(tx, 'wb_app', () => this.#assertCalcsAfterTypeChange(tx, ws, tableId, column, req.type));
      const conv = conversion(column.type, req.type, { options: req.options?.choices?.map((o) => o.value) });
      if (!conv) throw new PlatformError('conversion_failed', `No conversion from ${column.type} to ${req.type}`, { failures: [] });

      const runId = uuidv7();
      await this.ddl.run(tx, [...shadowColumnSql(meta, column, req.type), ...shadowTriggerSql(meta, column, conv), ...shadowMarkerSql(meta, column, runId)]);
      await bumpSchemaVersion(tx, tableId);
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql`
          update public.data_columns set index_status = 'building', updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx),
      );
      const payload: ChangeTypeBackfillPayload = {
        tableId,
        columnId,
        fromType: column.type,
        toType: req.type,
        options: req.options ?? {},
        forceNull: req.forceNull ?? false,
        runId,
        phase: 'backfill',
        afterId: null,
        flagged: false,
        round: 0,
      };
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: CHANGE_TYPE_BACKFILL_KIND,
        jobId: uuidv7(),
        idempotencyKey: `ctb:${runId}:backfill:start`,
        depth: 0,
        rootRunId: null,
        payload,
      });
      return { ok: true, rowCount, failures: [], warnings: ['large_table', 'backfill_queued'] };
    });
  }

  /** The in-place `alter column … type … using` (Task 8), inside `withDdl` under the table's exclusive lock. */
  async #changeTypeInPlace(ctx: TenantContext, tableId: string, columnId: string, req: ChangeColumnTypeRequest): Promise<ChangeColumnTypeResult> {
    const ws = ctx.workspaceId;
    return this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));
      await this.#assertNoShadow(tx, ws, tableId, columnId);
      const { meta, column, t, c, convertible, usingExpr, rowCount, failures, warnings } = await this.#typeChangePlan(tx, ws, tableId, columnId, req);
      this.#assertConvertible(column, req, failures);
      await this.#assertNoLiveReports(tx, ws, meta, column);

      const newOptions = req.options ?? {};
      // A `defaultValue` set for the old type can be meaningless for the new one: re-validated, and cleared (reported
      // on the audit entry) rather than carried forward stale.
      const dflt = defaultAfterTypeChange(column, req.type, newOptions);
      const newDefaultValue = dflt.value;
      const defaultValueCleared = dflt.cleared;
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql`
          update public.data_columns
          set type = ${req.type}, options = ${JSON.stringify(newOptions)}::jsonb,
              default_value = ${newDefaultValue === null ? null : JSON.stringify(newDefaultValue)}::jsonb, updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx),
      );
      const meta2 = await this.catalog.load(tx, tableId, { workspaceId: ws });
      const updated = [...meta2.columnsByKey.values()].find((c2) => c2.id === columnId) as PhysicalColumnDTO | undefined;
      if (!updated) throw new PlatformError('internal', `column ${columnId} missing after type change`);

      const dropStmts = [
        ...(column.unique ? dropUniqueSql(meta, column) : []),
        ...(column.required ? dropRequiredSql(meta, column) : []),
        ...dropIndexesSql(meta, column),
        ...(SELECT_TYPES.has(column.type) ? dropOptionsCheckSql(meta, column) : []),
      ];
      const pgType = physicalOf(req.type).pgType;
      const alterStmt = `alter table ${t} alter column ${c} type ${pgType} using (case when ${convertible} then (${usingExpr}) else null end)`;
      // (Task 15a) the in-place alter rewrites the table; the new type's indexes are then rebuilt online by a job when it has rows
      const hasRows = await this.#tableHasRows(tx, t);
      const recreateStmts = [
        ...(hasRows ? [] : indexSql(meta2, updated)),
        ...(SELECT_TYPES.has(updated.type) ? optionsCheckSql(meta2, updated) : []),
        ...(updated.required ? requiredSql(meta2, updated) : []),
        ...(updated.unique && !hasRows ? uniqueIndexSql(meta2, updated) : []),
      ];
      await this.ddl.run(tx, dropStmts);
      try {
        await this.ddl.run(tx, [alterStmt]);
      } catch (e) {
        // a report's view appeared past the check above (0A000 "cannot alter type of a column used by a view or rule")
        if (isPgError(e) && e.code === '0A000' && /used by a view or rule/i.test(e.message)) {
          throw new PlatformError('in_use_by_report', 'A report reads this column; change or delete the report first');
        }
        throw e;
      }
      await this.ddl.run(tx, recreateStmts);
      await this.ddl.run(tx, triggersSql(meta2));
      await bumpSchemaVersion(tx, tableId);
      // Rows: a job for the NEW type (an older pending build_index of this column carries the old type and turns
      // into a no-op). No rows: everything was rebuilt above, so the column is ready whatever an older job was doing.
      await this.#deferIndexes(tx, ws, tableId, updated, hasRows ? buildIndexSpecs(meta2, updated) : []);

      await writeDdlAudit(tx, ctx, {
        action: 'column.change_type',
        targetType: 'column',
        targetId: columnId,
        data: {
          tableId,
          from: column.type,
          to: req.type,
          forceNull: req.forceNull ?? false,
          ...(defaultValueCleared ? { defaultValueCleared: true } : {}),
        },
      });
      // (Task 50) the stored cells of the calculated columns that read this column (or are it) follow the new type
      const stale = await this.ddl.withRole(tx, 'wb_app', () => calcColumnsAfterRetype(tx, meta2, updated.key, this.#rules().resolver));
      await enqueueRetypeRecompute(tx, this.jobs, ws, tableId, stale);
      return { ok: true, rowCount, failures: [], warnings };
    });
  }

  /** Whether the physical table holds any row (archived included). Runs as the transaction's current role (`wb_ddl`, the table owner). */
  /** Track R's resolver and usages, resolved lazily (RulesModule imports TablesModule). */
  #rules(): { resolver: RuleResolver; usages: RuleUsages } {
    return {
      resolver: this.moduleRef.get(RuleResolver, { strict: false }),
      usages: this.moduleRef.get(RuleUsages, { strict: false }),
    };
  }

  /**
   * (Track R Task 46) Sets or clears the calculated definition of a column in the caller's `withDdl` transaction: validates
   * it (422 `invalid_calc` `{problems}`), writes `calc` and `calc_status` (`computing` on a table with rows, else `ready`),
   * replaces the column's rule usages and, on the first calc or check of the table, adds `_rule_issues`. Backfill is
   * enqueued through `CalcBackfillProducer`. All in the saving transaction, so a failure leaves nothing behind.
   */
  async #saveCalc(tx: Transaction<DB>, ctx: TenantContext, tableId: string, column: PhysicalColumnDTO, calc: CalcSpec | null, hasRows: boolean): Promise<void> {
    const ws = ctx.workspaceId;
    const status = calc === null ? null : hasRows ? 'computing' : 'ready';
    const changed = !isDeepStrictEqual(normalizeCalc(calc), normalizeCalc(column.calc ?? null));
    // (Task 51 re-review, redesign) a change or clear of an existing calc may not raise any role's level on ANY column of the
    // table (the stored cells and the history hold values derived from inputs that role could not read). The levels before
    // are taken now, before the spec write; the ones after, inside the same transaction, once the write (and the override it
    // ends) is in. Adding a calc to a plain column only ever lowers levels, so it needs no comparison.
    const before = column.calc && changed ? await this.#levelsOfTable(tx, ctx, tableId) : null;
    // (final review M) a FIRST fill only when the column never had a calc: no earlier `column.set_calc` audit entry for this column
    // (a set or a clear), read before this save writes its own. After a clear the cells keep their values, so a later calc is a change,
    // not a first fill, and must not write a frozen row's empty cell. A plain column that already holds values and gets its first
    // calc IS a first fill (as before). Any doubt means not first: frozen empty cells are then skipped and marked locked_stale.
    const firstFill = calc !== null && !column.calc && !(await this.#hadCalcBefore(tx, ws, column.id));
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const { resolver, usages } = this.#rules();
      if (calc !== null) {
        // a table key (its columns or its filter column) indexes the stored value; a calculated column is recomputed under it
        const keys = await sql<{ key: string }>`select key from public.data_table_keys where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and (${column.id}::uuid = any(column_ids) or where_column_id = ${column.id}::uuid)`.execute(tx);
        if (keys.rows.length > 0) {
          throw new PlatformError('column_in_use', `Column ${column.key} is used by a table key and cannot be calculated`, { usedBy: keys.rows.map((k) => ({ kind: 'table_key', key: k.key })) });
        }
        const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
        throwIfProblems(await validateCalc(tx, meta, column.key, calc, resolver));
      }
      await sql`
        update public.data_columns
        set calc = ${calc === null ? null : JSON.stringify(calc)}::jsonb, calc_status = ${status}, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${column.id}::uuid`.execute(tx);
      await this.#replaceUsages(usages, tx, ws, { kind: 'column', id: column.id }, calc === null ? [] : calcUsageRefs(calc), 'calculated column');
      await writeDdlAudit(tx, ctx, { action: 'column.set_calc', targetType: 'column', targetId: column.id, data: { tableId, key: column.key, calc } });
      // (H2) a grant belongs to the calc it was made for: any change of the spec, or its removal, ends it
      if (changed && column.calcHiddenOverride) {
        await this.#writeOverride(tx, ctx, tableId, column, { enabled: false, readSet: null, reason: calc === null ? 'calc_cleared' : 'calc_changed' });
      }
    });
    if (calc !== null && changed) await this.#assertReadsOfCalc(tx, ctx, tableId, column.key);
    if (before) await this.#assertNoLevelRises(tx, ctx, tableId, before);
    if (calc !== null) await this.#ensureRuleIssues(tx, ws, tableId);
    if (status === 'computing') await this.calcBackfill.enqueue(tx, { workspaceId: ws, tableId, columnId: column.id, firstFill });
  }

  /** True when an audit entry of a calc set or clear exists for the column (`#saveCalc` writes `column.set_calc` for both). */
  async #hadCalcBefore(tx: Transaction<DB>, ws: string, columnId: string): Promise<boolean> {
    const r = await this.ddl.withRole(tx, 'wb_app', () => sql<{ n: number }>`select 1 as n from public.audit_log where workspace_id = ${ws}::uuid and target_id = ${columnId} and action = 'column.set_calc' limit 1`.execute(tx));
    return r.rows.length > 0;
  }

  /**
   * (Task 51 review H1a) Saving a calc takes read access to every column it reads (mapped, asOf, auto-bound by name): the
   * calculated values would otherwise be a way to read, through the rule, a column the actor cannot see. The refusal is
   * generic: it names nothing the actor cannot see. Run after the new spec is written (the read set is the catalog's), in
   * the saving transaction, so a refusal rolls the save back. Owners and non-user actors read every column.
   */
  async #assertReadsOfCalc(tx: Transaction<DB>, ctx: TenantContext, tableId: string, columnKey: string): Promise<void> {
    const meta = await this.ddl.withRole(tx, 'wb_app', () => this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const col = meta.columnsByKey.get(columnKey);
    if (!col?.calc) return;
    const access = await this.ddl.withRole(tx, 'wb_app', () => this.#accessIn(tx, ctx.actor, tableId));
    for (const k of calcReadSet(col.calc, meta.calcReads?.get(columnKey))) {
      if (isHidden(access.columns, k)) throw new PlatformError('forbidden', 'A calculated column needs read access to every column it reads');
    }
  }

  #accessIn(tx: Transaction<DB>, actor: TenantContext['actor'], tableId: string): Promise<ResolvedAccess> {
    if (!this.access.effectiveAccessIn) throw new PlatformError('internal', 'The access port cannot resolve access inside a transaction');
    return this.access.effectiveAccessIn(tx, actor, tableId);
  }

  /**
   * The effective level of EVERY column of the table, per role SET, as the access resolver gives it now (uncached, inside the
   * transaction), plus the actor's own levels. A user's levels are not a function of their single roles: the resolver takes the
   * highest level over ALL the user's roles first and applies the calculated cap after, and the cap of a union is not the union
   * of the caps. So the sets compared are the ones people actually hold: every member's distinct (base role + role keys) set,
   * the actor's set and each single role (a role nobody holds yet). The raw access inputs load ONCE
   * (`effectiveAccessForActorsIn`) and the pure resolve runs per set. No union is used: it always contains `owner`, and it is not
   * a covering of the subsets anyway. Sets containing `owner` are left out of the comparison: the resolver gives them full access
   * (every column edit, system and status columns read) with no calculated cap, a function of the columns only, so a calc change
   * cannot raise them. Above `levelLimits.maxRoleSets` distinct sets the change is refused (fail closed).
   */
  async #levelsOfTable(tx: Transaction<DB>, ctx: TenantContext, tableId: string): Promise<TableLevels> {
    const roles = new Map<string, Record<string, AccessLevel>>();
    let actor: Record<string, AccessLevel> = {};
    if (!this.access.effectiveAccessForActorsIn) throw new PlatformError('internal', 'The access port cannot resolve access inside a transaction');
    const forActors = this.access.effectiveAccessForActorsIn.bind(this.access);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      const keys = (await sql<{ key: string }>`select key from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)).rows.map((r) => r.key);
      const held = (await sql<{ roles: string[] }>`select distinct (array[role] || coalesce(role_keys, '{}'::text[])) as roles from public.workspace_members where workspace_id = ${ctx.workspaceId}::uuid and status = 'active'`.execute(tx)).rows.map((r) => r.roles);
      const sets = new Map<string, string[]>();
      const add = (rs: readonly string[]): void => {
        const sorted = [...new Set(rs)].sort();
        if (sorted.length > 0 && !sorted.includes('owner')) sets.set(sorted.join('\u0000'), sorted);
      };
      for (const k of keys) add([k]);
      if (ctx.actor.kind === 'user') add(ctx.actor.roles);
      for (const r of held) add(r);
      if (sets.size > levelLimits.maxRoleSets) throw this.#exposesHiddenInputs([]);
      const ids = [...sets.keys()];
      const results = await forActors(tx, [ctx.actor, ...ids.map((id): Actor => ({ kind: 'user', userId: null, roles: sets.get(id)!, attributes: {} }))], tableId);
      actor = { ...results[0]!.columns };
      ids.forEach((id, i) => roles.set(id, { ...results[i + 1]!.columns }));
    });
    return { roles, actor };
  }

  #exposesHiddenInputs(visible: string[]): PlatformError {
    return new PlatformError('invalid_calc', 'This change would make calculated values readable to a role that cannot read the columns they are derived from. Set the access override on the column first (needs manage_access) or change the column access.', {
      problems: [
        {
          level: 'error',
          code: 'calc_exposes_hidden_inputs',
          message: 'Changing or removing this calculated column would raise the access level of a column for some role.',
          ...(visible.length > 0 ? { columns: visible } : {}),
        },
      ],
    });
  }

  /**
   * (Task 51 re-review, redesign) Refuses the whole calc change (the saving transaction rolls back) when it would RAISE any
   * workspace role's level on any column of the table: clearing or changing a calc that a hidden input capped would otherwise
   * hand the role the values (cells, history) derived from it. Nothing is wiped or redacted. The recourse is deliberate: a
   * holder of `manage_access` sets `calcHiddenOverride` first (audited, records the read set) or changes the column access;
   * then the change no longer raises anyone and is allowed. A user's level is the maximum over their roles taken before the calculated cap and the cap of a union is not the
   * union of the caps, so the comparison is per role SET held (see `#levelsOfTable`), not per single role. The error names no hidden column: only columns the
   * actor could already read before the change are listed.
   */
  async #assertNoLevelRises(tx: Transaction<DB>, ctx: TenantContext, tableId: string, before: TableLevels): Promise<void> {
    const after = await this.#levelsOfTable(tx, ctx, tableId);
    const raised = raisedLevels(before.roles, after.roles);
    if (raised.length === 0) return;
    const visible = [...new Set(raised.map((r) => r.key))].filter((k) => isVisible(before.actor, k)).sort();
    throw this.#exposesHiddenInputs(visible);
  }

  /**
   * (Task 51, review M3) Grants or lifts the access override of a calculated column: records, with the audit entry, the calc
   * (rule key, pin, the latest published version) and the read set it was granted for (stored on the column, see
   * `overrideEffective`). The caller has checked the permissions (manage_tables, manage_access, manage on the table).
   */
  async #setCalcOverride(tx: Transaction<DB>, ctx: TenantContext, tableId: string, column: PhysicalColumnDTO, enabled: boolean): Promise<void> {
    if (enabled && !column.calc) throw new PlatformError('validation_failed', 'Only a calculated column has an access override', { columnId: column.id });
    let readSet: string[] | null = null;
    let version: number | null = null;
    const calc = column.calc;
    if (enabled && calc) {
      await this.ddl.withRole(tx, 'wb_app', async () => {
        const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
        readSet = [...calcReadSet(calc, meta.calcReads?.get(column.key))].sort();
        // (CE-A3) an override would hand every role the computed values of a column some role sees masked: refused, the unmask path is the audited one
        const maskedRows = await sql<{ key: string }>`
          select c.key from public.column_access a
          join public.data_columns c on c.workspace_id = a.workspace_id and c.id = a.column_id
          where a.workspace_id = ${ctx.workspaceId}::uuid and a.table_id = ${tableId}::uuid and a.level = 'masked' and c.deleted_at is null`.execute(tx);
        const live = calcCapColumns(meta, meta.table.columns.filter((c) => !c.deletedAt));
        const self = live.find((c) => c.key === column.key);
        if (self && readsMasked(self, new Map(live.map((c) => [c.key, c])), new Set(maskedRows.rows.map((r) => r.key)))) {
          throw new PlatformError('calc_reads_masked', 'This calculation reads a masked column, so its values can only be revealed through an audited unmask.', { columnId: column.id });
        }
        if (calc.rule) {
          const rows = await sql<{ v: number | null }>`
            select max(v.version_no)::int v from public.rule_versions v join public.rules r on r.workspace_id = v.workspace_id and r.id = v.rule_id
            where v.workspace_id = ${ctx.workspaceId}::uuid and v.status = 'published' and r.key = ${calc.rule}`.execute(tx);
          version = rows.rows[0]?.v ?? null;
        }
      });
    }
    await this.ddl.withRole(tx, 'wb_app', () => this.#writeOverride(tx, ctx, tableId, column, { enabled, readSet, reason: 'manager', calcVersion: version }));
  }

  /** Sets `calc_hidden_override` and its read set and audits `column.calc_hidden_override`. Runs as `wb_app`. */
  async #writeOverride(
    tx: Transaction<DB>,
    ctx: TenantContext,
    tableId: string,
    column: PhysicalColumnDTO,
    o: { enabled: boolean; readSet: string[] | null; reason: string; calcVersion?: number | null },
  ): Promise<void> {
    await sql`
      update public.data_columns
      set calc_hidden_override = ${o.enabled}, calc_override_reads = ${o.readSet === null ? null : sql`${o.readSet}::text[]`}, updated_at = now()
      where workspace_id = ${ctx.workspaceId}::uuid and id = ${column.id}::uuid`.execute(tx);
    await writeDdlAudit(tx, ctx, {
      action: 'column.calc_hidden_override',
      targetType: 'column',
      targetId: column.id,
      data: {
        tableId,
        columnKey: column.key,
        enabled: o.enabled,
        reason: o.reason,
        ...(o.enabled ? { calcKey: column.calc?.rule ?? null, calcPin: column.calc?.pin ?? null, calcVersion: o.calcVersion ?? null, readSet: o.readSet } : {}),
      },
    });
  }

  /** Adds `_rule_issues` (and bumps the schema version) unless the table has it: `add column if not exists` takes ACCESS EXCLUSIVE even when it does nothing. */
  async #ensureRuleIssues(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const has = (
      await sql`
        select 1 from pg_catalog.pg_attribute
        where attrelid = to_regclass(${await this.#storedRel(tx, ws, tableId)}) and attname = '_rule_issues' and not attisdropped`.execute(tx)
    ).rows;
    if (has.length === 0) {
      await this.ddl.run(tx, ruleIssuesColumnSql(await this.#names(tx, ws, tableId)));
      await bumpSchemaVersion(tx, tableId); // a new column a query can name
    }
  }

  /**
   * A usage write that the rules module refuses (unknown or archived rule, too many calls) is the same 422 `invalid_calc`
   * the validation gives, not an `invalid_definition` of a rule.
   */
  async #replaceUsages(usages: RuleUsages, tx: Transaction<DB>, ws: string, consumer: { kind: 'column' | 'row_check'; id: string }, refs: ReturnType<typeof calcUsageRefs>, what: string): Promise<void> {
    try {
      await usages.replaceFor(tx, ws, consumer, refs);
    } catch (e) {
      if (!(e instanceof PlatformError) || e.code !== 'invalid_definition') throw e;
      const d = (e.details ?? {}) as { path?: string; reason?: string };
      const problem: Problem = { level: 'error', code: d.reason === 'archived' ? 'archived_rule' : 'unknown_rule', message: e.message, ...(d.path !== undefined ? { path: d.path } : {}) };
      throw new PlatformError('invalid_calc', `The ${what} is not valid: ${e.message}`, { problems: [problem] });
    }
  }

  /**
   * The problems a type change introduces in the calculated columns and row checks that read the column (and in the column
   * itself when calculated): validation against the old type vs the new one, so only NEW problems count. With `refuse`,
   * any → 422 `invalid_calc`; otherwise the messages are returned (a dry run).
   */
  async #calcBreaksAfterTypeChange(tx: Transaction<DB>, ws: string, tableId: string, column: PhysicalColumnDTO, newType: ColumnDTO['type'], refuse: boolean): Promise<string[]> {
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    const { calc, check } = await retypeProblems(tx, meta, column, newType, this.#rules().resolver);
    if (refuse) {
      throwIfProblems(calc);
      throwIfProblems(check, 'row check');
    }
    return [...calc, ...check].map((p) => p.message);
  }

  async #assertCalcsAfterTypeChange(tx: Transaction<DB>, ws: string, tableId: string, column: PhysicalColumnDTO, newType: ColumnDTO['type']): Promise<void> {
    await this.#calcBreaksAfterTypeChange(tx, ws, tableId, column, newType, true);
  }

  /** (Track R Task 46) Validates a table's row checks and replaces the table's `row_check` usages; runs as `wb_app`. */
  async #saveChecks(tx: Transaction<DB>, ws: string, tableId: string, checks: NonNullable<AlterTableRequest['checks']>): Promise<void> {
    const { resolver, usages } = this.#rules();
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    throwIfProblems(await validateChecks(tx, meta, checks, resolver), 'row check');
    await this.#replaceUsages(usages, tx, ws, { kind: 'row_check', id: tableId }, checkUsageRefs(checks), 'row check');
  }

  /** `"schema"."table"` quoted from stored names. */
  #relOf(schema: string, table: string): string {
    return `${quoteIdent(schema)}.${quoteIdent(table)}`;
  }

  /** The table's stored `schema.name` (`data_tables.physical_name`, the workspace schema), quoted; for DDL and catalog statements. */
  async #storedRel(tx: Transaction<DB>, ws: string, tableId: string): Promise<string> {
    const n = await this.#names(tx, ws, tableId);
    return this.#relOf(n.schema, n.physicalName);
  }

  /** The table's stored names (id, workspace schema, `physical_name`), read as `wb_app`; the input of the DDL builders. */
  async #names(tx: Transaction<DB>, ws: string, tableId: string): Promise<{ id: string; schema: string; physicalName: string }> {
    return this.ddl.withRole(tx, 'wb_app', async () => {
      const row = (
        await sql<{ physical_name: string }>`select physical_name from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx)
      ).rows[0];
      if (!row) throw notFound();
      return { id: tableId, schema: await WorkspaceSchemas.of(tx, ws), physicalName: row.physical_name };
    });
  }

  /** A calculated column has something to fill only on a live row: archived rows get theirs when they are restored. */
  async #tableHasLiveRows(tx: Transaction<DB>, qualified: string): Promise<boolean> {
    return (await sql<{ e: boolean }>`select exists (select 1 from ${sql.raw(qualified)} where archived_at is null) e`.execute(tx)).rows[0].e;
  }

  async #tableHasRows(tx: Transaction<DB>, qualified: string): Promise<boolean> {
    return (await sql<{ e: boolean }>`select exists (select 1 from ${sql.raw(qualified)}) e`.execute(tx)).rows[0].e;
  }

  /**
   * Sets `index_status = 'pending'` and enqueues `build_index {tableId, columnId, indexes}` (`wb_maintenance`; idempotency
   * key `build_index:<columnId>:<statusVersion>`, the version being the number of builds this column has queued so far,
   * so a later rebuild after a failure is a new job while a repeated enqueue of the same state is not). The payload
   * carries the column `type`, which makes an older job of this column a no-op after a type change. No specs (nothing
   * left to build: a type without indexes, or everything built in the caller's transaction) sets the column `ready`.
   * Returns whether a job was queued. Caller holds the table's exclusive lock.
   */
  async #deferIndexes(tx: Transaction<DB>, ws: string, tableId: string, col: PhysicalColumnDTO, indexes: IndexSpec[]): Promise<boolean> {
    const columnId = col.id;
    if (indexes.length === 0) {
      await this.ddl.withRole(tx, 'wb_app', () =>
        sql`
          update public.data_columns set index_status = 'ready', updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${columnId}::uuid and index_status <> 'ready'`.execute(tx),
      );
      return false;
    }
    const version = await this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns set index_status = 'pending', updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx);
      return Number(
        (
          await sql<{ n: string }>`
            select count(*) n from public.jobs
            where workspace_id = ${ws}::uuid and kind = ${BUILD_INDEX_KIND} and payload ->> 'columnId' = ${columnId}`.execute(tx)
        ).rows[0].n,
      );
    });
    const payload: BuildIndexPayload = { tableId, columnId, type: col.type, indexes };
    await this.jobs.enqueue(tx, {
      workspaceId: ws,
      kind: BUILD_INDEX_KIND,
      jobId: uuidv7(),
      idempotencyKey: `build_index:${columnId}:${version}`,
      depth: 0,
      rootRunId: null,
      payload,
    });
    return true;
  }

  /**
   * `rowCount` for `changeColumnType`: exact `count(*)` (live and archived rows) while `reltuples <=
   * LIMITS.exactCountMax`, else `reltuples` (rounded). A never-analyzed table (`reltuples = -1`) takes the exact
   * branch. Runs as the caller's current role (the caller wraps this in `wb_app`).
   */
  async #typeChangeRowCount(tx: Transaction<DB>, meta: TableMeta): Promise<number> {
    const { rel, guard } = tableRef(meta);
    const reltuples = (
      await sql<{ r: number | null }>`
        select c.reltuples::float8 r from pg_catalog.pg_class c
        where c.oid = to_regclass(${this.#relOf(meta.schema, meta.physicalName)})`.execute(tx)
    ).rows[0]?.r ?? null;
    if (reltuples !== null && reltuples > LIMITS.exactCountMax) return Math.round(reltuples);
    const n = (await sql<{ n: string }>`select count(*) n from ${rel} where ${guard}`.execute(tx)).rows[0].n;
    return Number(n);
  }

  /** The table of a live column in the caller's workspace (the `withDdl` lock key); unknown or deleted → `not_found`. */
  async #tableOfColumn(ctx: TenantContext, columnId: string): Promise<string> {
    if (!isUuid(columnId)) throw notFound();
    const row = await this.db.withTenant(ctx, async (tx) =>
      (
        await sql<{ table_id: string }>`
          select table_id from public.data_columns
          where workspace_id = ${ctx.workspaceId}::uuid and id = ${columnId}::uuid and deleted_at is null`.execute(tx)
      ).rows[0],
    );
    if (!row) throw notFound();
    return row.table_id;
  }

  /**
   * The per-table DDL lock `DbService.withDdl` takes for its own lock key (`pg_advisory_xact_lock(hashtextextended(id, 0))`), taken
   * again by every table `…InTx` helper on the table it works on: re-entrant in the same transaction, so a no-op on the public paths,
   * and a caller that composes several tables in one `withDdl` holds each table's lock, not only its key's.
   */
  async lockTableInTx(tx: Transaction<DB>, tableId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${tableId.toLowerCase()}::text, 0))`.execute(tx);
  }

  /**
   * Locks the table a column belongs to and returns its id. The column helpers load the column (its meta and physical name) only
   * AFTER this lock, so a concurrent drop or rename on the table has committed or is waited out: a column deleted meanwhile is `not_found`.
   */
  async #lockColumnTableInTx(tx: Transaction<DB>, ws: string, columnId: string): Promise<string> {
    const row = await this.ddl.withRole(tx, 'wb_app', async () =>
      (await sql<{ tableId: string }>`select table_id as "tableId" from public.data_columns where workspace_id = ${ws}::uuid and id = ${columnId}::uuid and deleted_at is null`.execute(tx)).rows[0],
    );
    if (!row) throw notFound();
    await this.lockTableInTx(tx, row.tableId);
    return row.tableId;
  }

  /** `select … for update` of the table in `ws` (as the caller's role): unknown → `not_found`, archived → `table_archived`. */
  async #lockLiveTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const t = (
      await sql<{ archived: boolean }>`
        select archived_at is not null archived from public.data_tables
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid for update`.execute(tx)
    ).rows[0];
    if (!t) throw notFound();
    if (t.archived) throw new PlatformError('table_archived', 'The table is archived');
  }

  /** `select … for update` of the table in `ws`: unknown → `not_found`, not archived → `409 table_not_archived` (`purgeTable`). */
  async #lockArchivedTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const t = (
      await sql<{ archived: boolean }>`
        select archived_at is not null archived from public.data_tables
        where workspace_id = ${ws}::uuid and id = ${tableId}::uuid for update`.execute(tx)
    ).rows[0];
    if (!t) throw notFound();
    if (!t.archived) throw new PlatformError('table_not_archived', 'Archive the table before purging it');
  }

  /**
   * `deleteColumn`'s in-use report (as `wb_app`): a status binding in `table_workflows`, an Inflow sync's
   * `upsert_key_column_id`/`mapping[].columnId`, a form field (any nesting depth, via a recursive jsonpath) whose
   * `column` is this column's key, or a `table_access` scope mentioning `row.<key>` as a plain substring.
   */
  async #columnUsedBy(tx: Transaction<DB>, ws: string, tableId: string, column: PhysicalColumnDTO): Promise<ColumnUsedBy[]> {
    const out: ColumnUsedBy[] = [];
    const bindings = (
      await sql<{ id: string; name: string }>`
        select w.id, w.name from public.table_workflows tw
        join public.workflows w on w.workspace_id = tw.workspace_id and w.id = tw.workflow_id
        where tw.workspace_id = ${ws}::uuid and tw.status_column_id = ${column.id}::uuid`.execute(tx)
    ).rows;
    out.push(...bindings.map((b) => ({ kind: 'binding' as const, id: b.id, name: b.name })));

    const syncs = (
      await sql<{ id: string; name: string }>`
        select id, name from public.inflow_syncs
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid
          and (upsert_key_column_id = ${column.id}::uuid
               or exists (select 1 from jsonb_array_elements(mapping) e where e ->> 'columnId' = ${column.id}))`.execute(tx)
    ).rows;
    out.push(...syncs.map((s) => ({ kind: 'inflow_sync' as const, id: s.id, name: s.name })));

    const forms = (
      await sql<{ id: string; name: string }>`
        select distinct f.id, f.name from public.forms f
        join public.form_versions fv on fv.workspace_id = f.workspace_id and fv.form_id = f.id
        where f.workspace_id = ${ws}::uuid and f.table_id = ${tableId}::uuid
          and jsonb_path_exists(fv.definition, '$.**.column ? (@ == $k)', jsonb_build_object('k', ${column.key}::text))`.execute(tx)
    ).rows;
    out.push(...forms.map((f) => ({ kind: 'form' as const, id: f.id, name: f.name })));

    const scopes = (
      await sql<{ id: string; role_key: string }>`
        select id, role_key from public.table_access
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid
          and strpos(scopes::text, ${`row.${column.key}`}) > 0`.execute(tx)
    ).rows;
    out.push(...scopes.map((s) => ({ kind: 'access_scope' as const, id: s.id, name: s.role_key })));

    // the hub scope of a transition of a workflow bound to this table: a column it reads must stay (a deleted one reads as missing, which refuses everyone)
    const hubScopes = (
      await sql<{ id: string; name: string }>`
        select t.id, w.name || '.' || t.key as name from public.transitions t
        join public.workflow_versions wv on wv.workspace_id = t.workspace_id and wv.id = t.version_id
        join public.workflows w on w.workspace_id = wv.workspace_id and w.id = wv.workflow_id
        join public.table_workflows tw on tw.workspace_id = wv.workspace_id and tw.workflow_id = wv.workflow_id
        where t.workspace_id = ${ws}::uuid and tw.table_id = ${tableId}::uuid and t.hub_scope is not null
          and (strpos(t.hub_scope::text, ${`"row.${column.key}"`}) > 0 or strpos(t.hub_scope::text, ${`"row.${column.key}.`}) > 0)`.execute(tx)
    ).rows;
    out.push(...hubScopes.map((h) => ({ kind: 'hub_scope' as const, id: h.id, name: h.name })));

    // calculated columns and row checks that read it (mapped, same-name auto-mapped, asOf, a check's named columns)
    const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
    const readers = await readersOf(tx, meta, column.key, this.#rules().resolver);
    // a reader that names the column nowhere (no mapping, no asOf, not in a check's `columns`) found it by same-name auto-mapping
    const explicit = (inputs: unknown): boolean => namesColumn(inputs, column.key);
    const auto = (named: boolean, label: string): string => (named ? label : `${label} (auto-mapped by name)`);
    out.push(...readers.calcs.map((c) => ({ kind: 'calc' as const, id: c.id, name: auto(explicit(c.calc?.inputs) || c.calc?.asOf?.column === column.key, c.label) })));
    out.push(...readers.checks.map((c) => ({ kind: 'row_check' as const, id: tableId, name: auto(explicit(c.inputs) || c.columns.includes(column.key), c.label) })));

    return out;
  }

  /** Modules of the workspace (or the one module `only`) with their visible, live table summaries. */
  async #modules(ctx: TenantContext, only: string | null): Promise<ModuleDTO[]> {
    const ws = ctx.workspaceId;
    const onlyModule = only === null ? sql`true` : sql`id = ${only}::uuid`;
    const onlyTables = only === null ? sql`true` : sql`t.module_id = ${only}::uuid`;
    const { modules, tables } = await this.db.withTenant(ctx, async (tx) => {
      const schema = await WorkspaceSchemas.of(tx, ws);
      return {
        modules: (
          await sql<ModuleRow>`
            select ${MODULE_COLS} from public.modules
            where workspace_id = ${ws}::uuid and ${onlyModule}
            order by position, id`.execute(tx)
        ).rows,
        tables: (
          await sql<TableSummaryRow>`
            select t.id, t.module_id, t.key, t.name, t.icon, t.color, t.position, t.physical_name, t.schema_version, c.reltuples
            from public.data_tables t
            left join pg_catalog.pg_class c on c.oid = to_regclass(quote_ident(${schema}) || '.' || quote_ident(t.physical_name))
            where t.workspace_id = ${ws}::uuid and t.archived_at is null and ${onlyTables}
            order by t.position, t.id`.execute(tx)
        ).rows,
      };
    });

    const visible = await this.#viewable(ctx, tables);
    const estimates = await this.#rowCountEstimates(ctx, visible);
    const byModule = new Map<string, TableSummaryDTO[]>();
    for (const t of visible) {
      const list = byModule.get(t.module_id) ?? [];
      list.push({
        id: t.id,
        moduleId: t.module_id,
        key: t.key,
        name: t.name,
        icon: t.icon,
        color: t.color,
        position: t.position,
        rowCountEstimate: estimates.get(t.id) ?? 0,
      });
      byModule.set(t.module_id, list);
    }
    return modules.map((m) => toModuleDTO(m, byModule.get(m.id) ?? []));
  }

  /**
   * The tables whose ROW_ACCESS actions include `view`; a table gone meanwhile (`not_found`) is left out. The port
   * opens one transaction per call, so at most `VIEW_CHECK_CONCURRENCY` run at once (one list must not take the pool).
   */
  async #viewable(ctx: TenantContext, tables: TableSummaryRow[]): Promise<TableSummaryRow[]> {
    const canView = new Array<boolean>(tables.length).fill(false);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < tables.length) {
        const i = next++;
        try {
          canView[i] = (await this.access.effectiveAccess(ctx, tables[i].id)).actions.includes('view');
        } catch (err) {
          if (!(err instanceof PlatformError && err.code === 'not_found')) throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(VIEW_CHECK_CONCURRENCY, tables.length) }, worker));
    return tables.filter((_, i) => canView[i]);
  }

  /**
   * `TableSummaryDTO.rowCountEstimate`: `greatest(pg_class.reltuples, 0)` of the physical table, or the live-row
   * count while `reltuples < 0` (never vacuumed/analyzed).
   */
  async #rowCountEstimates(ctx: TenantContext, tables: TableSummaryRow[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const exact: TableSummaryRow[] = [];
    for (const t of tables) {
      if (t.reltuples === null) out.set(t.id, 0);
      else if (t.reltuples < 0) exact.push(t);
      else out.set(t.id, Math.round(t.reltuples));
    }
    if (exact.length) {
      await this.db.withTenant(ctx, async (tx) => {
        const schema = await WorkspaceSchemas.of(tx, ctx.workspaceId);
        for (const t of exact) {
          // the name and version are re-read in THIS transaction: a DDL since the list read must not turn a GET into a 409
          const cur = (
            await sql<{ physical_name: string; schema_version: string }>`
              select physical_name, schema_version from public.data_tables
              where workspace_id = ${ctx.workspaceId}::uuid and id = ${t.id}::uuid and archived_at is null`.execute(tx)
          ).rows[0];
          if (!cur) continue; // gone meanwhile
          const { rel, guard } = tableRef({ id: t.id, schema, physicalName: cur.physical_name, schemaVersion: Number(cur.schema_version) });
          const n = (await sql<{ n: string }>`select count(*) n from ${rel} where ${guard}`.execute(tx)).rows[0].n;
          out.set(t.id, Number(n));
        }
      });
    }
    return out;
  }
}
