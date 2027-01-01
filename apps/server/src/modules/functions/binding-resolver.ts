// Track L Task 7 (docs/reference/features/functions.md, 02 §3 FunctionsModule).
import { Inject, Injectable, Optional } from '@nestjs/common';
import { renderInputs } from '@wb/forms/logic';
import type { Binding, CellValue, ColumnDTO, FilterClause, FilterOp, ResolvedAccess, RunStatus, StateKind, TableMeta } from '@wb/types';
import { COLUMN_TYPES, FUNCTION_LIMITS, isUuid } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { notFound, PlatformError } from '../../common/errors';
import type { Actor, TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { isHidden } from '../../common/access/column-levels';
import { visibleColumns } from '../rows/query/access-scope';
import { QueryService } from '../rows/query/query.service';
import { RowsService } from '../rows/rows.service';
import { TableCatalog } from '../tables/table-catalog';
import { loadTableByKey } from './table-by-key';

// A CellValue that carries a linked row (the pre-mapping shape RowsService/QueryService hand back).
type LinkLike = { id: string; title: string | null };
const isLinkLike = (v: unknown): v is LinkLike => v !== null && typeof v === 'object' && !Array.isArray(v) && 'id' in v;

/** 02 §3 FunctionsModule "In-process (L)". */
export interface BindingRun {
  id: string;
  runNo: number;
  state: string | null;
  status: RunStatus;
  context: Record<string, unknown>;
}

export interface BindingEnv {
  row?: { tableId: string; rowId: string };
  /**
   * A row this very transaction inserted and has not committed (a start check at creation): the caller passes its values
   * (already filtered to what the actor may see) and `row` bindings and templates read them, since this connection cannot
   * read the row. Ignored when `row` is set.
   */
  pendingRow?: { id: string; displayId: string; version: number; values: Record<string, CellValue> };
  run?: BindingRun;
  form?: Record<string, unknown>;
  calls?: Record<string, unknown>;
  /** The `now` root (ISO 8601, UTC); defaults to the current instant. */
  now?: string;
  readAs?: 'actor' | 'workflow';
  readAsTables?: string[];
  /**
   * Start checks and the checks of a `read_as: workflow` transition (never transforms): with `readAs: 'workflow'`, the tables the function's OWN lookup/query/schema bindings name are read as
   * the workflow (a starter need not hold `view` on them). Nothing else is widened (link targets, the `row` binding stay
   * actor-read). The read lifts hidden columns and allows filters on them, and a lookup on the run's own table returns its
   * row in full, exactly like `read_as: workflow` on a transition; the values only feed the function (pass/fail + a message of at most 500 characters).
   * Authoring is gated: whoever saves/publishes such a start check needs MANAGE on every table it reads (audited as
   * `workflow.read_as`, transitionKey `$start`, or the transition's key).
   */
  readAsOwnBindings?: boolean;
}

/** Binding value of `row`/`lookup`/`query`; hidden columns absent. */
export interface RowView {
  id: string;
  displayId: string;
  version: number;
  values: Record<string, CellValue>;
}

interface ActorView {
  id: string | null;
  kind: string;
  roles: string[];
  attributes: Record<string, unknown>;
}

interface TemplateRoot {
  row: RowView | null;
  run: BindingRun | null;
  form: Record<string, unknown>;
  actor: ActorView;
  calls: Record<string, unknown>;
  now: string;
}

/** Non-user actors get full access under the general rule (02 §3 AccessModule "Non-user actors (decided)", C9). */
const WORKFLOW_ACTOR: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };

/**
 * The op a `lookup` matches one value with, from the column type's own descriptor (`filterOps`): `eq` where the type
 * has it, else membership of a one-element list (`in` for link/member, `has_any` for multi_select). A type with
 * neither keeps `eq`, so the real `QueryService` refuses it (`invalid_filter`) rather than L guessing.
 */
function lookupOp(col: ColumnDTO): { op: FilterOp; list: boolean } {
  const ops: readonly FilterOp[] = COLUMN_TYPES.has(col.type) ? COLUMN_TYPES.get(col.type).filterOps : [];
  if (ops.includes('eq') || ops.length === 0) return { op: 'eq', list: false };
  if (ops.includes('in')) return { op: 'in', list: true };
  if (ops.includes('has_any')) return { op: 'has_any', list: true };
  return { op: 'eq', list: false };
}

/** Human decision 2026-09-28: link cells in binding values are the linked row's id, not `LinkRef {id, title}`. */
function toRowView(row: { id: string; displayId: string; version: number; values: Record<string, CellValue> }): RowView {
  const values: Record<string, CellValue> = {};
  for (const [k, v] of Object.entries(row.values)) values[k] = isLinkLike(v) ? v.id : v;
  return { id: row.id, displayId: row.displayId, version: row.version, values };
}

const actorView = (actor: Actor): ActorView => ({ id: actor.userId, kind: actor.kind, roles: actor.roles, attributes: actor.attributes });

const validationFailed = (message: string): PlatformError => new PlatformError('validation_failed', message);

/**
 * Binding resolution as the acting user (Track L Task 7), over the real providers: A's `TableCatalog`/`RowsService`,
 * B's `QueryService` and K's access through the `ROW_ACCESS` port (`AccessService`). Row visibility, column
 * hidden/read/edit levels and the `hidden_column` refusals all come from those services; L only resolves table keys
 * (`table-by-key.ts`), applies `read_as: workflow` (a `workflow` actor, which the general access rule gives full
 * access) and enforces its own limits.
 */
@Injectable()
export class BindingResolver {
  constructor(
    private readonly db: DbService,
    private readonly tableCatalog: TableCatalog,
    private readonly rowsService: RowsService,
    private readonly queryService: QueryService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    @Optional() private readonly now: () => number = Date.now,
  ) {}

  async resolve(ctx: TenantContext, bindings: Binding[], env: BindingEnv): Promise<Record<string, unknown>> {
    const start = this.now();

    // maxQueryBindings is a declared-shape check, before any query (02 §3 FunctionsModule limits order).
    const queryish = bindings.filter((b) => b.kind === 'lookup' || b.kind === 'query');
    if (queryish.length > FUNCTION_LIMITS.maxQueryBindings) {
      throw new PlatformError('binding_limit', `A function can use at most ${FUNCTION_LIMITS.maxQueryBindings} lookup/query bindings`);
    }

    const root: TemplateRoot = {
      row: env.row ? toRowView(await this.#readRow(ctx, env, env.row.tableId, env.row.rowId)) : env.pendingRow ? toRowView(env.pendingRow) : null,
      run: env.run ?? null,
      form: env.form ?? {},
      actor: actorView(ctx.actor),
      calls: env.calls ?? {},
      now: env.now ?? new Date().toISOString(),
    };
    this.#checkDeadline(start);

    // The 5,000-row budget (02 §3: "rows across all query bindings > maxRows -> binding_limit") is the actual rows
    // a `query` binding returns, summed as bindings resolve -- not each binding's declared `limit` summed up front.
    // Unlike the >10-bindings check (explicitly "before any query"), this one isn't: two omitted-limit query
    // bindings over small tables must not fail just because each *could* have returned up to maxRows.
    const rowBudget = { used: 0 };
    const values: Record<string, unknown> = {};
    for (const b of bindings) {
      values[b.name] = await this.#resolveOne(ctx, env, b, root, rowBudget);
      this.#checkDeadline(start);
    }
    return values;
  }

  #checkDeadline(start: number): void {
    if (this.now() - start > FUNCTION_LIMITS.bindingTimeoutMs) {
      throw new PlatformError('binding_limit', 'Binding resolution took longer than 2 s');
    }
  }

  /** `read_as: workflow` gating (02 §3 FunctionsModule): honoured only for tables D published as `readAsTables`. */
  #ctxFor(ctx: TenantContext, env: BindingEnv, tableId: string): TenantContext {
    return env.readAs === 'workflow' && env.readAsTables?.includes(tableId) ? { ...ctx, actor: WORKFLOW_ACTOR } : ctx;
  }

  async #tableByKey(ctx: TenantContext, key: string): Promise<TableMeta> {
    return this.db.withTenant(ctx, (tx) => loadTableByKey(this.tableCatalog, tx, ctx.workspaceId, key));
  }

  /**
   * The table of a `lookup`/`query`/`schema` binding, read as `#ctxFor`'s actor. A table that actor cannot `view` is
   * `not_found`, like an unknown key (as A's table routes answer), so a binding is no oracle for which keys exist; the
   * access is per-request cached by `AccessService`, so `QueryService`/`RowsService` reuse it.
   */
  async #viewableTable(ctx: TenantContext, env: BindingEnv, key: string): Promise<{ table: TableMeta; rctx: TenantContext; access: ResolvedAccess }> {
    const table = await this.#tableByKey(ctx, key);
    const rctx = env.readAs === 'workflow' && env.readAsOwnBindings ? { ...ctx, actor: WORKFLOW_ACTOR } : this.#ctxFor(ctx, env, table.table.id);
    const access = await this.access.effectiveAccess(rctx, table.table.id);
    if (!access.actions.includes('view')) throw notFound();
    return { table, rctx, access };
  }

  async #readRow(ctx: TenantContext, env: BindingEnv, tableId: string, rowId: string) {
    const rctx = this.#ctxFor(ctx, env, tableId);
    const table = await this.db.withTenant(rctx, (tx) => this.tableCatalog.load(tx, tableId, { workspaceId: ctx.workspaceId }));
    const row = await this.rowsService.get(rctx, table, rowId);
    // Human decision (PR #22): a function never acts on an archived record, so an archived row is not found (like a
    // missing or unreadable one). `lookup` by id answers null for the same rows.
    if (row.archivedAt !== null) throw notFound();
    return row;
  }

  async #resolveOne(ctx: TenantContext, env: BindingEnv, b: Binding, root: TemplateRoot, rowBudget: { used: number }): Promise<unknown> {
    switch (b.kind) {
      case 'row':
        return root.row;
      case 'run':
        return env.run ?? null;
      case 'form':
        return env.form ?? {};
      case 'actor':
        return root.actor;
      case 'calls':
        return env.calls ?? {};
      case 'lookup':
        return this.#lookup(ctx, env, b, root);
      case 'query':
        return this.#query(ctx, env, b, root, rowBudget);
      case 'schema':
        return this.#schema(ctx, env, b);
      default:
        return null;
    }
  }

  async #lookup(ctx: TenantContext, env: BindingEnv, b: Binding, root: TemplateRoot): Promise<RowView | null> {
    if (!b.table || !b.column) throw validationFailed('A lookup binding needs a table and a column');
    const { table, rctx } = await this.#viewableTable(ctx, env, b.table);
    const rendered = renderInputs(b.expr ?? null, root);

    // `id` is not a column of the generated table (no `FilterClause` for it): a lookup by row id is a read of that
    // row that answers null, not 404, when it is missing, archived or unreadable.
    if (b.column === 'id') {
      if (typeof rendered !== 'string' || !isUuid(rendered)) return null;
      try {
        const row = await this.rowsService.get(rctx, table, rendered);
        return row.archivedAt === null ? toRowView(row) : null;
      } catch (e) {
        if (e instanceof PlatformError && e.code === 'not_found') return null;
        throw e;
      }
    }
    if (rendered === null || rendered === undefined) return null; // nothing to match on

    const col = table.columnsByKey.get(b.column);
    const { op, list } = col ? lookupOp(col) : { op: 'eq' as FilterOp, list: false };
    const filter: FilterClause = { column: b.column, op, value: list ? [rendered] : rendered };

    // QueryService.list throws hidden_column / unknown_column itself for `filter.column`.
    const result = await this.queryService.list(rctx, table, { filters: [filter], limit: 1 });
    const row = result.rows[0];
    return row ? toRowView(row) : null;
  }

  async #query(ctx: TenantContext, env: BindingEnv, b: Binding, root: TemplateRoot, rowBudget: { used: number }): Promise<RowView[]> {
    if (!b.table) throw validationFailed('A query binding needs a table');
    const { table, rctx } = await this.#viewableTable(ctx, env, b.table);
    const filters: FilterClause[] = (b.filters ?? []).map((f) => ({ ...f, value: renderInputs(f.value, root) }));
    const limit = Math.min(b.limit ?? FUNCTION_LIMITS.maxRows, FUNCTION_LIMITS.maxRows);

    const rows: RowView[] = [];
    let after: string | undefined;
    // Page 500 at a time (Track L notes), never more than `limit` in total.
    for (;;) {
      const page = Math.min(500, limit - rows.length);
      if (page <= 0) break;
      const result = await this.queryService.list(rctx, table, { filters, sort: b.sort, limit: page, after });
      rows.push(...result.rows.map(toRowView));
      // The 5,000-row budget is actual rows returned, summed across every `query` binding (02 §3).
      rowBudget.used += result.rows.length;
      if (rowBudget.used > FUNCTION_LIMITS.maxRows) {
        throw new PlatformError('binding_limit', `Query bindings can return at most ${FUNCTION_LIMITS.maxRows} rows in total`);
      }
      if (!result.nextCursor) break;
      after = result.nextCursor;
    }
    return rows;
  }

  async #schema(ctx: TenantContext, env: BindingEnv, b: Binding): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of b.tables ?? []) {
      const { table, rctx, access } = await this.#viewableTable(ctx, env, key);
      const columns = visibleColumns(table, access);
      const { linkKeys, statuses } = await this.db.withTenant(rctx, async (tx) => ({
        linkKeys: await this.#tableKeys(tx, ctx.workspaceId, columns.flatMap((c) => (c.linkTableId ? [c.linkTableId] : []))),
        statuses: await this.#statuses(tx, ctx.workspaceId, table, access),
      }));
      // Fail closed (human decision, PR #22): `linkTable` is the linked table's key only when the actor can `view` it
      // (`#ctxFor`'s actor, cached per request by AccessService); a target outside this workspace, archived or unknown
      // has no key here, so it is null too.
      const linkViewable = new Map<string, boolean>();
      for (const id of linkKeys.keys()) {
        const actions = (await this.access.effectiveAccess(this.#ctxFor(ctx, env, id), id)).actions;
        linkViewable.set(id, actions.includes('view'));
      }
      out[key] = {
        columns: columns.map((c) => ({
          key: c.key,
          label: c.label,
          type: c.type,
          required: c.required,
          unique: c.unique,
          options: c.options,
          rules: c.rules,
          linkTable: c.linkTableId && linkViewable.get(c.linkTableId) ? (linkKeys.get(c.linkTableId) ?? null) : null,
        })),
        statuses,
      };
    }
    return out;
  }

  async #tableKeys(tx: Transaction<DB>, workspaceId: string, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = (
      await sql<{ id: string; key: string }>`
        select id, key from public.data_tables where workspace_id = ${workspaceId}::uuid and id = any(${ids}::uuid[]) and archived_at is null`.execute(tx)
    ).rows;
    return new Map(rows.map((r) => [r.id, r.key]));
  }

  /**
   * A status column's bound workflow (`table_workflows`) and the states of its PUBLISHED version -- the states a row's
   * status can hold (D syncs the column's options on publish; K's access reads transitions of the published version
   * only). A never-published workflow has `states: []`: its draft states are builder data, not a table reader's.
   * Columns hidden from the actor are left out.
   */
  async #statuses(tx: Transaction<DB>, workspaceId: string, table: TableMeta, access: ResolvedAccess): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const wf of table.table.workflows) {
      const col = [...table.columnsByKey.values()].find((c) => c.id === wf.statusColumnId);
      if (!col || isHidden(access.columns, col.key)) continue;
      const wfRow = (
        await sql<{ key: string; version_id: string | null }>`
          select w.key,
                 w.published_version_id as version_id
          from public.workflows w where w.workspace_id = ${workspaceId}::uuid and w.id = ${wf.workflowId}::uuid`.execute(tx)
      ).rows[0];
      if (!wfRow) continue;
      const states = wfRow.version_id
        ? (
            await sql<{ key: string; name: string; kind: StateKind }>`
              select key, name, kind from public.states
              where workspace_id = ${workspaceId}::uuid and version_id = ${wfRow.version_id}::uuid order by created_at, id`.execute(tx)
          ).rows
        : [];
      out[col.key] = { workflowKey: wfRow.key, states };
    }
    return out;
  }
}
