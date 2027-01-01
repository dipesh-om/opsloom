import { Logger } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { CalcBackfillConsumer } from '../tables/ddl/calc-backfill.consumer';
import { CalcRecomputeConsumer } from './calc-recompute.consumer';

// Track R Task 50 re-review: the server log of a failed calc job names the class of the failure, never the error text (a Postgres
// error embeds the offending cell value: `Key (c_x)=(secret) already exists`).

const ID = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const SECRET = 'top-secret-cell-value';
const pgError = (): Error => Object.assign(new Error(`duplicate key value violates unique constraint "x" DETAIL: Key (c_x)=(${SECRET}) already exists.`), { code: '23505' });
const msg = (kind: string, payload: unknown): QueueMessage => ({ workspaceId: ID, kind, jobId: ID, idempotencyKey: 'key-1', depth: 0, rootRunId: null, payload });
const failingDb = { withWorker: () => Promise.reject(pgError()) } as never;
const ctx = { requestId: 'r', signal: new AbortController().signal } as never;

describe('[rules] [security] calc job logs carry no error text', () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    for (const m of ['warn', 'error', 'log', 'debug', 'verbose'] as const) jest.spyOn(Logger.prototype, m).mockImplementation(((...a: unknown[]) => void logged.push(a.map(String).join(' '))) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  test('calc_recompute logs the failure code, not the message', async () => {
    const c = new CalcRecomputeConsumer(failingDb, {} as never, {} as never, {} as never, {} as never, {} as never);
    const prepared = await c.prepare({} as never, msg('calc_recompute', { tableId: ID, columnKey: 'gross', fromDate: null, ruleKey: null, versionNo: null, calcHash: null, afterId: null }));
    await expect(c.perform(prepared, ctx)).rejects.toThrow('calc_recompute_failed (pg_23505)');
    expect(logged.join('\n')).toContain('pg_23505');
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  test('calc_backfill logs the failure code, not the message', async () => {
    const c = new CalcBackfillConsumer(failingDb, {} as never, {} as never, {} as never);
    const prepared = await c.prepare({} as never, msg('calc_backfill', { tableId: ID, columnId: ID, runId: ID, calcHash: 'a'.repeat(32), afterId: null }));
    await expect(c.perform(prepared, ctx)).rejects.toThrow('calc_backfill_failed (pg_23505)');
    expect(logged.join('\n')).toContain('pg_23505');
    expect(logged.join('\n')).not.toContain(SECRET);
  });
});
