import { Inject, Injectable } from '@nestjs/common';
import { validateCell, type ColumnDTO, type InflowSync, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { isVisible } from '../../../common/access/column-levels';
import { predicateSql } from '../../../common/access/predicate';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { displayId } from '../../rows/row-mapper';
import { physicalOf, uniqueModeOf } from '../../tables/ddl/column-types';
import { tableRef } from '../../tables/ddl/physical';
import { TableCatalog } from '../../tables/table-catalog';
import { InflowRunSteps } from '../runtime/run-steps';
import { applyMatches, matchKey, type MapLogic, type MappedRecord, type MatchMode, type MatchOutcome, type MatchResolutions } from './mapping';
import { matchReason } from './match-reasons';

export interface MatchResolution {
  resolutions: MatchResolutions;
  modes: Map<string /* column key */, MatchMode>;
}

const NONE: MatchResolution = { resolutions: new Map(), modes: new Map() };

/**
 * Resolves the references `mapRecord` left pending (a link column mapped with `matchBy`) to row ids: ONE query per link
 * column per call, as the actor whose reach decides what they may see (the run's starter, else the sync itself; the
 * caller for a preview). A reference the actor cannot reach is told apart from one that does not exist only by a
 * reason that quotes no row content.
 */
@Injectable()
export class InflowMatchResolver {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly steps: InflowRunSteps,
    private readonly accessService: AccessService,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  /** A run's mapped records with every reference resolved and sealed (records without a reference come back as they are). */
  async sealForRun(input: { workspaceId: string; requestId: string; startedBy: string | null; sync: InflowSync; table: TableMeta; records: MappedRecord[]; logic?: MapLogic }): Promise<MappedRecord[]> {
    const { resolutions, modes } = await this.resolve(input);
    return input.records.map((m) => (Object.keys(m.pending).length > 0 ? applyMatches(m, resolutions, modes, input.sync, input.table.table.columns, input.logic) : m));
  }

  /** A preview's records sealed as the caller, with what each reference found (`matches[i][columnKey]`) for display. */
  async sealForCaller(ctx: TenantContext, input: { sync: Pick<InflowSync, 'mapping' | 'upsertKeyColumnId'>; table: TableMeta; records: MappedRecord[]; logic?: MapLogic }): Promise<{ records: MappedRecord[]; matches: Array<Record<string, { from: string; rowId: string | null; display: string | null }>> }> {
    const { resolutions, modes } = await this.forCaller(ctx, input);
    const matches = input.records.map((m) =>
      Object.fromEntries(
        Object.entries(m.pending).map(([k, from]) => {
          const o = resolutions.get(k)?.get(matchKey(modes.get(k) ?? 'ci_trim', from));
          return [k, { from, rowId: o && 'rowId' in o ? o.rowId : null, display: o && 'rowId' in o ? (o.display ?? null) : null }];
        }),
      ),
    );
    const records = input.records.map((m) => (Object.keys(m.pending).length > 0 ? applyMatches(m, resolutions, modes, input.sync, input.table.table.columns, input.logic) : m));
    return { records, matches };
  }

  /** For a run: its own `withWorker` transaction (no transaction is open while a page is mapped). */
  async resolve(input: { workspaceId: string; requestId: string; startedBy: string | null; sync: InflowSync; table: TableMeta; records: MappedRecord[] }): Promise<MatchResolution> {
    if (!input.records.some((r) => Object.keys(r.pending).length > 0)) return NONE;
    const { workspaceId: ws } = input;
    return this.db.withWorker(ws, input.requestId, async (tx) => {
      const actor = input.startedBy !== null ? await this.accessService.actorForUserIn(tx, ws, input.startedBy) : this.steps.actor(input.sync.id);
      return this.#resolve(tx, ws, actor, input.sync, input.table, input.records);
    });
  }

  /** For a preview: the caller's own reach. */
  async forCaller(ctx: TenantContext, input: { sync: Pick<InflowSync, 'mapping'>; table: TableMeta; records: MappedRecord[] }): Promise<MatchResolution> {
    if (!input.records.some((r) => Object.keys(r.pending).length > 0)) return NONE;
    return this.db.withTenant(ctx, (tx) => this.#resolve(tx, ctx.workspaceId, ctx.actor, input.sync, input.table, input.records));
  }

  async #resolve(tx: Transaction<DB>, ws: string, actor: Actor, sync: Pick<InflowSync, 'mapping'>, table: TableMeta, records: MappedRecord[]): Promise<MatchResolution> {
    const resolutions: MatchResolutions = new Map();
    const modes = new Map<string, MatchMode>();
    const byId = new Map([...table.columnsByKey.values()].map((c) => [c.id, c]));
    for (const entry of sync.mapping) {
      const target = byId.get(entry.columnId);
      if (!entry.matchBy || !target || target.type !== 'link' || target.linkTableId === null) continue;
      const refs = [...new Set(records.map((r) => r.pending[target.key]).filter((v): v is string => v !== undefined))];
      if (refs.length === 0) continue;
      const linked = await this.#load(tx, ws, target.linkTableId);
      const matchColumn = linked ? [...linked.columnsByKey.values()].find((c) => c.id === entry.matchBy!.columnId) : undefined;
      // a match column that went away or lost its unique mode since the save is refused at run start; here it only reads as "not there"
      const mode = (matchColumn && uniqueModeOf(matchColumn.type)) ?? 'ci_trim';
      modes.set(target.key, mode);
      const out = new Map<string, MatchOutcome>();
      resolutions.set(target.key, out);
      const refKey = (ref: string): string => matchKey(mode, ref);
      const all = (kind: 'no_table' | 'no_column'): void => {
        for (const ref of refs) out.set(refKey(ref), { error: matchReason(kind, linked?.table.name ?? '', matchColumn?.label ?? '', ref) });
      };
      if (!linked || !matchColumn) {
        for (const ref of refs) out.set(refKey(ref), { error: matchReason('no_table', linked?.table.name ?? 'linked', '', ref) });
        continue;
      }
      if (!this.access.effectiveAccessIn) throw new PlatformError('internal', 'The access port cannot resolve access inside a transaction');
      const access = await this.access.effectiveAccessIn(tx, actor, linked.table.id);
      if (!access.actions.includes('view')) {
        all('no_table');
        continue;
      }
      if (!isVisible(access.columns, matchColumn.key)) {
        all('no_column');
        continue;
      }
      await this.#lookup(tx, linked, matchColumn, mode, access.rowPredicate.view ?? null, refs, refKey, out);
    }
    return { resolutions, modes };
  }

  async #load(tx: Transaction<DB>, ws: string, tableId: string): Promise<TableMeta | null> {
    try {
      return await this.catalog.load(tx, tableId, { workspaceId: ws });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return null;
      throw e;
    }
  }

  /** One statement: the references as a typed array joined to the table, so the match column's own index serves the compare. */
  async #lookup(
    tx: Transaction<DB>,
    linked: TableMeta,
    column: ColumnDTO & { physicalName: string },
    mode: MatchMode,
    view: Parameters<typeof predicateSql>[0] | null,
    refs: string[],
    refKey: (ref: string) => string,
    out: Map<string, MatchOutcome>,
  ): Promise<void> {
    const name = linked.table.name;
    const probes: Array<{ ref: string; value: string }> = [];
    for (const ref of refs) {
      if (mode === 'ci_trim') {
        probes.push({ ref, value: ref });
        continue;
      }
      const cell = validateCell(column, ref);
      if (!cell.ok) out.set(refKey(ref), { error: `${column.label} is not a valid ${column.type}` });
      else probes.push({ ref, value: String(cell.value) });
    }
    if (probes.length === 0) return;
    const ref = tableRef(linked);
    const c = sql.id('r', column.physicalName);
    const values = probes.map((p) => p.value);
    const typed = mode === 'ci_trim' ? sql`${values}::text[]` : sql`${values}::text[]::${sql.raw(physicalOf(column.type).pgType)}[]`;
    const compare = mode === 'ci_trim' ? sql`lower(btrim(${c})) = lower(btrim(u.v))` : sql`${c} = u.v`;
    const vis = view ? predicateSql(view) : sql`true`;
    const rows = await sql<{ ord: string; n_all: number; n: number; id: string | null; row_no: string | null; archived: boolean | null }>`
      select u.ord::text as ord, count(*)::int as n_all, (count(*) filter (where ${vis}))::int as n,
        min(r.id::text) filter (where ${vis}) as id, (min(r.row_no) filter (where ${vis}))::text as row_no,
        bool_or(r.archived_at is not null) filter (where ${vis}) as archived
      from unnest(${typed}) with ordinality as u(v, ord)
      join ${ref.rel} r on ${compare}
      where ${ref.guard}
      group by u.ord`.execute(tx);
    // Ambiguity is counted over every row the reference matches, not only the ones in the starter's scope (otherwise a
    // duplicate would silently link the one visible row). When none of the matches is in scope it reads as "no row".
    const hits = new Map<number, Array<{ id: string; rowNo: string; archived: boolean }>>();
    for (const r of rows.rows) {
      if (r.n === 0) continue;
      hits.set(Number(r.ord) - 1, Array.from({ length: r.n_all }, () => ({ id: r.id!, rowNo: r.row_no!, archived: r.archived === true })));
    }
    probes.forEach((p, i) => {
      const found = hits.get(i) ?? [];
      const key = refKey(p.ref);
      if (found.length === 0) out.set(key, { error: matchReason('none', name, column.label, p.ref) });
      else if (found.length > 1) out.set(key, { error: matchReason('two', name, column.label, p.ref) });
      else if (found[0]!.archived) out.set(key, { error: matchReason('archived', name, column.label, p.ref) });
      else out.set(key, { rowId: found[0]!.id, display: displayId(linked.table.recordPrefix, Number(found[0]!.rowNo)) });
    });
  }
}
