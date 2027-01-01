import { Logger } from '@nestjs/common';
import { uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { InflowRunNotifier } from '../../src/modules/inflow/runtime/run-notify';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { createTestApp, type TestApp } from '../support/app';
import { closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { captureRealtime, type Emitted } from '../support/realtime-capture';

// Inflow run pushes ride N's afterCommit hook: one `inflow_run_changed` per (transaction, run), only once the
// transaction committed, best-effort when the broadcast fails.

describe('[inflow] run realtime push (after commit)', () => {
  let t: TestApp;
  let db: DbService;
  let notifier: InflowRunNotifier;
  let realtime: RealtimeService;
  let ws: string;

  let emitted: Emitted[] = [];
  const pushes = async (runId: string): Promise<number> => emitted.filter((e) => e.event === 'inflow_run_changed' && e.payload.run_id === runId).length;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    emitted = captureRealtime(t.app);
    notifier = t.app.get(InflowRunNotifier);
    realtime = t.app.get(RealtimeService);
    ws = (await makeWorkspace('alice')).id;
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  }, 120_000);

  test('the push happens after the commit, not inside the transaction', async () => {
    const runId = uuidv7();
    const spy = jest.spyOn(realtime, 'notifyInflowRun');
    await db.withWorker(ws, 'test-notify', async (tx) => {
      notifier.notifyRun(tx, ws, runId);
      expect(spy).not.toHaveBeenCalled();
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(ws, runId, null); // a job's withWorker tracks no commit LSN
    expect(await pushes(runId)).toBe(1);
  });

  test('a rolled-back transaction sends nothing', async () => {
    const runId = uuidv7();
    const spy = jest.spyOn(realtime, 'notifyInflowRun');
    await expect(
      db.withWorker(ws, 'test-notify-rollback', async (tx) => {
        notifier.notifyRun(tx, ws, runId);
        throw new Error('page failed');
      }),
    ).rejects.toThrow('page failed');
    expect(spy).not.toHaveBeenCalled();
    expect(await pushes(runId)).toBe(0);
  });

  test('several announcements of one run in one transaction coalesce into one push; another run gets its own', async () => {
    const a = uuidv7();
    const b = uuidv7();
    const spy = jest.spyOn(realtime, 'notifyInflowRun');
    await db.withWorker(ws, 'test-notify-coalesce', async (tx) => {
      notifier.notifyRun(tx, ws, a);
      notifier.notifyRun(tx, ws, a);
      notifier.notifyRun(tx, ws, b);
      notifier.notifyRun(tx, ws, a);
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await pushes(a)).toBe(1);
    expect(await pushes(b)).toBe(1);
    // a later transaction is independent
    await db.withWorker(ws, 'test-notify-again', async (tx) => notifier.notifyRun(tx, ws, a));
    expect(await pushes(a)).toBe(2);
  });

  test('a failing broadcast is logged at warn without the error text and does not break the commit', async () => {
    const runId = uuidv7();
    jest.spyOn(realtime, 'notifyInflowRun').mockRejectedValue(Object.assign(new Error('row data: secret-cell-value'), { code: 'XX000' }));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const out = await db.withWorker(ws, 'test-notify-fail', async (tx) => {
      notifier.notifyRun(tx, ws, runId);
      return 'committed';
    });
    expect(out).toBe('committed');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('inflow_run_changed push failed');
    expect(logged).toContain(runId);
    expect(logged).not.toContain('secret-cell-value');
  });
});
