import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import type { DbService } from '../../../db/db.service';
import type { RunAccess } from './run-access';
import type { RunMove } from './run-move';
import { RunsService } from './runs.service';

// The id-less trigger rows of a run detail (the wb#935 review, F2): the run's context, each history entry, and each event of an unbound run can
// hold the trigger row without the ids of its table and row. For a reader who is not an owner / admin such a snapshot is dropped unless the
// reader manages every table the run's workflow touches, and that answer (one `effectiveAccess` per table) is the same for the whole request:
// it is asked once, not once per snapshot.

const WS = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const RUN = '0199a0b2-7c1e-7d3a-9f00-0000000000dd';
const WORKFLOW = '0199a0b2-7c1e-7d3a-9f00-0000000000ff';
const TRIGGER_ROW = { name: 'secret' };

const HISTORY = 3;
const EVENTS = 2;

/** A transaction over a fake driver: the run exists with an id-less trigger row in its context, `HISTORY` history entries and `EVENTS` unbound events, each holding one. */
function fakeTx(snapshot: Record<string, unknown> = { row: TRIGGER_ROW }, historyInputs: Record<string, unknown>[] = []): never {
  class Conn {
    async executeQuery(q: CompiledQuery) {
      const text = q.sql.trim().replace(/\s+/g, ' ');
      if (text.startsWith('select id, workflow_id as "workflowId"')) return { rows: [{ id: RUN, workflowId: WORKFLOW, tableId: null, rowId: null, startedBy: null }] };
      if (text.includes('r.context')) {
        return { rows: [{ id: RUN, runNo: 1, workflowId: WORKFLOW, workflowName: 'wf', status: 'running', stateKey: 's', stateName: 'S', tableId: null, rowId: null, statusColumnId: null, startedBy: null, startedAt: 'x', updatedAt: 'x', context: snapshot }] };
      }
      if (text.includes('"parentRunId"')) return { rows: [{ parentRunId: null, rootRunId: RUN, depth: 0 }] };
      if (text.includes('from public.run_history h')) {
        return { rows: Array.from({ length: HISTORY }, (_, i) => ({ id: `h${i}`, kind: 'start', fromKey: null, fromName: null, toKey: null, toName: null, transitionKey: null, actorKind: 'user', actorId: null, note: null, input: historyInputs[i] ?? snapshot, changes: null, steps: [], createdAt: 'x' })) };
      }
      if (text.includes('from public.events')) {
        return { rows: Array.from({ length: EVENTS }, (_, i) => ({ id: `e${i}`, source: 'run', type: 't', emitterId: null, runId: RUN, rootRunId: RUN, depth: 0, tableId: null, rowId: null, payload: snapshot, createdAt: 'x' })) };
      }
      return { rows: [] };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncIterableIterator<never> {
      throw new Error('no streaming');
    }
  }
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return new Conn() as never;
    }
  }
  return new Kysely<Record<string, never>>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
  }) as never;
}

function setup(roles: string[], manages: boolean, snapshot?: Record<string, unknown>, historyInputs?: Record<string, unknown>[]) {
  const managesRunTables = jest.fn(async () => manages);
  const hiddenColumns = jest.fn(async (..._a: unknown[]) => new Set<string>());
  const access = { canRead: async () => true, hiddenColumns, managesRunTables } as unknown as RunAccess;
  const tx = fakeTx(snapshot, historyInputs);
  const db = { withTenantRead: (_c: unknown, f: (t: never) => Promise<unknown>) => f(tx) } as unknown as DbService;
  const ctx = { workspaceId: WS, requestId: 'r', actor: { kind: 'user', userId: '0199a0b2-7c1e-7d3a-9f00-0000000000c1', roles, attributes: {} } } as unknown as TenantContext;
  return { service: new RunsService(db, access, {} as RunMove), ctx, managesRunTables, hiddenColumns };
}

// A run whose trigger row names its table and row (the id path of `#snapshotHidden`): the context, every history entry and every unbound event hold it.
const TABLE = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';
const ROW_ID = '0199a0b2-7c1e-7d3a-9f00-000000000001';
const WITH_IDS = { tableId: TABLE.toUpperCase(), rowId: ROW_ID, row: TRIGGER_ROW }; // upper-case table id: the key is the lower-cased pair, as the call is
/** The calls of `hiddenColumns` that name the trigger row (not the run's own, unbound, ref). */
const askedForRow = (m: jest.Mock) => m.mock.calls.filter((c) => (c[1] as { rowId?: string }).rowId === ROW_ID);

describe('[engine] the id-less trigger rows of a run detail', () => {
  test('[core] a reader who is not an owner or admin costs one manages-the-tables answer for the whole run, not one per snapshot', async () => {
    const { service, ctx, managesRunTables } = setup([], false);
    await service.get(ctx, RUN);
    // the context, every history entry and every unbound event hold an id-less trigger row: 1 + HISTORY + EVENTS snapshots, one answer
    expect(managesRunTables).toHaveBeenCalledTimes(1);
  });

  test('[core] the answer for the reader is unchanged: a reader who does not manage the tables loses the snapshot everywhere, one who does keeps it', async () => {
    const dropped = setup([], false);
    const d = await dropped.service.get(dropped.ctx, RUN);
    expect(d.context).not.toHaveProperty('row');
    for (const h of d.history) expect(h.input).not.toHaveProperty('row');
    for (const e of d.events) expect(e.payload).not.toHaveProperty('row');

    const kept = setup([], true);
    const k = await kept.service.get(kept.ctx, RUN);
    expect(k.context).toHaveProperty('row', TRIGGER_ROW);
    expect(k.history).toHaveLength(HISTORY);
    for (const h of k.history) expect(h.input).toHaveProperty('row', TRIGGER_ROW);
    expect(k.events).toHaveLength(EVENTS);
    for (const e of k.events) expect(e.payload).toHaveProperty('row', TRIGGER_ROW);
  });

  test('[core] the answer is kept for one request only: two reads on the same service each see their own answer, in either order', async () => {
    // RunsService is a singleton: a cache held on the instance would hand the first reader's answer to the next request
    for (const [first, second] of [[false, true], [true, false]] as const) {
      const { service, ctx, managesRunTables } = setup([], first);
      const a = await service.get(ctx, RUN);
      expect('row' in a.context).toBe(first);
      managesRunTables.mockImplementation(async () => second);
      const b = await service.get(ctx, RUN);
      expect('row' in b.context).toBe(second);
      for (const h of b.history) expect('row' in (h.input as object)).toBe(second);
      for (const e of b.events) expect('row' in (e.payload as object)).toBe(second);
      expect(managesRunTables).toHaveBeenCalledTimes(2); // once per read
    }
  });

  test('[core] the trigger row of the id path is resolved once per request, however many entries hold it', async () => {
    const { service, ctx, hiddenColumns } = setup([], false, WITH_IDS);
    await service.get(ctx, RUN);
    // the context, 3 history entries and 2 events all name one table and row: 1 + HISTORY + EVENTS snapshots, one resolution
    expect(askedForRow(hiddenColumns)).toHaveLength(1);
  });

  test('[core] the answer for the reader is unchanged on the id path: the hidden column is masked everywhere for a reader, kept for a manager', async () => {
    const reader = setup([], false, WITH_IDS);
    reader.hiddenColumns.mockImplementation(async (...a: unknown[]) => ((a[1] as { rowId?: string }).rowId === ROW_ID ? new Set(['name']) : new Set<string>()));
    const d = await reader.service.get(reader.ctx, RUN);
    expect((d.context as { row: object }).row).not.toHaveProperty('name');
    for (const h of d.history) expect((h.input as { row: object }).row).not.toHaveProperty('name');
    for (const e of d.events) expect((e.payload as { row: object }).row).not.toHaveProperty('name');

    const manager = setup(['admin'], false, WITH_IDS); // nothing hidden from a manager
    const m = await manager.service.get(manager.ctx, RUN);
    expect((m.context as { row: object }).row).toHaveProperty('name', 'secret');
    for (const h of m.history) expect((h.input as { row: object }).row).toHaveProperty('name', 'secret');
    for (const e of m.events) expect((e.payload as { row: object }).row).toHaveProperty('name', 'secret');
  });

  test('[core] the resolved row is kept for one request only: two reads on the same service each see their own answer, in either order', async () => {
    for (const [first, second] of [[true, false], [false, true]] as const) {
      const { service, ctx, hiddenColumns } = setup([], false, WITH_IDS);
      const answer = (hidden: boolean) => async (...a: unknown[]) => ((a[1] as { rowId?: string }).rowId === ROW_ID && hidden ? new Set(['name']) : new Set<string>());
      hiddenColumns.mockImplementation(answer(first));
      const a = await service.get(ctx, RUN);
      expect('name' in (a.context as { row: object }).row).toBe(!first);
      hiddenColumns.mockImplementation(answer(second));
      const b = await service.get(ctx, RUN);
      expect('name' in (b.context as { row: object }).row).toBe(!second);
      for (const h of b.history) expect('name' in (h.input as { row: object }).row).toBe(!second);
      expect(askedForRow(hiddenColumns)).toHaveLength(2); // once per read
    }
  });

  test('[core] the memo is keyed by table and row: a snapshot of another row, or of the same row id in another table, is not masked by the first one resolved', async () => {
    const OTHER_ROW = '0199a0b2-7c1e-7d3a-9f00-000000000002';
    const OTHER_TABLE = '0199a0b2-7c1e-7d3a-9f00-0000000000b2';
    const a = { tableId: TABLE, rowId: ROW_ID, row: { name: 'a' } }; // the context (resolved first) and the last history entry and the events
    const sameTableOtherRow = { tableId: TABLE, rowId: OTHER_ROW, row: { name: 'b1' } };
    const otherTableSameRow = { tableId: OTHER_TABLE, rowId: ROW_ID, row: { name: 'b2' } };
    const { service, ctx, hiddenColumns } = setup([], false, a, [sameTableOtherRow, otherTableSameRow]);
    // the column is hidden for the two other (table, row) pairs only
    hiddenColumns.mockImplementation(async (...args: unknown[]) => {
      const r = args[1] as { tableId?: string; rowId?: string };
      return r.tableId === TABLE && r.rowId === ROW_ID ? new Set<string>() : r.rowId === OTHER_ROW || r.tableId === OTHER_TABLE ? new Set(['name']) : new Set<string>();
    });
    const d = await service.get(ctx, RUN);
    const nameOf = (v: unknown) => ((v as { row: Record<string, unknown> }).row ?? {}).name;
    expect(nameOf(d.context)).toBe('a'); // A keeps it
    expect(nameOf(d.history[0]!.input)).toBeUndefined(); // B1 loses it: another row of the same table
    expect(nameOf(d.history[1]!.input)).toBeUndefined(); // B2 loses it: the same row id in another table
    expect(nameOf(d.history[2]!.input)).toBe('a');
    for (const e of d.events) expect(nameOf(e.payload)).toBe('a');
    const pairs = hiddenColumns.mock.calls.map((c) => `${(c[1] as { tableId?: string }).tableId}:${(c[1] as { rowId?: string }).rowId}`).filter((k) => !k.startsWith('null') && !k.startsWith('undefined'));
    expect([...pairs].sort()).toEqual([`${TABLE}:${ROW_ID}`, `${TABLE}:${OTHER_ROW}`, `${OTHER_TABLE}:${ROW_ID}`].sort()); // once per (table, row) pair
  });

  test('[core] an owner or admin keeps the snapshot and is never asked', async () => {
    const { service, ctx, managesRunTables } = setup(['admin'], false);
    const d = await service.get(ctx, RUN);
    expect(d.context).toHaveProperty('row', TRIGGER_ROW);
    expect(managesRunTables).not.toHaveBeenCalled();
  });
});
