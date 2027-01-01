import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import type { ColumnDTO, ColumnType, InflowSync, TableMeta } from '@wb/types';
import { InflowMatchResolver } from './match-resolver';
import type { MappedRecord } from './mapping';

const col = (key: string, type: ColumnType, o: Partial<ColumnDTO> = {}): ColumnDTO => ({
  id: `c_${key}`, tableId: 'tbl', key, label: key, type, position: 0, required: false, unique: false, defaultValue: null, options: {}, rules: {},
  width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, indexStatus: 'ready',
  calc: null, calcStatus: null, calcHiddenOverride: false, ...o,
});
const meta = (name: string, columns: ColumnDTO[]): TableMeta => ({ table: { id: `t_${name}`, name, recordPrefix: 'DRW', columns }, columnsByKey: new Map(columns.map((c) => [c.key, c])) }) as unknown as TableMeta;

const reference = col('reference', 'text', { unique: true });
const linked = meta('Drawdowns', [reference]);
const target = meta('Instalments', [col('drawdown', 'link', { linkTableId: 't_Drawdowns' })]);
const sync = { id: 's1', mapping: [{ source: '$.d', columnId: 'c_drawdown', matchBy: { columnId: 'c_reference' } }] } as unknown as InflowSync;
const pending = (ref: string): MappedRecord => ({ values: {}, errors: {}, skipped: false, key: null, hash: '', pending: { drawdown: ref } });

/** A resolver whose access decisions are the test's; `lookups` counts the statements it would send. */
function make(access: { actions: string[]; columns: Record<string, string> | null; view?: unknown }) {
  const tx = {};
  const calls = { actorFor: [] as string[], steps: [] as string[], access: 0 };
  const db = { withWorker: (_w: string, _r: string, fn: (t: unknown) => unknown) => fn(tx), withTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) };
  const catalog = { load: async (_tx: unknown, id: string) => (id === 't_Drawdowns' ? linked : target) };
  const steps = { actor: (id: string) => (calls.steps.push(id), { kind: 'sync-actor' }) };
  const accessService = { actorForUserIn: async (_tx: unknown, _ws: string, userId: string) => (calls.actorFor.push(userId), { kind: 'user', userId }) };
  const rowAccess = {
    effectiveAccessIn: async () => (calls.access++, { actions: access.actions, columns: access.columns ?? {}, rowPredicate: { view: access.view ?? null } }),
  };
  const r = new InflowMatchResolver(db as never, catalog as never, steps as never, accessService as never, rowAccess as never);
  return { r, calls };
}
const run = (r: InflowMatchResolver, startedBy: string | null, ref = 'DD-1') => r.resolve({ workspaceId: 'ws', requestId: 'rq', startedBy, sync, table: target, records: [pending(ref)] });
const outcome = (res: Awaited<ReturnType<InflowMatchResolver['resolve']>>, ref = 'dd-1') => res.resolutions.get('drawdown')?.get(ref);

describe('[inflow] match resolver: who looks up, and what they may see', () => {
  test('nothing pending: no access is read and no lookup is made', async () => {
    const { r, calls } = make({ actions: ['view'], columns: {} });
    const res = await r.resolve({ workspaceId: 'ws', requestId: 'rq', startedBy: 'u1', sync, table: target, records: [{ ...pending('x'), pending: {} }] });
    expect(res.resolutions.size).toBe(0);
    expect(calls.access).toBe(0);
  });

  test('a run looks up as the user who started it; with no starter it is the sync actor', async () => {
    const a = make({ actions: [], columns: {} });
    await run(a.r, 'u1');
    expect(a.calls.actorFor).toEqual(['u1']);
    expect(a.calls.steps).toEqual([]);
    const b = make({ actions: [], columns: {} });
    await run(b.r, null);
    expect(b.calls.steps).toEqual(['s1']);
    expect(b.calls.actorFor).toEqual([]);
  });

  test('no view on the linked table: "You can\'t see the table", never a lookup', async () => {
    const { r } = make({ actions: [], columns: {} });
    expect(outcome(await run(r, 'u1'))).toEqual({ error: `You can't see the "Drawdowns" table` });
  });

  test('the match column hidden from the actor: "You can\'t see <column>"', async () => {
    const { r } = make({ actions: ['view'], columns: { reference: 'hidden' } });
    expect(outcome(await run(r, 'u1'))).toEqual({ error: `You can't see reference on "Drawdowns"` });
  });

  test('the same decisions for a preview, as the caller', async () => {
    const { r } = make({ actions: [], columns: {} });
    const res = await r.forCaller({ workspaceId: 'ws', actor: { kind: 'user' }, requestId: 'rq' } as never, { sync, table: target, records: [pending('DD-1')] });
    expect(outcome(res)).toEqual({ error: `You can't see the "Drawdowns" table` });
  });
});

/** A Kysely that answers every statement with `rows` and records the SQL and parameters sent. */
function recordingDb(rows: Record<string, unknown>[]) {
  const sent: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(q: { sql: string; parameters: readonly unknown[] }): Promise<QueryResult<R>> => (sent.push(q), { rows: rows as R[] }),
    streamQuery: () => { throw new Error('unused'); },
  };
  const driver: Driver = { init: async () => {}, acquireConnection: async () => conn, beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {}, releaseConnection: async () => {}, destroy: async () => {} };
  const db = new Kysely<never>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver, createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
  return { db, sent };
}

describe('[inflow] match resolver: the lookup statement', () => {
  const withPhysical = (m: TableMeta): TableMeta => ({ ...m, schema: 'ws_1', physicalName: 't_drawdowns', schemaVersion: 1 }) as unknown as TableMeta;
  const linkedP = withPhysical(meta('Drawdowns', [{ ...reference, physicalName: 'c_ref' } as ColumnDTO]));

  function resolver(rows: Record<string, unknown>[], view: unknown = null) {
    const { db: tx, sent } = recordingDb(rows);
    const db = { withWorker: (_w: string, _r: string, fn: (t: unknown) => unknown) => fn(tx), withTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) };
    const catalog = { load: async (_tx: unknown, id: string) => (id === 't_Drawdowns' ? linkedP : target) };
    const steps = { actor: () => ({ kind: 'sync-actor' }) };
    const accessService = { actorForUserIn: async () => ({ kind: 'user' }) };
    const rowAccess = { effectiveAccessIn: async () => ({ actions: ['view'], columns: { reference: 'read' }, rowPredicate: { view } }) };
    return { r: new InflowMatchResolver(db as never, catalog as never, steps as never, accessService as never, rowAccess as never), sent };
  }
  const many = (refs: string[]) => ({ workspaceId: 'ws', requestId: 'rq', startedBy: 'u1', sync, table: target, records: refs.map(pending) });

  test('one statement per link column for the whole batch, however many records and repeated references', async () => {
    const { r, sent } = resolver([]);
    await r.resolve(many(['DD-1', 'DD-2', 'dd-1', 'DD-3', 'DD-2']));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.parameters[0]).toEqual(['DD-1', 'DD-2', 'dd-1', 'DD-3']); // a repeated reference is sent once
  });

  test('the starter\'s row scope is part of the statement; with no scope it is `true`', async () => {
    const scoped = resolver([], { sql: '"r"."c_x" = $1', params: ['A'] });
    await scoped.r.resolve(many(['DD-1']));
    expect(scoped.sent[0]!.sql).toContain('"r"."c_x" = $1');
    expect(scoped.sent[0]!.parameters).toContain('A');
    const open = resolver([]);
    await open.r.resolve(many(['DD-1']));
    expect(open.sent[0]!.sql).toContain('filter (where true)');
  });

  test('a reference with matches only outside the scope reads as no row; ambiguity counts every match', async () => {
    const { r } = resolver([
      { ord: '1', n_all: 1, n: 0, id: null, row_no: null, archived: null }, // exists, but not in the starter's scope
      { ord: '2', n_all: 2, n: 1, id: 'id-2', row_no: '2', archived: false }, // two rows, one visible
      { ord: '3', n_all: 1, n: 1, id: 'id-3', row_no: '3', archived: true },
      { ord: '4', n_all: 1, n: 1, id: 'id-4', row_no: '4', archived: false },
    ]);
    const res = await r.resolve(many(['A', 'B', 'C', 'D']));
    const out = res.resolutions.get('drawdown')!;
    expect(out.get('a')).toEqual({ error: expect.stringContaining('No row in "Drawdowns"') });
    expect(out.get('b')).toEqual({ error: expect.stringContaining('Two rows in "Drawdowns"') });
    expect(out.get('c')).toEqual({ error: expect.stringContaining('is archived') });
    expect(out.get('d')).toMatchObject({ rowId: 'id-4' });
  });
});
