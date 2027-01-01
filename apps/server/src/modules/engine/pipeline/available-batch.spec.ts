// AVAILBATCH failure isolation: one bad run is dropped (and logged) and never takes the page with it; a failed batch QUERY is thrown, never turned into
// "no tasks"; and `TasksService` answers a failed batch by checking that batch's runs one by one.
import { Logger } from '@nestjs/common';
import { PlatformError } from '../../../common/errors';
import { AvailableBatch } from './available-batch';
import { AvailableMemo } from './available-memo';
import { TasksService } from './tasks.service';
import * as facts from '../../access/transition-facts';

jest.mock('../../access/transition-facts', () => ({
  ...jest.requireActual('../../access/transition-facts'),
  loadRowsWithFlags: jest.fn(),
}));
jest.mock('../../rows/row-mapper', () => ({ toRowDTO: (_t: unknown, rec: Record<string, unknown>) => ({ values: rec }) }));

const WS = '00000000-0000-4000-8000-0000000000aa';
const ids = { a: '00000000-0000-4000-8000-000000000001', b: '00000000-0000-4000-8000-000000000002', c: '00000000-0000-4000-8000-000000000003' };
const TABLE = '00000000-0000-4000-8000-0000000000f1';
const ROW = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const ctx = { workspaceId: WS, requestId: 'r', actor: { kind: 'user', userId: 'u1', roles: ['approver'], attributes: {} } } as never;

const run = (id: string, n: number) => ({ id, workspace_id: WS, version_id: 'v1', workflow_id: 'wf', table_id: TABLE, row_id: ROW(n), status_column_id: 'sc', started_by: null, status: 'running', current_state_id: 's1' });
const transition = (condition: unknown) => ({ id: 't1', key: 'go', name: 'Go', from_state_id: 's1', to_state_id: 's2', is_automatic: false, system_only: false, allowed_roles: ['approver'], condition, hub_scope: null, require_assignee: false, four_eyes: null, form_version_id: null, bulk_capable: false, optional: false, checks: [], pre_calls: [] });

function build(runs: ReturnType<typeof run>[], t: ReturnType<typeof transition>) {
  // a query builder stub: every chained call returns itself, `execute` answers by table
  const chain = (name: string): unknown => new Proxy({}, { get: (_t, k) => (k === 'execute' ? async () => (name === 'transitions' ? [t] : runs) : () => chain(name)) });
  const tx = { selectFrom: (name: string) => chain(name) };
  const db = { withTenant: async (_c: unknown, fn: (x: unknown) => unknown) => fn(tx), withWorker: async (_w: string, _r: string, fn: (x: unknown) => unknown) => fn(tx) };
  const graphs = { load: async () => ({ states: [{ id: 's1', key: 'a' }, { id: 's2', key: 'b' }] }) };
  const catalog = { load: async () => ({ table: { id: TABLE, columns: [] }, columnsByKey: new Map() }) };
  const access = { effectiveAccessIn: async () => ({ actions: ['view', 'edit'], columns: {}, rowPredicate: {} }) };
  return new AvailableBatch(db as never, graphs as never, catalog as never, access as never);
}
const rowsFor = (...present: number[]) => new Map(present.map((n) => [ROW(n), { rec: { id: ROW(n), name: 'x' }, facts: { viewable: true, editable: true, createdBy: null } }]));

describe('[engine] AvailableBatch failure isolation', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test('a run whose condition is malformed is dropped and logged; the other run of the page is intact', async () => {
    (facts.loadRowsWithFlags as jest.Mock).mockResolvedValue(rowsFor(1, 2));
    const batch = build([run(ids.a, 1), { ...run(ids.b, 2), version_id: 'v2' }], transition({ '==': [{ rule: ['limit', {}] }, true] }));
    const memo = new AvailableMemo();
    const stateKeys = new Map([['s1', 'a'], ['s2', 'b']]);
    await memo.version('v2', async () => ({ stateKeys, transitions: [transition(null)] as never })); // run b's version has a sound transition
    const out = await batch.many(ctx, [ids.a, ids.b], memo);
    expect(out[0]).toBeNull();
    expect(out[1]?.map((x) => x.key)).toEqual(['go']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(`skipping run ${ids.a}`);
  });

  test('a run whose row went away between the scan and the check is dropped quietly, the others stay', async () => {
    (facts.loadRowsWithFlags as jest.Mock).mockResolvedValue(rowsFor(1)); // row 2 is gone
    const batch = build([run(ids.a, 1), run(ids.b, 2)], transition(null));
    const out = await batch.many(ctx, [ids.a, ids.b], new AvailableMemo());
    expect(out[0]?.map((x) => x.key)).toEqual(['go']);
    expect(out[1]).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  test('a run that went away is dropped, answers keep the caller order', async () => {
    (facts.loadRowsWithFlags as jest.Mock).mockResolvedValue(rowsFor(1, 2));
    const batch = build([run(ids.b, 2), run(ids.a, 1)], transition(null));
    const out = await batch.many(ctx, [ids.c, ids.a, ids.b], new AvailableMemo());
    expect(out.map((x) => (x === null ? null : x.map((t) => t.key)))).toEqual([null, ['go'], ['go']]);
  });

  test('a failed batch query is thrown, never answered as "no transitions"', async () => {
    (facts.loadRowsWithFlags as jest.Mock).mockRejectedValue(new Error('connection reset'));
    const batch = build([run(ids.a, 1)], transition(null));
    await expect(batch.many(ctx, [ids.a], new AvailableMemo())).rejects.toThrow('connection reset');
  });
});

describe('[engine] TasksService checks a failed batch one by one', () => {
  const svc = (batch: unknown, pipeline: unknown) => new TasksService({} as never, {} as never, {} as never, pipeline as never, batch as never, {} as never);
  const many = (s: TasksService, runIds: string[]) => (s as unknown as { availableMany(c: unknown, r: string[], m: AvailableMemo): Promise<unknown[]> }).availableMany(ctx, runIds, new AvailableMemo());
  const dto = { key: 'go', name: 'Go', toState: 'b', formVersionId: null, bulkCapable: false, optional: false, hasChecks: false, hasPreCalls: false };
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test('a batch answer is used as it is; a dropped run is an empty list', async () => {
    const available = jest.fn();
    expect(await many(svc({ many: async () => [[dto], null] }, { available }), [ids.a, ids.b])).toEqual([[dto], []]);
    expect(available).not.toHaveBeenCalled();
  });

  test('a failed batch falls back to the per-run path for exactly its runs, with an error log, and the page keeps its order', async () => {
    const available = jest.fn(async (_c: unknown, id: string, _o?: unknown) => {
      if (id === ids.b) throw new PlatformError('not_found', 'Not found');
      if (id === ids.c) throw new Error('bad condition');
      return [dto];
    });
    const out = await many(svc({ many: async () => Promise.reject(new Error('boom')) }, { available }), [ids.a, ids.b, ids.c]);
    expect(out).toEqual([[dto], [], []]);
    expect(available).toHaveBeenCalledTimes(3);
    expect(available.mock.calls[0][2]).toMatchObject({ knownReadable: true });
    expect((Logger.prototype.error as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/batched available-transitions failed for 3 runs/);
  });
});
