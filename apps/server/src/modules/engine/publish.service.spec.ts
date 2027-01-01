import { hasOpenRuns } from './publish.service';

const tx = (row: unknown) => {
  const calls: unknown[][] = [];
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'where', 'limit']) q[m] = (...a: unknown[]) => (calls.push([m, ...a]), q);
  q.executeTakeFirst = async () => row;
  return { tx: { selectFrom: (t: string) => (calls.push(['from', t]), q) } as never, calls };
};

describe('[rules] archived version rule usages', () => {
  test('[rules] a version with a running run is open, so its usages are kept; with none they are cleared', async () => {
    const open = tx({ id: 'r1' });
    expect(await hasOpenRuns(open.tx, 'ws', 'v1')).toBe(true);
    expect(open.calls).toEqual(expect.arrayContaining([['from', 'workflow_runs'], ['where', 'version_id', '=', 'v1'], ['where', 'status', '=', 'running']]));
    expect(await hasOpenRuns(tx(undefined).tx, 'ws', 'v1')).toBe(false);
  });
});
