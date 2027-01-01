import { FanOutRunner } from './fan-out.runner';
import { hiddenAnywhere, lockHiddenForRows } from '../../rows/row-lock-hidden';

jest.mock('../../rows/row-lock-hidden', () => ({ hiddenAnywhere: jest.fn(), lockHiddenForRows: jest.fn() }));

const TABLE = '11111111-1111-4111-8111-111111111111';
const col = (key: string) => ({ id: `c-${key}`, key, physicalName: `c_${key}`, type: 'text', deletedAt: null });
const meta = { table: { id: TABLE, workspaceId: 'ws', workflows: [] }, columnsByKey: new Map([['code', col('code')], ['secret', col('secret')]]) };
const ctx = { workspaceId: 'ws', requestId: 'req' } as never;

function setup(rows: { id: string; values: Record<string, unknown> }[]) {
  const queued: { payload: { payload: { row: Record<string, unknown> } } }[] = [];
  const db = { withWorker: async (_ws: string, _req: unknown, fn: (tx: unknown) => unknown) => fn({}) };
  const query = { list: jest.fn(async () => ({ rows, nextCursor: null })) };
  const catalog = { load: jest.fn(async () => meta) };
  const jobs = { queueMany: jest.fn(async (_tx: unknown, specs: never[]) => (queued.push(...specs), { created: specs.length })), queue: jest.fn() };
  const runner = new FanOutRunner(db as never, query as never, catalog as never, jobs as never);
  const req = (cfg: Record<string, unknown>) => ({ job: { id: 'j', idempotencyKey: 'k', depth: 0 }, invokerId: 'inv', basePayload: {}, config: { tableId: TABLE, keyTemplate: 'r-{{rowId}}', columns: ['code', 'secret'], ...cfg }, scheduledFor: '2026-11-29T00:00:00Z', state: null, rootRunId: null });
  return { runner, queued, jobs, req };
}
const rows = [{ id: 'r1', values: { code: 'A', secret: 'S1' } }, { id: 'r2', values: { code: 'B', secret: 'S2' } }];

describe('[security] [access] [engine] fan-out at run time: an invoker not saved by a manager (no copyHidden)', () => {
  beforeEach(() => {
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
    (lockHiddenForRows as jest.Mock).mockReset().mockResolvedValue(new Map([['r1', new Set(['secret'])]]));
  });

  test('drops a row\'s state-hidden columns from the copy (a lock added after the save), keeps the others', async () => {
    const { runner, queued, req } = setup(rows);
    await runner.run(ctx, req({}));
    const byRow = Object.fromEntries(queued.map((q) => [(q.payload.payload as unknown as { rowId: string }).rowId, q.payload.payload.row]));
    expect(byRow.r1).toEqual({ code: 'A' });
    expect(byRow.r2).toEqual({ code: 'B', secret: 'S2' });
    expect(lockHiddenForRows).toHaveBeenCalledWith(expect.anything(), meta, { canManage: false }, { kind: 'user' }, expect.anything());
  });

  test('copyHidden (saved by a manager): nothing is dropped and no lock is read', async () => {
    const { runner, queued, req } = setup(rows);
    await runner.run(ctx, req({ copyHidden: true }));
    expect(queued.map((q) => q.payload.payload.row)).toEqual([{ code: 'A', secret: 'S1' }, { code: 'B', secret: 'S2' }]);
    expect(lockHiddenForRows).not.toHaveBeenCalled();
  });

  test('a filter on a state-hidden column fails the job for good and starts nothing; with copyHidden it runs', async () => {
    const f = [{ column: 'secret', op: 'eq', value: 'S1' }];
    const bad = setup(rows);
    await expect(bad.runner.run(ctx, bad.req({ filters: f }))).rejects.toMatchObject({ permanent: true, message: expect.stringContaining('[fanout_hidden_filter]') });
    expect(bad.jobs.queueMany).not.toHaveBeenCalled();
    const ev = setup(rows);
    await expect(ev.runner.run(ctx, ev.req({ fromEvent: { filterRowsBy: { secret: 'k' } } }))).rejects.toMatchObject({ permanent: true });
    const gate = setup(rows);
    await expect(gate.runner.run(ctx, gate.req({ ready: { tableId: TABLE, filters: f, minRows: 1, waitHours: 1 } }))).rejects.toMatchObject({ permanent: true });
    const ok = setup(rows);
    await ok.runner.run(ctx, ok.req({ filters: f, copyHidden: true }));
    expect(ok.jobs.queueMany).toHaveBeenCalled();
  });

  test('a filter on a readable column runs', async () => {
    const { runner, jobs, req } = setup(rows);
    await runner.run(ctx, req({ filters: [{ column: 'code', op: 'eq', value: 'A' }] }));
    expect(jobs.queueMany).toHaveBeenCalled();
  });
});
