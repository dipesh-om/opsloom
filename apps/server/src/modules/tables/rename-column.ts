import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { COLUMN_KEY_RE, uuidv7, type PermissionKey, type RenameColumnResult } from '@wb/types';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import { notFound, PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { recordRename } from '../config/rename-journal';
import { EngineService, GraphRepo, lockWorkflowVersions } from '../engine/engine.service';
import { FormsService } from '../forms/forms.service';
import { RuleResolver } from '../rules/rule-resolver';
import { declsOf, readersOf } from './calc/calc-spec';
import { triggersSql } from './ddl/ddl-builder';
import { DdlExecutor } from './ddl/ddl-executor';
import { assertPhysicalKey, matviewRelSql, quoteIdent, shadowColumnName } from './ddl/physical';
import { bumpSchemaVersion } from './ddl/schema-version';
import { writeDdlAudit } from './ddl-audit';
import { assertPermission, hasPermission } from './permission';
import { reportsUsingColumn } from './report-dependents';
import {
  rewriteFormDefinition,
  rewriteEffects,
  rewriteEmitterTarget,
  rewriteFilterItems,
  rewriteInvoker,
  rewriteLayoutColumns,
  rewriteLinkedRefs,
  rewriteMappingTargets,
  rewriteOwnSettings,
  rewriteReader,
  rewriteRelatedViewFilters,
  rewriteRowRefs,
  rewriteSorts,
  rewriteTransforms,
} from './rename-rewrite';
import { TableCatalog, type PhysicalColumnDTO } from './table-catalog';
import { TablesService } from './tables.service';

type Tx = Transaction<DB>;
type Json = unknown;
const MAX_DEPENDENT_REPORTS = 100;
/** Workflow version statuses that are frozen but may still carry an open run (it keeps executing on its own version); the rename treats them alike. */
const RETIRED_LIKE_ARCHIVED = ['archived', 'retired'] as const;
const json = (v: Json): string | null => (v === null || v === undefined ? null : JSON.stringify(v));

/** A reason the rename cannot go ahead; a dry run lists the labels, the real call refuses with the first reason. */
interface Block {
  reason: 'draft_in_progress' | 'open_runs' | 'module_scope_shared' | 'recompute_queued';
  /** `kind:key` (names only). */
  label: string;
  /** What the refusal names: a workflow key, a role key or a column key. */
  name: string;
}

interface Plan {
  /** `kind:key` of what the rename touches (names only, never a value). */
  dependents: string[];
  /** Writes of the catalogue, in order: they run right after the physical rename. */
  meta: (() => Promise<void>)[];
  /** Forms: need the catalogue renamed first. */
  forms: (() => Promise<void>)[];
  /** Workflows: published versions are replaced by a new published version. */
  workflows: (() => Promise<void>)[];
  blocks: Block[];
  /** The problems of the first form whose replacement would be refused (422); raised after the rights check, so a caller who may not touch forms learns nothing of them. */
  formProblems: unknown[] | null;
  /** What the writes need beyond `manage_tables`: forms and workflows are versioned and published on the caller's behalf. */
  needs: Set<PermissionKey>;
  /** Post-commit work of the publishes of THIS rename (the status column sync). Local to one call: a `withDdl` retry builds a new plan. */
  post: PostCommit[];
}

/** What every planner of one rename shares. */
interface Ctx {
  tx: Tx;
  ctx: TenantContext;
  ws: string;
  tableId: string;
  tableKey: string;
  columnId: string;
  /** Row locks of the plan's reads: `for update` for the real call, `for share` for a dry run (it writes nothing, so it must not queue every writer of the workspace). */
  lock: RawBuilder<unknown>;
  /** A dry run: the workflow version locks are `for share` (see `lockWorkflowVersions`). */
  dryRun: boolean;
  lockOf: (alias: string) => RawBuilder<unknown>;
  from: string;
  to: string;
  plan: Plan;
  dep: (kind: string, key: string) => void;
  /** A condition or scope of a table's rows: `row.<from>` when it is the renamed table, `row.<link>.<from>` through its links to it. */
  rw: <T>(owner: string, v: T) => T;
  /** The link columns that point at the renamed table, by the table they sit in (a bound link field of a form reads its target from the column). */
  links: ReadonlyMap<string, string[]>;
}

/**
 * Renames a column's key (Task 14). The physical column follows the key, and every stored reference to the key is rewritten in the
 * same transaction: calc specs, row checks, views, table settings, access scopes, forms (draft in place, published through a new
 * published version) and workflows (a draft in place, a published version through a new published one). Report definitions and
 * Inflow syncs name columns by id, so they need no rewrite and are listed as dependents only.
 */
@Injectable()
export class ColumnRenameService {
  constructor(
    private readonly ddl: DdlExecutor,
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly tables: TablesService,
    private readonly moduleRef: ModuleRef,
  ) {}

  // Resolved lazily: Tables <- EngineCore, Rules and Forms import this module (the pattern TablesService uses for AccessService).
  #engine = (): EngineService => this.moduleRef.get(EngineService, { strict: false });
  #graph = (): GraphRepo => this.moduleRef.get(GraphRepo, { strict: false });
  #resolver = (): RuleResolver => this.moduleRef.get(RuleResolver, { strict: false });
  #forms = (): FormsService => this.moduleRef.get(FormsService, { strict: false });

  /** POST /v1/columns/:id/rename: `manage_tables`, plus what the rewritten forms and workflows need; a dry run needs the same (it names what depends on the column). */
  async rename(ctx: TenantContext, columnId: string, req: { key: string; dryRun?: boolean }): Promise<RenameColumnResult> {
    const tableId = await this.#tableOfColumn(ctx, columnId);
    const { out, post } = await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      const r = await this.renameColumnInTx(tx, ctx, columnId, req.key, req.dryRun ?? false);
      return { out: r, post: r.post };
    });
    await runPostCommit(post);
    return { id: columnId, key: req.key, previousKey: out.previousKey, dryRun: req.dryRun ?? false, dependents: out.dependents, ...(out.blockers.length > 0 ? { blockers: out.blockers } : {}) };
  }

  /**
   * `rename` inside the caller's `withDdl` transaction for the column's table: no `manage_tables` check; takes the table's lock itself.
   * It does check what the forms and workflows it rewrites need (`manage_forms`, `design_workflows`, `publish_workflows`, and `ledger_post`
   * through the publish), because it publishes their versions as the caller. `dryRun` returns the dependents and the blockers and writes
   * nothing; the real call refuses (409) when there is a blocker. `post` is for the caller to run after its commit, and belongs to this
   * call only (a retry of the transaction makes a new one).
   */
  async renameColumnInTx(
    tx: Tx,
    ctx: TenantContext,
    columnId: string,
    toKey: string,
    dryRun: boolean,
  ): Promise<{ dependents: string[]; blockers: string[]; post: PostCommit[]; previousKey: string }> {
    const ws = ctx.workspaceId;
    const tableId = await this.#lockColumnTable(tx, ws, columnId);
    const { meta, column } = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
    if (column.isSystem) throw new PlatformError('system_column', 'System columns cannot be renamed');
    // workflow conditions read it as row._status.<key>, and its options belong to the bound workflow
    if (column.type === 'status') throw new PlatformError('status_column', 'A status column cannot be renamed: workflows read it by key');
    const from = column.key;
    if (!COLUMN_KEY_RE.test(toKey)) throw this.#invalid('The key must start with a letter and use a-z, 0-9 and _ (63 characters at most)');
    if (toKey === from) throw this.#invalid('That is already the column key');
    assertPhysicalKey('column', toKey);
    await this.ddl.withRole(tx, 'wb_app', () => this.#lockLiveTable(tx, ws, tableId));
    if (await this.#hasShadow(tx, meta, column)) throw new PlatformError('conflict', 'A type change of this column is running', { reason: 'type_change_in_progress' });
    const taken = await this.ddl.withRole(tx, 'wb_app', async () =>
      (await sql`select 1 from public.data_columns where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and key = ${toKey} and deleted_at is null`.execute(tx)).rows.length > 0,
    );
    if (taken) throw new PlatformError('duplicate_key', `A column with key ${toKey} already exists`, { constraint: 'data_columns_key_live', key: toKey });

    const plan = await this.ddl.withRole(tx, 'wb_app', () => this.#plan(tx, ctx, tableId, meta, column, from, toKey, dryRun));
    // rights first: a caller who may not rewrite these learns nothing of what is blocking
    for (const perm of ['manage_forms', 'design_workflows', 'publish_workflows', 'ledger_post'] as const) {
      if (plan.needs.has(perm) && !(await hasPermission(tx, ws, perm))) throw new PlatformError('missing_permission', `Missing permission ${perm}`, { permission: perm });
    }
    if (plan.formProblems) throw new PlatformError('invalid_definition', 'The form has problems that block publishing', { problems: plan.formProblems });
    const blockers = plan.blocks.map((b) => b.label);
    if (dryRun) return { dependents: plan.dependents, blockers, post: [], previousKey: from };
    if (plan.blocks.length > 0) throw this.#refusal(plan.blocks);

    await this.ddl.run(tx, [`alter table ${matviewRelSql(meta)} rename column ${quoteIdent(column.physicalName)} to ${quoteIdent(toKey)}`]);
    await this.ddl.withRole(tx, 'wb_app', async () => {
      await sql`
        update public.data_columns set key = ${toKey}, physical_name = ${toKey}, updated_at = now()
        where workspace_id = ${ws}::uuid and id = ${columnId}::uuid`.execute(tx);
      for (const step of plan.meta) await step();
    });
    await bumpSchemaVersion(tx, tableId);
    await this.ddl.run(tx, triggersSql(await this.catalog.load(tx, tableId, { workspaceId: ws })));
    await this.ddl.withRole(tx, 'wb_app', async () => {
      for (const step of plan.forms) await step();
      for (const step of plan.workflows) await step();
    });
    await writeDdlAudit(tx, ctx, { action: 'column.rename', targetType: 'column', targetId: columnId, data: { tableId, from, to: toKey, dependents: plan.dependents.length } });
    await this.ddl.withRole(tx, 'wb_app', () => recordRename(tx, ws, { kind: 'column', from: `${meta.table.key}.${from}`, to: `${meta.table.key}.${toKey}` }));
    return { dependents: plan.dependents, blockers: [], post: plan.post, previousKey: from };
  }

  /** The 409 of a real rename that has blockers: the first reason in this order, naming every workflow, role or column behind it. */
  #refusal(blocks: Block[]): PlatformError {
    const order: Block['reason'][] = ['draft_in_progress', 'open_runs', 'module_scope_shared', 'recompute_queued'];
    const reason = order.find((r) => blocks.some((b) => b.reason === r))!;
    const names = [...new Set(blocks.filter((b) => b.reason === reason).map((b) => b.name))];
    const message = {
      draft_in_progress: 'A workflow has a draft: publish it first, then rename the column',
      open_runs: 'A workflow still has runs open on a version that names the column: let them finish, then rename the column',
      module_scope_shared: 'A module access scope names this key and applies to other tables of the module that use the key too',
      recompute_queued: 'A recompute of the column is queued: wait for it to finish, then rename the column',
    }[reason];
    const field = reason === 'module_scope_shared' ? 'roles' : reason === 'recompute_queued' ? 'columns' : 'workflows';
    return new PlatformError('conflict', message, { reason, [field]: names, ...(field === 'workflows' && names.length === 1 ? { workflow: names[0] } : {}) });
  }

  #invalid(message: string): PlatformError {
    return new PlatformError('validation_failed', message, { issues: [{ path: ['key'], message }] });
  }

  async #tableOfColumn(ctx: TenantContext, columnId: string): Promise<string> {
    if (!/^[0-9a-f-]{36}$/i.test(columnId)) throw notFound();
    const row = await this.db.withTenant(ctx, async (tx) =>
      (await sql<{ table_id: string }>`select table_id from public.data_columns where workspace_id = ${ctx.workspaceId}::uuid and id = ${columnId.toLowerCase()}::uuid and deleted_at is null`.execute(tx)).rows[0],
    );
    if (!row) throw notFound();
    return row.table_id;
  }

  async #lockColumnTable(tx: Tx, ws: string, columnId: string): Promise<string> {
    const row = await this.ddl.withRole(tx, 'wb_app', async () =>
      (await sql<{ tableId: string }>`select table_id as "tableId" from public.data_columns where workspace_id = ${ws}::uuid and id = ${columnId}::uuid and deleted_at is null`.execute(tx)).rows[0],
    );
    if (!row) throw notFound();
    await this.tables.lockTableInTx(tx, row.tableId);
    return row.tableId;
  }

  async #lockLiveTable(tx: Tx, ws: string, tableId: string): Promise<void> {
    const t = (await sql<{ archived: boolean }>`select archived_at is not null archived from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid for update`.execute(tx)).rows[0];
    if (!t) throw notFound();
    if (t.archived) throw new PlatformError('table_archived', 'The table is archived');
  }

  async #hasShadow(tx: Tx, meta: { schema: string; physicalName: string }, column: PhysicalColumnDTO): Promise<boolean> {
    return (
      await sql`select 1 from pg_catalog.pg_attribute where attrelid = to_regclass(${matviewRelSql(meta)}) and attname = ${shadowColumnName(column.id)} and not attisdropped`.execute(tx)
    ).rows.length > 0;
  }

  // ------------------------------------------------------------------------------------------------------------ the plan

  /** Reads everything that names the column and lists it; the writes are closures that run after the physical rename. As `wb_app`. */
  async #plan(tx: Tx, ctx: TenantContext, tableId: string, meta: Awaited<ReturnType<TableCatalog['load']>>, column: PhysicalColumnDTO, from: string, to: string, dryRun: boolean): Promise<Plan> {
    const ws = ctx.workspaceId;
    const mode = dryRun ? 'for share' : 'for update';
    const plan: Plan = { dependents: [], meta: [], forms: [], workflows: [], blocks: [], formProblems: null, needs: new Set(), post: [] };
    const dep = (kind: string, key: string): void => void plan.dependents.push(`${kind}:${key}`);
    // the link columns that point at the renamed table, by the table they sit in: `row.<link>.<key>` reads through them
    const links = new Map<string, string[]>();
    for (const r of (await sql<{ table_id: string; key: string }>`select table_id, key from public.data_columns where workspace_id = ${ws}::uuid and link_table_id = ${tableId}::uuid and deleted_at is null`.execute(tx)).rows) {
      links.set(r.table_id, [...(links.get(r.table_id) ?? []), r.key]);
    }
    const x: Ctx = {
      tx, ctx, ws, tableId, tableKey: meta.table.key, columnId: column.id, lock: sql.raw(mode), dryRun, lockOf: (alias) => sql.raw(`${mode} of ${alias}`), from, to, plan, dep,
      rw: (owner, v) => rewriteLinkedRefs(owner === tableId ? rewriteRowRefs(v, from, to) : v, links.get(owner) ?? [], from, to), links,
    };

    // the row key of a config table: the column id is what the table stores, so only the exported name moves
    const rowKeyOf = (await sql<{ key: string }>`select key from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid and row_key_column_id = ${column.id}::uuid`.execute(tx)).rows[0];
    if (rowKeyOf) dep('row_key', rowKeyOf.key);

    // calculated columns and row checks that read it (mapped, auto-mapped by name, asOf, a check's named columns)
    const readers = await readersOf(tx, meta, from, this.#resolver());
    for (const c of readers.calcs) {
      dep('calc', c.key);
      const declared = new Set<string>();
      for (const d of await declsOf(tx, meta, c.calc ?? {}, c.type, this.#resolver())) for (const k of Object.keys(d)) declared.add(k);
      if (meta.calcReads?.get(c.key)?.has(from)) declared.add(from);
      const next = rewriteReader(c.calc as never, from, to, declared);
      plan.meta.push(async () => {
        await sql`update public.data_columns set calc = ${json(next)}::jsonb, updated_at = now() where workspace_id = ${ws}::uuid and id = ${c.id}::uuid`.execute(tx);
      });
    }
    if (readers.checks.length > 0) {
      const reading = new Set(readers.checks.map((c) => c.key));
      const nextChecks: Json[] = [];
      for (const ck of meta.table.checks) {
        if (!reading.has(ck.key)) {
          nextChecks.push(ck);
          continue;
        }
        dep('row_check', ck.key);
        const declared = new Set<string>();
        for (const d of await declsOf(tx, meta, ck, 'checkbox' as PhysicalColumnDTO['type'], this.#resolver())) for (const k of Object.keys(d)) declared.add(k);
        nextChecks.push(rewriteReader(ck as never, from, to, declared));
      }
      plan.meta.push(async () => {
        await sql`update public.data_tables set checks = ${json(nextChecks)}::jsonb, updated_at = now() where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx);
      });
    }

    await this.#planViews(x);
    await this.#planSettings(x);
    await this.#planScopes(x);
    await this.#planModuleScopes(x);
    await this.#planInvokers(x);
    await this.#planRecompute(x, readers.calcs);

    // Known limit: `rule_compare_reports.column_key` stores the column by key and is not rewritten (the report is a record of a past comparison).
    // reports and Inflow syncs name the column by id: nothing to rewrite, but the author should see them
    const reports = await reportsUsingColumn(tx, ws, column, { schema: meta.schema, rel: matviewRelSql(meta) }, MAX_DEPENDENT_REPORTS);
    for (const r of reports) dep('report', r.key);
    const syncs = (
      await sql<{ id: string; key: string | null }>`
        select id, key from public.inflow_syncs
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid
          and (upsert_key_column_id = ${column.id}::uuid or exists (select 1 from jsonb_array_elements(mapping) e where e ->> 'columnId' = ${column.id}))`.execute(tx)
    ).rows;
    // by key (or id when it has none): the name is free text
    for (const s of syncs) dep('inflow', s.key ?? s.id);
    const forms = await this.#planForms(x);
    await this.#planWorkflows(x, forms.republished, forms.naming, forms.namingLive);
    await this.#planBindings(x);
    await this.#planWorkflowAccess(x);
    return plan;
  }

  async #planViews(x: Ctx): Promise<void> {
    const { tx, ws, tableId, from, to, plan, lock } = x;
    const dep = x.dep;
    const views = (
      await sql<{ id: string; scope: string; key: string | null; filters: Json; sort: Json; columns: Json; group_by: Json }>`
        select id, scope, key, filters, sort, columns, group_by from public.table_views
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid order by id ${lock}`.execute(tx)
    ).rows;
    for (const v of views) {
      const next = { filters: rewriteFilterItems(v.filters, from, to), sort: rewriteSorts(v.sort, from, to), columns: rewriteLayoutColumns(v.columns, from, to), group_by: v.group_by === from ? to : v.group_by };
      if (isDeepStrictEqual(next, { filters: v.filters, sort: v.sort, columns: v.columns, group_by: v.group_by })) continue;
      // a shared view is named by its key; a personal one is somebody's own: its name is free text, so only its id is listed
      if (v.scope === 'personal' || v.key === null) dep('personal_view', v.id);
      else dep('view', v.key);
      plan.meta.push(async () => {
        await sql`
          update public.table_views set filters = ${json(next.filters)}::jsonb, sort = ${json(next.sort)}::jsonb, columns = ${json(next.columns)}::jsonb,
                 group_by = ${json(next.group_by)}::jsonb, updated_at = now()
          where workspace_id = ${ws}::uuid and id = ${v.id}::uuid`.execute(tx);
      });
    }
    // what each user last had open on the table (filters, sort, columns, grouping)
    const states = (
      await sql<{ user_id: string; filters: Json; sort: Json; columns: Json; group_by: Json }>`
        select user_id, filters, sort, columns, group_by from public.table_user_state
        where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid order by user_id ${lock}`.execute(tx)
    ).rows;
    for (const s of states) {
      const next = { filters: rewriteFilterItems(s.filters, from, to), sort: rewriteSorts(s.sort, from, to), columns: rewriteLayoutColumns(s.columns, from, to), group_by: s.group_by === from ? to : s.group_by };
      if (isDeepStrictEqual(next, { filters: s.filters, sort: s.sort, columns: s.columns, group_by: s.group_by })) continue;
      plan.meta.push(async () => {
        await sql`
          update public.table_user_state set filters = ${json(next.filters)}::jsonb, sort = ${json(next.sort)}::jsonb, columns = ${json(next.columns)}::jsonb,
                 group_by = ${json(next.group_by)}::jsonb
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and user_id = ${s.user_id}::uuid`.execute(tx);
      });
    }
  }

  async #planSettings(x: Ctx): Promise<void> {
    const { tx, ws, tableId, from, to, plan, lock } = x;
    const dep = x.dep;
    // Only the settings that can name the key: the key as a whole JSON string (`"day"`, never the `day` inside `birthdayRule`), and only the
    // table itself or a table with related views. In id order, so two renames on different tables take any shared row in the same order.
    const rows = (
      await sql<{ id: string; key: string; settings: Json }>`
        select id, key, settings from public.data_tables
        where workspace_id = ${ws}::uuid and settings <> '{}'::jsonb and (id = ${tableId}::uuid or settings -> 'relatedViews' is not null)
          and position(${`"${from}"`} in settings::text) > 0
        order by id ${lock}`.execute(tx)
    ).rows;
    // the linkColumnId of a related view is a column of the RELATED table pointing back at its table: our table's views are the ones whose link column sits in our table
    const ownColumns = new Set((await sql<{ id: string }>`select id from public.data_columns where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx)).rows.map((r) => r.id));
    for (const t of rows) {
      let next: Json = t.settings;
      const labels: string[] = [];
      if (t.id === tableId) {
        const own = rewriteOwnSettings(next, from, to);
        if (!isDeepStrictEqual(own, next)) {
          for (const part of ['recordLayout', 'countPills', 'birthdayRule']) if (!isDeepStrictEqual((own as Record<string, Json>)[part], (next as Record<string, Json>)[part])) labels.push(`setting:${part}`);
          next = own;
        }
      }
      // related views of any table whose source link column is a column of this table: their filters name our columns
      const related = rewriteRelatedViewFilters(next, from, to, (linkColumnId) => ownColumns.has(linkColumnId));
      if (!isDeepStrictEqual(related, next)) {
        const views = ((related as { relatedViews: { key: string }[] }).relatedViews ?? []).filter((v, i) => !isDeepStrictEqual(v, (next as { relatedViews: Json[] }).relatedViews[i]));
        for (const v of views) labels.push(`related_view:${t.key}.${v.key}`);
        next = related;
      }
      if (labels.length === 0) continue;
      for (const l of labels) {
        const [kind, ...rest] = l.split(':');
        dep(kind!, rest.join(':'));
      }
      const settings = next;
      plan.meta.push(async () => {
        await sql`update public.data_tables set settings = ${json(settings)}::jsonb, updated_at = now() where workspace_id = ${ws}::uuid and id = ${t.id}::uuid`.execute(tx);
      });
    }
  }

  /** The scopes of every table's access rows: the table's own (`row.<key>`) and the ones that reach it through a link (`row.<link>.<key>`). */
  async #planScopes(x: Ctx): Promise<void> {
    const { tx, ws, plan, lockOf } = x;
    const rows = (await sql<{ id: string; table_id: string; table_key: string; role_key: string; scopes: Json }>`
      select a.id, a.table_id, t.key as table_key, a.role_key, a.scopes from public.table_access a
      join public.data_tables t on t.workspace_id = a.workspace_id and t.id = a.table_id
      where a.workspace_id = ${ws}::uuid and a.scopes <> '{}'::jsonb order by a.id ${lockOf('a')}`.execute(tx)).rows;
    for (const r of rows) {
      const next = x.rw(r.table_id, r.scopes);
      if (isDeepStrictEqual(next, r.scopes)) continue;
      x.dep('access_scope', r.table_id === x.tableId ? r.role_key : `${r.table_key}.${r.role_key}`);
      plan.meta.push(async () => {
        await sql`update public.table_access set scopes = ${json(next)}::jsonb where workspace_id = ${ws}::uuid and id = ${r.id}::uuid`.execute(tx);
      });
    }
  }

  /**
   * A module's access scopes apply to every table of the module, so `row.<key>` there names the column of each of them. It is rewritten
   * only when no other table of the module has a column with the old or the new key (it would then read another column afterwards);
   * otherwise it blocks the rename.
   */
  async #planModuleScopes(x: Ctx): Promise<void> {
    const { tx, ws, plan } = x;
    const mod = (await sql<{ module_id: string }>`select module_id from public.data_tables where workspace_id = ${ws}::uuid and id = ${x.tableId}::uuid`.execute(tx)).rows[0];
    if (!mod) return;
    const rows = (await sql<{ role_key: string; scopes: Json }>`select role_key, scopes from public.module_access where workspace_id = ${ws}::uuid and module_id = ${mod.module_id}::uuid and scopes <> '{}'::jsonb order by role_key ${x.lock}`.execute(tx)).rows;
    const hits = rows.filter((r) => !isDeepStrictEqual(rewriteRowRefs(r.scopes, x.from, x.to), r.scopes));
    if (hits.length === 0) return;
    const shared =
      (await sql`
        select 1 from public.data_columns c join public.data_tables t on t.workspace_id = c.workspace_id and t.id = c.table_id
        where c.workspace_id = ${ws}::uuid and t.module_id = ${mod.module_id}::uuid and t.id <> ${x.tableId}::uuid and c.deleted_at is null and c.key in (${x.from}, ${x.to}) limit 1`.execute(tx)).rows.length > 0;
    for (const r of hits) {
      if (shared) {
        plan.blocks.push({ reason: 'module_scope_shared', label: `module_access:${r.role_key}`, name: r.role_key });
        continue;
      }
      x.dep('module_access', r.role_key);
      const next = rewriteRowRefs(r.scopes, x.from, x.to);
      plan.meta.push(async () => {
        await sql`update public.module_access set scopes = ${json(next)}::jsonb where workspace_id = ${ws}::uuid and module_id = ${mod.module_id}::uuid and role_key = ${r.role_key}`.execute(tx);
      });
    }
  }

  /** Invokers on the table (a row_updated `columns` list and `condition`, `payload.row.<key>` in mappings) and fan-outs over it. They are not versioned: rewritten in place. */
  async #planInvokers(x: Ctx): Promise<void> {
    const { tx, ws, plan } = x;
    const rows = (await sql<{ id: string; key: string | null; kind: string; table_id: string | null; config: Json; input_mapping: Json }>`
      select id, key, kind, table_id, config, input_mapping from public.invokers
      where workspace_id = ${ws}::uuid and (table_id = ${x.tableId}::uuid or config::text like ${`%${x.tableId}%`}) order by id ${x.lock}`.execute(tx)).rows;
    for (const r of rows) {
      const next = rewriteInvoker(r, x.tableId, x.from, x.to);
      if (isDeepStrictEqual(next, { config: r.config, input_mapping: r.input_mapping })) continue;
      x.dep('invoker', r.key ?? r.kind);
      plan.needs.add('design_workflows');
      plan.meta.push(async () => {
        await sql`update public.invokers set config = ${json(next.config)}::jsonb, input_mapping = ${json(next.input_mapping)}::jsonb where workspace_id = ${ws}::uuid and id = ${r.id}::uuid`.execute(tx);
      });
    }
  }

  /**
   * The column and the calculated columns that read it must be at rest: a recompute or backfill that is queued, pending or failed and
   * going to retry names a column by key (or id) and reads the key it was queued with; a column that is `computing` is being filled from a
   * read of the old key. Either blocks the rename until it has finished.
   */
  async #planRecompute(x: Ctx, readerCalcs: { id: string; key: string }[]): Promise<void> {
    const keys = [...new Set([x.from, ...readerCalcs.map((c) => c.key)])];
    const ids = [x.columnId, ...readerCalcs.map((c) => c.id)];
    const computing = (
      await sql<{ key: string }>`
        select key from public.data_columns where workspace_id = ${x.ws}::uuid and table_id = ${x.tableId}::uuid and id = any(${sql.val(ids)}::uuid[])
          and calc_status = 'computing' and deleted_at is null order by key`.execute(x.tx)
    ).rows;
    for (const c of computing) x.plan.blocks.push({ reason: 'recompute_queued', label: `calc:${c.key}`, name: c.key });
    // `failed` is a job that will be tried again; `dead` and `done` are over
    const jobs = (
      await sql<{ kind: string; k: string | null }>`
        select kind, case when kind = 'calc_recompute' then payload ->> 'columnKey' else payload ->> 'columnId' end as k from public.jobs
        where workspace_id = ${x.ws}::uuid and status in ('pending', 'failed') and payload ->> 'tableId' = ${x.tableId}
          and ((kind = 'calc_recompute' and payload ->> 'columnKey' = any(${sql.val(keys)}::text[]))
               or (kind = 'calc_backfill' and payload ->> 'columnId' = any(${sql.val(ids)}::text[])))
        order by kind, 2`.execute(x.tx)
    ).rows;
    for (const j of jobs) {
      const key = j.kind === 'calc_recompute' ? j.k! : (readerCalcs.find((c) => c.id === j.k)?.key ?? x.from);
      x.plan.blocks.push({ reason: 'recompute_queued', label: `${j.kind}:${key}`, name: key });
    }
  }

  /**
   * Forms of the table. The form rows are locked first and everything is read after the lock, so a publish or a draft save that is racing
   * this rename is not overwritten with a stale copy: it either lands before the read or waits until this transaction ends. A draft is
   * rewritten in place; a published version is frozen, so `FormsService.publishReplacementInTx` replaces it with a new published version (the
   * checks and bookkeeping of a form publish, without the one draft slot that a draft of the form may already hold).
   */
  async #planForms(x: Ctx): Promise<{ republished: string[]; naming: string[]; namingLive: string[] }> {
    const { tx, ctx, tableId, from, to, plan, lock } = x;
    const dep = x.dep;
    const ws = ctx.workspaceId;
    /** The published form versions that get replaced: a workflow that pins one has to be republished to pin the new one. */
    const republished: string[] = [];
    /** Every form version, of any status and of an archived form too, whose definition names the column: a run open on a workflow version that pins one would submit against it. */
    const naming: string[] = [];
    /** The same, for forms that are not archived: a workflow that pins one of these (an older, archived version of a live form) is republished and repinned. */
    const namingLive: string[] = [];
    const scope = { tableKey: x.tableKey, tableId };
    const linkTables = [...x.links.keys()];
    // the forms of this table, and the forms of other tables that may name the column: a table with a link column to this one (a bound link
    // field's `link_filter` reads this table's columns), or a definition that names this table by key or id (a `rules.table`, a lookup binding's `table`)
    const forms = (await sql<{ id: string; key: string; table_id: string | null; published_version_id: string | null; archived: boolean }>`
      select id, key, table_id, published_version_id, archived_at is not null as archived from public.forms
      where workspace_id = ${ws}::uuid
        and (table_id = ${tableId}::uuid
             or exists (select 1 from public.form_versions fv where fv.workspace_id = forms.workspace_id and fv.form_id = forms.id
                        and position(${from} in fv.definition::text) > 0
                        and ((position('link_filter' in fv.definition::text) > 0 and forms.table_id = any(${sql.val(linkTables)}::uuid[]))
                             or position(${`"${x.tableKey}"`} in fv.definition::text) > 0
                             or position(${tableId} in fv.definition::text) > 0)))
      order by id ${lock}`.execute(tx)).rows;
    for (const f of forms) {
      const own = f.table_id === tableId;
      const fscope = { ...scope, ownTable: own, linkKeys: f.table_id ? (x.links.get(f.table_id) ?? []) : [] };
      const versions = (await sql<{ id: string; version: number; status: string; definition: Json }>`
        select id, version, status, definition from public.form_versions where workspace_id = ${ws}::uuid and form_id = ${f.id}::uuid order by version ${lock}`.execute(tx)).rows;
      for (const v of versions) if (!isDeepStrictEqual(rewriteFormDefinition(v.definition, from, to, fscope), v.definition)) {
          naming.push(v.id);
          if (!f.archived) namingLive.push(v.id);
        }
      if (f.archived) continue;
      const published = versions.find((v) => v.id === f.published_version_id);
      const draft = versions.find((v) => v.status === 'draft');
      const nextPub = published ? rewriteFormDefinition(published.definition, from, to, fscope) : null;
      const nextDraft = draft ? rewriteFormDefinition(draft.definition, from, to, fscope) : null;
      const pubChanged = !!published && !isDeepStrictEqual(nextPub, published.definition);
      const draftChanged = !!draft && !isDeepStrictEqual(nextDraft, draft.definition);
      if (!pubChanged && !draftChanged) continue;
      dep('form', f.key);
      plan.needs.add('manage_forms');
      if (pubChanged) {
        // what the publish of the replacement would answer (422 `invalid_definition`), so a clean dry run is not a refusal after the DDL
        const problems = await this.#forms().replacementProblems(tx, ctx, f.id, published!.definition);
        if (problems.length > 0 && !plan.formProblems) plan.formProblems = problems;
        republished.push(published!.id);
      }
      if (draftChanged) {
        plan.forms.push(async () => {
          await sql`update public.form_versions set definition = ${json(nextDraft)}::jsonb where workspace_id = ${ws}::uuid and id = ${draft!.id}::uuid`.execute(tx);
        });
      }
      if (pubChanged) plan.forms.push(async () => void (await this.#forms().publishReplacementInTx(tx, ctx, f.id, nextPub)));
    }
    return { republished, naming, namingLive };
  }

  /**
   * Workflows: bound to the table (mappings, write-backs, templates, assignee rules), writing to it (commit effects, row emitters), or
   * pinning a form that is being republished. A draft is rewritten in place; a published version through a new published one. Refused
   * (a blocker) while the workflow has a draft that a republish would collide with, or open runs on a version that names the column.
   */
  async #planWorkflows(x: Ctx, republishedForms: string[], namingForms: string[], namingLive: string[]): Promise<void> {
    const { tx, ws, ctx, tableId, from, to, plan, lock } = x;
    const like = `%${tableId}%`;
    const pinsFormsOf = (list: string[]) => {
      const f = sql.val(list);
      return sql`(v.start_form_version_id = any(${f}::uuid[])
        or exists (select 1 from public.transitions t where t.workspace_id = v.workspace_id and t.version_id = v.id and t.form_version_id = any(${f}::uuid[])))`;
    };
    // the published version is republished when it pins a version of a live form that names the column: the current published one (replaced) or an older, archived one
    const pinsForms = () => pinsFormsOf([...new Set([...republishedForms, ...namingLive])]);
    /** The workflows this rename touches, read without a lock (`only` narrows to given ids, for the read after the locks). */
    const select = async (archivedOpen: string[], only?: string[]) =>
      (
        await sql<{ id: string; key: string; published_version_id: string | null; bound: boolean; pins_form: boolean }>`
          select w.id, w.key, w.published_version_id,
                 exists (select 1 from public.table_workflows tw where tw.workspace_id = w.workspace_id and tw.workflow_id = w.id and tw.table_id = ${tableId}::uuid) as bound,
                 exists (select 1 from public.workflow_versions v where v.workspace_id = w.workspace_id and v.id = w.published_version_id and ${pinsForms()}) as pins_form
          from public.workflows w
          where w.workspace_id = ${ws}::uuid
            and (${
              only
                ? sql`w.id = any(${sql.val(only)}::uuid[])`
                : sql`exists (select 1 from public.table_workflows tw where tw.workspace_id = w.workspace_id and tw.workflow_id = w.id and tw.table_id = ${tableId}::uuid)
                 or exists (select 1 from public.workflow_versions v join public.transitions t on t.workspace_id = v.workspace_id and t.version_id = v.id
                            where v.workspace_id = w.workspace_id and v.workflow_id = w.id and v.status in ('draft', 'published') and t.commit_effects::text like ${like})
                 or exists (select 1 from public.workflow_versions v where v.workspace_id = w.workspace_id and v.workflow_id = w.id and v.status in ('draft', 'published') and v.start_effects::text like ${like})
                 or exists (select 1 from public.workflow_versions v join public.emitters e on e.workspace_id = v.workspace_id and e.version_id = v.id
                            where v.workspace_id = w.workspace_id and v.workflow_id = w.id and v.status in ('draft', 'published') and e.config ->> 'table' = ${x.tableKey})
                 or w.id = any(${sql.val(archivedOpen)}::uuid[])
                 or exists (select 1 from public.workflow_versions v where v.workspace_id = w.workspace_id and v.id = w.published_version_id and ${pinsForms()})
                 or exists (select 1 from public.workflow_versions v where v.workspace_id = w.workspace_id and v.workflow_id = w.id and v.status in ('published', ${sql.join(RETIRED_LIKE_ARCHIVED.map((v) => sql.lit(v)))}) and ${pinsFormsOf(namingForms)})`
            })
          order by w.id`.execute(tx)
      ).rows;
    /** The workflows with an archived version that still has a run open. Run state belongs to the engine. */
    const openRuns = async (): Promise<{ openIds: Set<string>; archivedOpen: string[] }> => {
      const openIds = new Set((await this.#engine().versionsWithOpenRuns(tx, ws)).map((r) => r.versionId));
      const archivedOpen = (
        await sql<{ workflow_id: string }>`select distinct workflow_id from public.workflow_versions where workspace_id = ${ws}::uuid and status in (${sql.join(RETIRED_LIKE_ARCHIVED.map((v) => sql.lit(v)))}) and id = any(${sql.val([...openIds])}::uuid[])`.execute(tx)
      ).rows.map((r) => r.workflow_id);
      return { openIds, archivedOpen };
    };
    /** The workflow rows in the single global order of `lockWorkflowVersions` (draft, other versions by id, `workflows` row; `for no key update` / `for update`, `for share` on a dry run). */
    const lockWorkflows = async (ids: string[]): Promise<void> => void (await lockWorkflowVersions(tx, ws, ids, x.dryRun ? 'share' : 'write'));

    // Which workflows to lock is decided from an unlocked read of the run state; the run state that decides the blockers is read AFTER the
    // locks. A publish that archived a version in between adds a workflow that cannot be locked on top of the held set: that answers 409 `lock_contention` below.
    const hint = (await openRuns()).archivedOpen;
    const ids = new Set((await select(hint)).map((w) => w.id));
    await lockWorkflows([...ids]);
    const { openIds, archivedOpen: archivedNow } = await openRuns();
    // A workflow that appears only now (a publish archived a version in between) cannot be locked on top of the held set: its advisory lock would be
    // taken after higher ids and its rows after the held `workflows` rows, against the sorted order (LIM-UNPUBLISH §6.1), and a savepoint retry would wait while holding.
    // The rename is rare: refuse with a retryable 409 that has written nothing; the next attempt reads the new run state first and locks the full sorted set at once.
    if (archivedNow.some((id) => !ids.has(id))) throw new PlatformError('conflict', 'A workflow changed while the rename was locking; try again', { reason: 'lock_contention' });
    const wfs = (await select(archivedNow, [...ids])).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const w of wfs) {
      const versions = (await sql<{ id: string; version: number; status: string }>`
        select v.id, v.version, v.status
        from public.workflow_versions v where v.workspace_id = ${ws}::uuid and v.workflow_id = ${w.id}::uuid and v.status in ('draft', 'published', ${sql.join(RETIRED_LIKE_ARCHIVED.map((v) => sql.lit(v)))}) order by v.version`.execute(tx)).rows.map((v) => ({ ...v, open: openIds.has(v.id) }));
      const draft = versions.find((v) => v.status === 'draft');
      const published = versions.find((v) => v.id === w.published_version_id);
      const scope = { tableId, tableKey: x.tableKey, bound: w.bound };
      const draftHits = draft ? await this.#rewriteVersion(tx, ws, draft.id, scope, from, to, false) : 0;
      const pubHits = published ? await this.#rewriteVersion(tx, ws, published.id, scope, from, to, false) : 0;
      // a run keeps executing on its own version, which keeps the old key: refuse while one is open on a version that names it
      for (const v of versions.filter((v) => v.status !== 'draft' && v.open)) {
        // a version (the published one, or an archived one) that pins a republished form counts too: its open runs hold the old form version
        const pinsNaming = namingForms.length > 0 && (await this.#pinsForms(tx, ws, v.id, namingForms));
        if (pinsNaming || (v === published ? pubHits : await this.#rewriteVersion(tx, ws, v.id, scope, from, to, false)) > 0) plan.blocks.push({ reason: 'open_runs', label: `workflow:${w.key}`, name: w.key });
      }
      const republish = !!published && (pubHits > 0 || w.pins_form);
      if (draftHits + pubHits === 0 && !republish) continue;
      x.dep('workflow', w.key);
      plan.needs.add('design_workflows');
      if (republish) {
        plan.needs.add('publish_workflows');
        // the publish asks for `ledger_post` when the workflow has a ledger effect; the dry run says so too
        if (await this.#engine().versionNeedsLedgerPost(tx, ws, published!.id)) plan.needs.add('ledger_post');
      }
      if (republish && draft) {
        // one draft per workflow: a new published version needs the slot, and the draft is somebody's unfinished work
        plan.blocks.push({ reason: 'draft_in_progress', label: `workflow:${w.key}`, name: w.key });
        continue;
      }
      if (draftHits > 0 && draft) plan.workflows.push(async () => void (await this.#rewriteVersion(tx, ws, draft.id, scope, from, to, true)));
      if (republish) {
        plan.workflows.push(async () => {
          const graph = this.#graph();
          const next = Math.max(...(await sql<{ version: number }>`select version from public.workflow_versions where workspace_id = ${ws}::uuid and workflow_id = ${w.id}::uuid`.execute(tx)).rows.map((r) => r.version)) + 1;
          const roles = new Set((await sql<{ key: string }>`select key from public.workspace_roles where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => r.key));
          const created = await graph.insertDraft(tx, ws, w.id, next, await graph.rows(tx, ws, published!.id), roles);
          await this.#rewriteVersion(tx, ws, created.id, scope, from, to, true);
          // the publish pins the forms' current published versions (the new ones) and checks `ledger_post` for a ledger effect
          const { post } = await this.#engine().publishVersionInTx(tx, ctx, created.id, { checkLedgerPost: true });
          plan.post.push(...post);
        });
      }
    }
  }

  /** Whether a workflow version pins one of these form versions (its start form or a transition's). */
  async #pinsForms(tx: Tx, ws: string, versionId: string, forms: string[]): Promise<boolean> {
    const f = sql.val(forms);
    return (
      (
        await sql`select 1 from public.workflow_versions v where v.workspace_id = ${ws}::uuid and v.id = ${versionId}::uuid
                  and (v.start_form_version_id = any(${f}::uuid[])
                       or exists (select 1 from public.transitions t where t.workspace_id = v.workspace_id and t.version_id = v.id and t.form_version_id = any(${f}::uuid[])))`.execute(tx)
      ).rows.length > 0
    );
  }

  /** The table-level start condition, checks and effects of every workflow binding: of the renamed table, of a table that reads it through a link, or effects that write to it. */
  async #planBindings(x: Ctx): Promise<void> {
    const { tx, ws, plan } = x;
    const rows = (await sql<{ id: string; table_id: string; key: string; start_condition: Json; start_checks: Json; start_effects: Json }>`
      select tw.id, tw.table_id, w.key, tw.start_condition, tw.start_checks, tw.start_effects
      from public.table_workflows tw join public.workflows w on w.workspace_id = tw.workspace_id and w.id = tw.workflow_id
      where tw.workspace_id = ${ws}::uuid order by tw.id ${x.lockOf('tw')}`.execute(tx)).rows;
    for (const b of rows) {
      const bound = b.table_id === x.tableId;
      const next = {
        start_condition: x.rw(b.table_id, b.start_condition),
        start_checks: x.rw(b.table_id, b.start_checks),
        start_effects: x.rw(b.table_id, rewriteEffects(b.start_effects, { tableId: x.tableId, bound }, x.from, x.to)),
      };
      const changed = (['start_condition', 'start_checks', 'start_effects'] as const).filter((f) => !isDeepStrictEqual(next[f], b[f]));
      if (changed.length === 0) continue;
      x.dep('binding', b.key);
      plan.needs.add('design_workflows');
      plan.workflows.push(async () => {
        for (const f of changed) await sql`update public.table_workflows set ${sql.id(f)} = ${json(next[f])}::jsonb where workspace_id = ${ws}::uuid and id = ${b.id}::uuid`.execute(tx);
      });
    }
  }

  /** `workflow_access.start_condition` of the workflows bound to the renamed table (or to one that reads it through a link). */
  async #planWorkflowAccess(x: Ctx): Promise<void> {
    const { tx, ws, plan } = x;
    const rows = (await sql<{ workflow_id: string; role_key: string; key: string; table_id: string; start_condition: Json }>`
      select a.workflow_id, a.role_key, w.key, tw.table_id, a.start_condition
      from public.workflow_access a
      join public.workflows w on w.workspace_id = a.workspace_id and w.id = a.workflow_id
      join public.table_workflows tw on tw.workspace_id = a.workspace_id and tw.workflow_id = a.workflow_id
      where a.workspace_id = ${ws}::uuid and a.start_condition is not null order by a.workflow_id, a.role_key, tw.id ${x.lockOf('a')}`.execute(tx)).rows;
    for (const a of rows) {
      const next = x.rw(a.table_id, a.start_condition);
      if (isDeepStrictEqual(next, a.start_condition)) continue;
      x.dep('workflow_access', `${a.key}.${a.role_key}`);
      plan.needs.add('design_workflows');
      plan.workflows.push(async () => {
        await sql`update public.workflow_access set start_condition = ${json(next)}::jsonb where workspace_id = ${ws}::uuid and workflow_id = ${a.workflow_id}::uuid and role_key = ${a.role_key}`.execute(tx);
      });
    }
  }

  /**
   * The rows of one workflow version that name the column. `bound`: the workflow's table is the renamed one, so mappings, write-backs,
   * transforms, templates and assignee rules name it; a commit effect or a row emitter names its own table and is rewritten either way.
   * Returns how many fields changed; writes them when `write`.
   */
  async #rewriteVersion(tx: Tx, ws: string, versionId: string, scope: { tableId: string; tableKey: string; bound: boolean }, from: string, to: string, write: boolean): Promise<number> {
    let hits = 0;
    const touch = async (table: string, id: string, before: Record<string, Json>, after: Record<string, Json>): Promise<void> => {
      for (const f of Object.keys(after)) {
        if (isDeepStrictEqual(after[f], before[f])) continue;
        hits++;
        if (write) await sql`update ${sql.table(`public.${table}`)} set ${sql.id(f)} = ${json(after[f])}::jsonb where workspace_id = ${ws}::uuid and id = ${id}::uuid`.execute(tx);
      }
    };
    const bound = scope.bound;
    const refs = <T>(v: T): T => (bound ? rewriteRowRefs(v, from, to) : v);
    const transitions = (await sql<{ id: string; mappings: Json; transforms: Json; commit_effects: Json; checks: Json; condition: Json; hub_scope: Json; pre_calls: Json }>`
      select id, mappings, transforms, commit_effects, checks, condition, hub_scope, pre_calls from public.transitions where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
    for (const t of transitions) {
      await touch('transitions', t.id, t, {
        mappings: bound ? rewriteMappingTargets(t.mappings, from, to) : t.mappings,
        transforms: bound ? rewriteTransforms(t.transforms, from, to) : t.transforms,
        commit_effects: refs(rewriteEffects(t.commit_effects, scope, from, to)),
        checks: refs(t.checks),
        condition: refs(t.condition),
        hub_scope: refs(t.hub_scope),
        pre_calls: refs(t.pre_calls),
      });
    }
    const emitters = (await sql<{ id: string; write_back: Json; config: Json; payload_mapping: Json; condition: Json }>`
      select id, write_back, config, payload_mapping, condition from public.emitters where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
    for (const e of emitters) {
      await touch('emitters', e.id, e, {
        write_back: bound ? rewriteMappingTargets(e.write_back, from, to) : e.write_back,
        config: refs(rewriteEmitterTarget(e.config, scope.tableKey, from, to)),
        payload_mapping: refs(e.payload_mapping),
        condition: refs(e.condition),
      });
    }
    if (bound) {
      const states = (await sql<{ id: string; assignee_rule: Json }>`select id, assignee_rule from public.states where workspace_id = ${ws}::uuid and version_id = ${versionId}::uuid`.execute(tx)).rows;
      for (const s of states) {
        const r = s.assignee_rule as { kind?: string; columnKey?: string } | null;
        const next = r && r.kind === 'column' && r.columnKey === from ? { ...r, columnKey: to } : r;
        await touch('states', s.id, s, { assignee_rule: next });
      }
    }
    const v = (await sql<{ id: string; start_checks: Json; start_effects: Json }>`select id, start_checks, start_effects from public.workflow_versions where workspace_id = ${ws}::uuid and id = ${versionId}::uuid`.execute(tx)).rows[0];
    if (v) await touch('workflow_versions', v.id, v, { start_checks: refs(v.start_checks), start_effects: refs(rewriteEffects(v.start_effects, scope, from, to)) });
    return hits;
  }
}
