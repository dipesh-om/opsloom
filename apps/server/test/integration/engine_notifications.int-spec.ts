import { sql } from 'kysely';
import { afterCommitMark, afterCommitRollbackTo } from '../../src/db/after-commit';
import { DbService } from '../../src/db/db.service';
import { NotificationsService } from '../../src/modules/collab/notifications.service';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

// E7: the engine's NOTIFICATIONS port is collab's NotificationsService: ONE realtime push per created notification, after the COMMIT,
// through afterCommit(tx, fn), one callback per create (a rolled-back savepoint drops only its own); nothing on rollback.
describe('[engine] NOTIFICATIONS (NotificationsService) realtime push', () => {
  let t: TestApp;
  let ws: string;
  let notifier: NotificationsService;
  let db: DbService;
  let push: jest.SpyInstance;
  const users = [SEED.users.alice, SEED.users.bob];
  const input = (userIds: string[]) => ({ userIds, kind: 'notify' as const, title: 'T', body: null, link: '/x' });

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    notifier = t.app.get(NotificationsService);
    db = t.app.get(DbService);
  });
  beforeEach(() => {
    push = jest.spyOn(t.app.get(RealtimeService), 'notifyUser').mockResolvedValue(undefined);
  });
  afterEach(() => push.mockRestore());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('two create calls in one transaction push once per notification, only after the commit', async () => {
    let ids: string[] = [];
    await db.withWorker(ws, 'req-n1', async (tx) => {
      ids = [...(await notifier.create(tx, ws, input([users[0]]))), ...(await notifier.create(tx, ws, input([users[1]])))];
      expect(push).not.toHaveBeenCalled();
    });
    expect(ids).toHaveLength(2);
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls.map((c) => [c[0], c[1], c[2]]).sort()).toEqual(
      [[ws, users[0], ids[0]], [ws, users[1], ids[1]]].sort(),
    );
  });

  test('a rolled-back savepoint pushes nothing for its rows, and a later create in the committing transaction still pushes', async () => {
    const kept: string[] = [];
    let dropped: string[] = [];
    await db.withWorker(ws, 'req-n5', async (tx) => {
      kept.push(...(await notifier.create(tx, ws, input([users[0]]))));
      await sql`savepoint sp1`.execute(tx);
      const mark = afterCommitMark(tx);
      dropped = await notifier.create(tx, ws, input([users[1]]));
      await sql`rollback to savepoint sp1`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      kept.push(...(await notifier.create(tx, ws, input([users[1]]))));
    });
    expect(kept).toHaveLength(2);
    expect(push.mock.calls.map((c) => c[2]).sort()).toEqual([...kept].sort());
    expect(push.mock.calls.map((c) => c[2])).not.toContain(dropped[0]);
  });

  test('a rolled-back transaction pushes nothing', async () => {
    await expect(
      db.withWorker(ws, 'req-n2', async (tx) => {
        await notifier.create(tx, ws, { ...input(users), title: 'RB' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(push).not.toHaveBeenCalled();
    expect(await adminSql(`select 1 from notifications where workspace_id = $1 and title = 'RB'`, [ws])).toHaveLength(0);
  });

  test('a failing push never fails the committed work, and nobody is pushed when nobody was notified', async () => {
    push.mockRejectedValue(new Error('secret row data'));
    await expect(db.withWorker(ws, 'req-n3', (tx) => notifier.create(tx, ws, input([users[0]])))).resolves.toHaveLength(1);
    push.mockClear();
    await db.withWorker(ws, 'req-n4', async (tx) => {
      await sql`select 1`.execute(tx);
      expect(await notifier.create(tx, ws, { ...input([users[0]]), excludeUserId: users[0] })).toEqual([]);
    });
    expect(push).not.toHaveBeenCalled();
  });
});
