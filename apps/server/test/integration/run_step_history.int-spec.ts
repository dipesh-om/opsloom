import { randomUUID } from 'node:crypto';
import type { TenantContext } from '../../src/common/request-context';
import { RUN_SUMMARY, type RunSummaryPort } from '../../src/modules/rows/ports';
import { createTestApp, type TestApp } from '../support/app';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

// CE-L1: RUN_SUMMARY.history, the state path of a row's runs for one status column (read by the related views). Tags `[engine]`, `[security]`.

jest.setTimeout(60_000);

let t: TestApp;
let fx: BindingFixture;
let statusColumnId: string;
let port: RunSummaryPort;
beforeAll(async () => {
  t = await createTestApp();
  fx = await makeBindingFixture();
  statusColumnId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'status'`, [fx.purchaseRequests.id]))[0]!.id;
  port = t.app.get<RunSummaryPort>(RUN_SUMMARY);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: 'alice' | 'frank'): TenantContext => ({
  workspaceId: fx.ws,
  actor: { kind: 'user', userId: SEED.users[user], roles: user === 'alice' ? ['owner'] : ['member'], attributes: {} },
  requestId: `test-${randomUUID()}`,
});
const table = (): string => fx.purchaseRequests.id;
const start = async (row: string): Promise<string> => {
  const r = await as('alice').post(`/v1/tables/${table()}/rows/${row}/runs/${statusColumnId}`).send({ input: {} });
  expect(r.status).toBe(201);
  return (r.body as { id: string }).id;
};
const states = async (runId: string): Promise<{ draft: string; approved: string }> => {
  const r = await adminSql<{ key: string; id: string }>(`select s.key, s.id from public.states s join public.workflow_runs w on w.version_id = s.version_id where w.id = $1`, [runId]);
  return { draft: r.find((x) => x.key === 'draft')!.id, approved: r.find((x) => x.key === 'approved')!.id };
};
const move = (runId: string, ws: string, kind: string, to: string | null, at: string, id?: string) =>
  adminSql(
    `insert into public.run_history (workspace_id, ${id ? 'id, ' : ''}run_id, kind, to_state_id, actor_kind, note, input, created_at) values ($1, ${id ? '$6, ' : ''}$2, $3, $4, 'system', 'secret note', '{"x":"secret input"}'::jsonb, $5)`,
    id ? [ws, runId, kind, to, at, id] : [ws, runId, kind, to, at],
  );

describe('[engine] RUN_SUMMARY.history', () => {
  test('the state path, newest first, without note or input; entries that move no state are left out', async () => {
    const row = fx.prIds.south1;
    const run = await start(row);
    const s = await states(run);
    await adminSql(`update public.run_history set created_at = '2026-01-01T00:00:00Z' where run_id = $1`, [run]);
    await move(run, fx.ws, 'transition', s.approved, '2026-01-02T00:00:00Z');
    await move(run, fx.ws, 'assignment', null, '2026-01-03T00:00:00Z');
    const p = await port.history(ctxOf('alice'), table(), row, statusColumnId, { limit: 50 });
    expect(p.nextCursor).toBeNull();
    expect(p.items.map((i) => [i.kind, i.toState.key])).toEqual([['transition', 'approved'], ['start', 'draft']]);
    expect(p.items[0]).toMatchObject({ runId: run, runNo: expect.any(Number), at: '2026-01-02T00:00:00.000Z', actorKind: 'system', fromState: null });
    expect(Object.keys(p.items[0]!).sort()).toEqual(['actorId', 'actorKind', 'at', 'fromState', 'id', 'kind', 'runId', 'runNo', 'toState', 'transitionKey']);
    expect(JSON.stringify(p)).not.toMatch(/secret/);
  });

  test('keyset paging: pages stitch with no gap or repeat, also across equal timestamps and across runs', async () => {
    const row = fx.prIds.south2;
    const first = await start(row);
    await as('alice').post(`/v1/runs/${first}/cancel`).send({});
    await adminSql(`update public.table_workflows set restart_policy = 'when_final' where workspace_id = $1 and status_column_id = $2`, [fx.ws, statusColumnId]);
    const second = await start(row);
    const s = await states(second);
    await adminSql(`update public.run_history set created_at = '2026-02-01T00:00:00Z' where run_id = any($1::uuid[]) and to_state_id is not null`, [[first, second]]);
    for (const [i, id] of ['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000003'].entries()) {
      await move(second, fx.ws, 'transition', s.approved, '2026-03-01T00:00:00Z', id);
      await move(first, fx.ws, 'timer', s.draft, `2026-02-0${i + 2}T00:00:00Z`);
    }
    const all = await port.history(ctxOf('alice'), table(), row, statusColumnId, { limit: 200 });
    expect(all.items.length).toBeGreaterThanOrEqual(8);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const pg = await port.history(ctxOf('alice'), table(), row, statusColumnId, { limit: 3, ...(cursor ? { cursor } : {}) });
      seen.push(...pg.items.map((i) => i.id));
      if (!pg.nextCursor) break;
      cursor = pg.nextCursor;
    }
    expect(seen).toEqual(all.items.map((i) => i.id));
    expect(new Set(seen).size).toBe(seen.length);
    // newest first, ties by id descending
    expect(all.items.slice(0, 3).map((i) => i.id)).toEqual(['00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000001']);
    expect(new Set(all.items.map((i) => i.runId))).toEqual(new Set([first, second]));
  });

  test('[security] a reader who may not read the row\'s runs gets nothing; a bad cursor is validation_failed; foreign ids are empty', async () => {
    const row = fx.prIds.north1;
    await start(row);
    expect((await port.history(ctxOf('alice'), table(), row, statusColumnId, { limit: 10 })).items.length).toBe(1);
    expect(await port.history(ctxOf('frank'), table(), row, statusColumnId, { limit: 10 })).toEqual({ items: [], nextCursor: null });
    await expect(port.history(ctxOf('alice'), table(), row, statusColumnId, { limit: 10, cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await port.history(ctxOf('alice'), 'nope', row, statusColumnId, { limit: 10 })).toEqual({ items: [], nextCursor: null });
    expect(await port.history(ctxOf('alice'), table(), randomUUID(), statusColumnId, { limit: 10 })).toEqual({ items: [], nextCursor: null });
    expect(await port.history(ctxOf('alice'), table(), row, randomUUID(), { limit: 10 })).toEqual({ items: [], nextCursor: null });
  });
});
