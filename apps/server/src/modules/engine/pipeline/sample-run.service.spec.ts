import type { TenantContext } from '../../../common/request-context';
import { SampleRunService } from './sample-run.service';

jest.mock('./sample-eval', () => ({
  evaluateSample: jest.fn(async () => {
    now += 40_000; // each sample "takes" 40 s
    return { stages: [], committed: true };
  }),
}));

let now = 0;

describe('[engine] SampleRunService suite budget', () => {
  afterEach(() => jest.restoreAllMocks());

  test('samples not started within the suite budget are skipped, never failed; the audit counts them', async () => {
    now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const sample = (n: number) => ({ sample: { id: `00000000-0000-4000-8000-00000000000${n}`, name: `s${n}`, transition_key: 'go', from_run: false, row_snapshot: {}, input: {}, actor: {}, recorded_calls: {}, expected: {} }, full: true });
    const audit = jest.fn(async () => undefined);
    const samples = { forRun: async () => [sample(1), sample(2), sample(3)], takeRunToken: async () => undefined, auditRun: audit };
    const tx = {
      selectFrom: () => ({ select: () => ({ where: function () { return this; }, orderBy: function () { return this; }, limit: function () { return this; }, executeTakeFirst: async () => ({ id: 'v1' }) }) }),
    };
    const db = { withTenantRead: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) };
    const graphs = { load: async () => ({ workflow: { id: 'wf', key: 'wf' }, transitions: [] }), rows: async () => ({ transitions: [{ key: 'go' }] }) };
    const svc = new SampleRunService(db as never, samples as never, {} as never, graphs as never);
    const out = await svc.run({ workspaceId: 'ws', actor: { userId: 'u' } } as unknown as TenantContext, 'wf', {});
    expect(out.map((r) => r.outcome)).toEqual(['pass', 'pass', 'skipped']); // 40 s, 80 s (still within 60 s when started), then over
    expect(audit).toHaveBeenCalledWith(expect.anything(), 'wf', expect.objectContaining({ outcomes: { pass: 2, fail: 0, stale: 0, restricted: 0, skipped: 1 } }));
  });
});
