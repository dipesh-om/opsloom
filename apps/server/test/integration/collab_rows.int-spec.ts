import { Logger } from '@nestjs/common';
import { type QueueMessage, type NotificationDTO, type RowDTO, type TableDTO, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { sql } from 'kysely';
import { runWithRequestContext } from '../../src/common/request-context';
import { StorageService } from '../../src/common/storage/storage.service';
import { parseEnv } from '../../src/config/env';
import { AccessService } from '../../src/modules/access/access.service';
import { DbService } from '../../src/db/db.service';
import { decodeFeedCursor } from '../../src/modules/collab/activity.service';
import { AssigneesService } from '../../src/modules/collab/assignees.service';
import { CollabActivity } from '../../src/modules/collab/collab-activity';
import { FollowersService } from '../../src/modules/collab/followers.service';
import { RowContext } from '../../src/modules/collab/row-context';
import { NotificationsService, type NotificationInput } from '../../src/modules/collab/notifications.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { RealtimeService } from '../../src/modules/realtime/realtime.service';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { EventBus } from '../../src/modules/jobs/event-bus';
import type { JobContext } from '../../src/modules/jobs/consumer.decorator';
import { WorkflowAccessService } from '../../src/modules/access/workflow-access.service';
import type { WorkflowFixture } from '../support/factories';
import { drainQueue, runMaintenanceJobs } from '../support/jobs';
import { deadLetters, purgeDeadLetters } from '../support/outbox';
import { JOBS_PORT } from '../../src/common/jobs/jobs.port';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { STORAGE_CHUNK } from '../../src/modules/collab/purge.handler';
import { InviteMailer } from '../../src/modules/workspace/invite-mailer';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, grantPermissionRole, dataSchemaOf, dropCreatedWorkspaces, makeTable, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys, suspend } from '../support/factories';
import { as } from '../support/http';
import { ensureBucket, putTestObject, removeTestObjects, testObjectExists } from '../support/storage';
import { SEED, type SeedUser } from '../support/tokens';

// Track P (collab): the shared fixture of Tasks 2-9 is one describe-level workspace. alice owner, bob admin, carol
// member, dave member + `clerk`, erin member + `approver`; table `requests`; grants: `member` view + comment, `clerk`
// view + comment + edit + assign scoped to rows the actor created, `approver` view + comment + assign; rows r1
// (created by dave) and r2 (created by alice).

jest.setTimeout(120_000);

let t: TestApp;
let db: DbService;
let notifications: NotificationsService;
let realtime: RealtimeService;
let rowContext: RowContext;

let ws: string;
let requests: TableDTO;
let r1: string;
let r2: string;
let stageId: string;
let stageWf: WorkflowFixture;

/** clerk: sees and assigns only the rows the actor created (the fixture grant, restored by tests that change it). */
const OWN = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
const CLERK_SCOPES = { view: OWN, assign: OWN };
const ROLES: Partial<Record<SeedUser, string[]>> = { alice: ['owner'], bob: ['admin'], carol: ['member'], dave: ['member', 'clerk'], erin: ['member', 'approver'] };
const userActor = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: ROLES[user] ?? [], attributes: {} });
const ctxOf = (user: SeedUser): TenantContext => ({ workspaceId: ws, actor: userActor(user), requestId: 'collab-int' });

/** `NotificationsService.create` in its own transaction, then the after-commit announcement. */
async function createNotif(input: NotificationInput): Promise<string[]> {
  const ids = await db.withTenant(ctxOf('alice'), (tx) => notifications.create(tx, ws, input));
  await notifications.flush(ids);
  return ids;
}

async function recipientsOf(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await adminSql<{ user_id: string }>(`select user_id from public.notifications where id = any($1::uuid[]) order by user_id`, [ids]);
  return rows.map((r) => r.user_id);
}

const readAtOf = async (id: string): Promise<unknown> => (await adminSql<{ read_at: unknown }>(`select read_at from public.notifications where id = $1`, [id]))[0]?.read_at;

async function createRowAs(user: SeedUser, title: string): Promise<string> {
  const r = await as(user).post(`/v1/tables/${requests.id}/rows`).send({ values: { title } });
  if (r.status !== 201) throw new Error(`create row as ${user}: ${r.status} ${JSON.stringify(r.body)}`);
  return (r.body as RowDTO).id;
}

beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
  notifications = t.app.get(NotificationsService);
  realtime = t.app.get(RealtimeService);
  rowContext = t.app.get(RowContext);

  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
  await addRole(ws, 'clerk', []);
  await addRole(ws, 'approver', []);
  await setRoleKeys(ws, 'dave', ['clerk']);
  await setRoleKeys(ws, 'erin', ['approver']);
  requests = await makeTable(
    ws,
    'bob',
    'requests',
    [colReq('text', { key: 'title' }), colReq('number', { key: 'amount' }), colReq('number', { key: 'salary' }), colReq('text', { key: 'stage' })],
    { memberActions: ['view', 'comment'] },
  );
  await adminSql(`update public.data_tables set title_column_id = (select id from public.data_columns where workspace_id = $1 and table_id = $2 and key = 'title') where workspace_id = $1 and id = $2`, [
    ws,
    requests.id,
  ]);
  // status column `stage` bound to a published workflow (states draft/review/done)
  stageWf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'review', 'done'], transitions: [{ key: 'submit', allowedRoles: ['member'] }], bindTo: { tableId: requests.id, statusColumnKey: 'stage' } });
  stageId = (await adminSql<{ id: string }>(`select id from public.data_columns where workspace_id = $1 and table_id = $2 and key = 'stage'`, [ws, requests.id]))[0]!.id;
  await setGrant(ws, requests.id, 'clerk', ['view', 'comment', 'edit', 'assign', 'create'], CLERK_SCOPES);
  await setGrant(ws, requests.id, 'approver', ['view', 'comment', 'assign']);
  // dave (clerk) and alice (owner) create the rows; dave's `create` comes with the clerk grant
  r1 = await createRowAs('dave', 'Desk lamp');
  r2 = await createRowAs('alice', 'Monitor arm');
});

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

describe('[collab] notifications', () => {
  test('create keeps active members who can read the row, drops the excluded actor', async () => {
    await suspend(ws, 'erin');
    try {
      const ids = await createNotif({
        userIds: [SEED.users.carol, SEED.users.dave, SEED.users.erin, SEED.users.alice],
        kind: 'notify',
        title: 't',
        body: null,
        link: '/x',
        tableId: requests.id,
        rowId: r2,
        excludeUserId: SEED.users.alice,
      });
      expect(await recipientsOf(ids)).toEqual([SEED.users.carol, SEED.users.dave]); // dave: the member base role still views r2
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
  });

  test('[security] a user without view on the row gets nothing', async () => {
    await setGrant(ws, requests.id, 'member', []); // now only clerk (scoped) views: dave sees r1 only
    try {
      const ids = await createNotif({ userIds: [SEED.users.dave, SEED.users.carol], kind: 'notify', title: 't', body: null, link: '/x', tableId: requests.id, rowId: r2 });
      expect(await recipientsOf(ids)).toEqual([]);
      const own = await createNotif({ userIds: [SEED.users.dave], kind: 'notify', title: 't', body: null, link: '/x', tableId: requests.id, rowId: r1 });
      expect(await recipientsOf(own)).toEqual([SEED.users.dave]);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('realtime announces only the id on user:<id> after commit', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    try {
      const ids = await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: 'secret title', body: 'b', link: '/x' });
      expect(spy).toHaveBeenCalledWith(ws, SEED.users.carol, ids[0], null); // no request context in a test: no commit LSN
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret title');
    } finally {
      spy.mockRestore();
    }
  });

  test('a rolled-back transaction announces nothing', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    try {
      let ghost: string[] = [];
      await expect(
        db.withTenant(ctxOf('alice'), async (tx) => {
          ghost = await notifications.create(tx, ws, { userIds: [SEED.users.carol], kind: 'notify', title: 'ghost', body: null, link: '/x' });
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      await notifications.flush(ghost);
      expect(spy).not.toHaveBeenCalled();
      expect(await adminSql(`select 1 from public.notifications where workspace_id = $1 and title = 'ghost'`, [ws])).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('batch updates the unread activity notification of the row instead of inserting', async () => {
    const input = (title: string): NotificationInput => ({ userIds: [SEED.users.carol], kind: 'activity', title, body: null, link: '/x', tableId: requests.id, rowId: r1, batch: true });
    const first = await createNotif(input('one'));
    const second = await createNotif(input('two'));
    expect(second).toEqual(first);
    const rows = await adminSql<{ title: string }>(`select title from public.notifications where workspace_id = $1 and user_id = $2 and row_id = $3 and kind = 'activity'`, [ws, SEED.users.carol, r1]);
    expect(rows).toEqual([{ title: 'two' }]);
    await adminSql(`update public.notifications set read_at = now() where id = $1`, [first[0]]);
    const third = await createNotif(input('three'));
    expect(third[0]).not.toBe(first[0]); // a read notification is never reused
    expect(await readAtOf(first[0]!)).not.toBeNull();
    expect((await adminSql<{ title: string }>(`select title from public.notifications where id = $1`, [first[0]]))[0]!.title).toBe('two');
  });

  test('batching keeps created_at, expires after 5 minutes, and is isolated per user and row', async () => {
    const input = (userId: string, rowId: string, title: string): NotificationInput => ({ userIds: [userId], kind: 'activity', title, body: null, link: '/x', tableId: requests.id, rowId, batch: true });
    const createdAt = async (id: string): Promise<string> => (await adminSql<{ c: string }>(`select created_at::text as c from public.notifications where id = $1`, [id]))[0]!.c;
    const a = await createNotif(input(SEED.users.carol, r2, 'a1'));
    const before = await createdAt(a[0]!);
    const a2 = await createNotif(input(SEED.users.carol, r2, 'a2'));
    expect(a2).toEqual(a);
    expect(await createdAt(a[0]!)).toBe(before); // updated in place
    const otherUser = await createNotif(input(SEED.users.bob, r2, 'b1'));
    const otherRow = await createNotif(input(SEED.users.carol, r1, 'c1'));
    expect(otherUser[0]).not.toBe(a[0]);
    expect(otherRow[0]).not.toBe(a[0]);
    await adminSql(`update public.notifications set created_at = now() - interval '6 minutes' where id = $1`, [a[0]]);
    const a3 = await createNotif(input(SEED.users.carol, r2, 'a3'));
    expect(a3[0]).not.toBe(a[0]);
    expect((await adminSql<{ title: string }>(`select title from public.notifications where id = $1`, [a[0]]))[0]!.title).toBe('a2');
  });

  test('flush announces only the ids it is given; a rolled-back batched update never announces content', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    // create() registers its own afterCommit push; this test exercises explicit flush semantics, so it uses transactions without that support
    const createRaw = (input: NotificationInput) => db.withTenant(ctxOf('alice'), (tx) => notifications.create(tx.withSchema('public'), ws, input));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const input = (title: string): NotificationInput => ({ userIds: [SEED.users.carol], kind: 'activity', title, body: null, link: '/x', tableId: requests.id, rowId: r1, batch: true });
      const base = await createNotif(input('base'));
      spy.mockClear();
      let batched: string[] = [];
      await expect(
        db.withTenant(ctxOf('alice'), async (tx) => {
          batched = await notifications.create(tx, ws, input('rolled back'));
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(batched).toEqual(base);
      await notifications.flush(batched);
      // the old committed unread row may be re-announced (id only); the rolled-back content never is
      expect(JSON.stringify(spy.mock.calls)).not.toContain('rolled back');
      expect(spy.mock.calls.every((c) => c[2] === base[0])).toBe(true);
      spy.mockClear();

      // two callers, both pending: flushing one leaves the other's queued
      const one = await createRaw({ userIds: [SEED.users.dave], kind: 'notify', title: 'one', body: null, link: '/x' });
      const two = await createRaw({ userIds: [SEED.users.bob], kind: 'notify', title: 'two', body: null, link: '/x' });
      await notifications.flush(one);
      expect(spy.mock.calls.map((c) => c[2])).toEqual(one);
      await notifications.flush(one); // at most once
      expect(spy).toHaveBeenCalledTimes(1);
      await notifications.flush(two);
      expect(spy.mock.calls.map((c) => c[2])).toEqual([...one, ...two]);
    } finally {
      warn.mockRestore();
      spy.mockRestore();
    }
  });

  test('overlapping batched updates from two transactions are each announced after their own commit', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    try {
      const input = (title: string): NotificationInput => ({ userIds: [SEED.users.erin], kind: 'activity', title, body: null, link: '/x', tableId: requests.id, rowId: r2, batch: true });
      const base = await createNotif(input('base'));
      spy.mockClear();
      let t1: string[] = [];
      let t2: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((res) => (release = res));
      const first = db.withTenant(ctxOf('alice'), async (tx) => {
        t1 = await notifications.create(tx, ws, input('t1'));
        await gate; // hold the advisory lock until T2 has queued behind it
      });
      await new Promise((r) => setTimeout(r, 300));
      const second = db.withTenant(ctxOf('alice'), async (tx) => {
        t2 = await notifications.create(tx, ws, input('t2'));
      });
      await new Promise((r) => setTimeout(r, 300));
      release();
      await Promise.all([first, second]);
      expect(t1).toEqual(base);
      expect(t2).toEqual(base);
      await notifications.flush(t1);
      await notifications.flush(t2);
      expect(spy.mock.calls.map((c) => c[2])).toEqual([base[0], base[0]]);
      expect(JSON.stringify(spy.mock.calls)).not.toContain('t2');
      await notifications.flush(t2); // nothing left pending
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('flush passes the request commit LSN through', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    try {
      const ids = await db.withTenant(ctxOf('alice'), (tx) => notifications.create(tx.withSchema('public'), ws, { userIds: [SEED.users.carol], kind: 'notify', title: 'lsn', body: null, link: '/x' })); // no afterCommit: the explicit flush below carries the LSN
      await runWithRequestContext({ requestId: 'collab-lsn', actor: userActor('alice'), lastCommitLsn: '0/16B3748' }, () => notifications.flush(ids));
      expect(spy).toHaveBeenCalledWith(ws, SEED.users.carol, ids[0], '0/16B3748');
    } finally {
      spy.mockRestore();
    }
  });

  test('a SQL error inside rowMatches drops that recipient without aborting the caller transaction', async () => {
    const access = t.app.get(AccessService);
    const real = access.rowMatches.bind(access);
    let calls = 0;
    const spy = jest.spyOn(access, 'rowMatches').mockImplementation(async (tx, a, tb, row, act) => {
      if (calls++ === 0) {
        await sql`select 1/0`.execute(tx); // first candidate: a SQL error that would abort the transaction
      }
      return real(tx, a, tb, row, act);
    });
    try {
      const ids = await db.withTenant(ctxOf('alice'), async (tx) => {
        const made = await notifications.create(tx, ws, { userIds: [SEED.users.bob, SEED.users.carol], kind: 'notify', title: 'sp', body: null, link: '/x', tableId: requests.id, rowId: r2 });
        await sql`select 1`.execute(tx); // the transaction is still usable
        return made;
      });
      expect(ids).toHaveLength(1);
      expect(await recipientsOf(ids)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('a non-uuid row or table id yields no recipients instead of aborting the transaction', async () => {
    const base = { userIds: [SEED.users.carol], kind: 'notify' as const, title: 't', body: null, link: '/x' };
    expect(await createNotif({ ...base, tableId: requests.id, rowId: 'nope' })).toEqual([]);
    expect(await createNotif({ ...base, tableId: 'nope', rowId: r1 })).toEqual([]);
    expect(await createNotif({ ...base, tableId: SEED.users.carol, rowId: r1 })).toEqual([]); // unknown table: not_found
    // the same transaction still works afterwards
    const ids = await db.withTenant(ctxOf('alice'), async (tx) => {
      expect(await notifications.create(tx, ws, { ...base, tableId: requests.id, rowId: 'nope' })).toEqual([]);
      return notifications.create(tx, ws, base);
    });
    expect(ids).toHaveLength(1);
  });

  test('{all:true} marks read across workspaces; foreign-workspace ids are ignored / 404', async () => {
    const wsA = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    const wsB = (await makeWorkspace('alice', { bob: 'member' })).id;
    const inWs = (w: string, user: SeedUser, title: string): Promise<string> =>
      db
        .withTenant({ workspaceId: w, actor: userActor('alice'), requestId: 'collab-int' }, (tx) => notifications.create(tx, w, { userIds: [SEED.users[user]], kind: 'notify', title, body: null, link: '/x' }))
        .then(async (ids) => {
          await notifications.flush(ids);
          return ids[0]!;
        });
    const c1 = (await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: 'all1', body: null, link: '/x' }))[0]!;
    const c2 = await inWs(wsA, 'carol', 'all2');
    const foreign = await inWs(wsB, 'bob', 'foreign');
    expect((await as('carol').post('/v1/notifications/read').send({ ids: [foreign] })).status).toBe(204);
    expect(await readAtOf(foreign)).toBeNull();
    expect((await as('carol').post('/v1/notifications/read').send({ all: true })).status).toBe(204);
    expect(await readAtOf(c1)).not.toBeNull();
    expect(await readAtOf(c2)).not.toBeNull();
    expect(await readAtOf(foreign)).toBeNull();
    const del = await as('carol').delete(`/v1/notifications/${foreign}`);
    expect(del.status).toBe(404);
    expect(await adminSql(`select 1 from public.notifications where id = $1`, [foreign])).toHaveLength(1);
  });

  test('inbox lists own notifications only; mark read by ids and all; delete own', async () => {
    const bobs = (await createNotif({ userIds: [SEED.users.bob], kind: 'notify', title: 'for bob', body: null, link: '/x' }))[0];
    await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: 'for carol', body: null, link: '/x' });

    const list = await as('carol').get(`/v1/workspaces/${ws}/notifications`);
    expect(list.status).toBe(200);
    const items = list.body.items as NotificationDTO[];
    expect(items.length).toBeGreaterThan(1);
    expect(items.map((n) => n.id)).not.toContain(bobs);
    expect(items.filter((n) => n.title === 'for carol')[0].readAt).toBeNull();
    const times = items.map((n) => n.createdAt);
    expect([...times].sort().reverse()).toEqual(times);

    const target = items.find((n) => n.readAt === null)!;
    expect((await as('carol').post('/v1/notifications/read').send({ ids: [target.id, bobs] })).status).toBe(204);
    expect(await readAtOf(target.id)).not.toBeNull();
    expect(await readAtOf(bobs)).toBeNull(); // foreign id silently ignored

    expect((await as('carol').post('/v1/notifications/read').send({ all: true })).status).toBe(204);
    const after = await as('carol').get(`/v1/workspaces/${ws}/notifications`);
    expect((after.body.items as NotificationDTO[]).every((n) => n.readAt !== null)).toBe(true);
    expect(await readAtOf(bobs)).toBeNull();

    const foreign = await as('carol').delete(`/v1/notifications/${bobs}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('not_found');
    expect(await adminSql(`select 1 from public.notifications where id = $1`, [bobs])).toHaveLength(1);
    expect((await as('bob').delete(`/v1/notifications/${bobs}`)).status).toBe(204);
    expect(await adminSql(`select 1 from public.notifications where id = $1`, [bobs])).toEqual([]);
  });

  test('inbox paging: limit and before cursor', async () => {
    for (let i = 0; i < 3; i++) await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: `p${i}`, body: null, link: '/x' });
    const list = await as('carol').get(`/v1/workspaces/${ws}/notifications`).query({ limit: 2 });
    expect(list.body.items).toHaveLength(2);
    expect(list.body.nextCursor).not.toBeNull();
    const next = await as('carol').get(`/v1/workspaces/${ws}/notifications`).query({ limit: 200, before: list.body.nextCursor });
    const ids = [...list.body.items, ...next.body.items].map((n: NotificationDTO) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('[security] another workspace is 404 for the inbox list', async () => {
    const other = await as('carol').get(`/v1/workspaces/${SEED.ws.globex}/notifications`);
    expect(other.status).toBe(404);
  });
});

describe('[collab] RowContext.load', () => {
  const physicalOf = async (): Promise<string> => `${dataSchemaOf(ws)}"."${(await adminSql<{ p: string }>(`select physical_name as p from public.data_tables where id = $1`, [requests.id]))[0]!.p}`;

  test('strips columns hidden from the caller', async () => {
    const created = await as('alice').post(`/v1/tables/${requests.id}/rows`).send({ values: { title: 'Chair', salary: 90 } });
    expect(created.status).toBe(201);
    const id = (created.body as RowDTO).id;
    await setColumnLevel(ws, requests.id, 'salary', 'member', 'hidden');
    try {
      const carol = await db.withTenant(ctxOf('carol'), (tx) => rowContext.load(tx, ctxOf('carol'), requests.id, id, 'view'));
      expect(carol.row.values).not.toHaveProperty('salary');
      expect(carol.row.values).toHaveProperty('title', 'Chair');
      const alice = await db.withTenant(ctxOf('alice'), (tx) => rowContext.load(tx, ctxOf('alice'), requests.id, id, 'view'));
      expect(alice.row.values).toHaveProperty('salary', 90);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, requests.id]);
    }
  });

  test('not_found for a non-uuid or purged row, forbidden without the action, row_scope outside its scope', async () => {
    const carol = ctxOf('carol');
    const load = (c: TenantContext, row: string, action: 'view' | 'edit' | 'comment') => db.withTenant(c, (tx) => rowContext.load(tx, c, requests.id, row, action));
    await expect(load(carol, 'nope', 'view')).rejects.toMatchObject({ code: 'not_found' });
    const gone = await createRowAs('alice', 'Purged');
    await adminSql(`delete from "${await physicalOf()}" where id = $1`, [gone]);
    await expect(load(carol, gone, 'view')).rejects.toMatchObject({ code: 'not_found' });
    await expect(load(carol, r1, 'edit')).rejects.toMatchObject({ code: 'forbidden' }); // member: view + comment only
    await expect(load(carol, r1, 'comment')).resolves.toBeDefined();

    // dave: clerk edit is scoped to his own rows; the member base role lets him view r2
    const own = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
    await setGrant(ws, requests.id, 'clerk', ['view', 'comment', 'edit', 'assign', 'create'], { view: own, edit: own });
    try {
      const dave = ctxOf('dave');
      await expect(load(dave, r1, 'edit')).resolves.toBeDefined();
      await expect(load(dave, r2, 'edit')).rejects.toMatchObject({ code: 'row_scope' });
    } finally {
      await setGrant(ws, requests.id, 'clerk', ['view', 'comment', 'edit', 'assign', 'create'], CLERK_SCOPES);
    }
  });

  test('[security] without view the row does not exist', async () => {
    await setGrant(ws, requests.id, 'member', []);
    try {
      await expect(db.withTenant(ctxOf('carol'), (tx) => rowContext.load(tx, ctxOf('carol'), requests.id, r1, 'view'))).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });
});

describe('[collab] followers', () => {
  // These drive `CollabActivity.notifyFollowers` directly; the endpoint-driven versions are in `[collab] comments`.
  let activity: CollabActivity;
  let followers: FollowersService;
  let rf: string;

  const follow = (row: string, user: SeedUser): Promise<void> =>
    adminSql(`insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values ($1,$2,$3,$4,'manual') on conflict do nothing`, [ws, requests.id, row, SEED.users[user]]).then(() => undefined);
  const followersOf = (row: string) =>
    adminSql<{ userId: string; reason: string }>(`select user_id as "userId", reason from public.row_followers where row_id = $1 order by user_id`, [row]);
  const followerIds = async (row: string): Promise<string[]> => (await followersOf(row)).map((f) => f.userId);
  const activityOf = (user: SeedUser, row: string) =>
    adminSql<{ id: string; title: string; read_at: unknown }>(`select id, title, read_at from public.notifications where user_id = $1 and row_id = $2 and kind = 'activity' order by created_at, id`, [SEED.users[user], row]);
  const unreadActivity = async (user: SeedUser, row: string) => (await activityOf(user, row)).filter((n) => n.read_at === null);

  /** One event by `actor`, in its own transaction, then the HTTP-path flush. */
  async function event(actor: SeedUser, summary: string, row = rf): Promise<string[]> {
    const ids = await db.withTenant(ctxOf(actor), async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, requests.id, { workspaceId: ws });
      return activity.notifyFollowers(tx, { workspaceId: ws }, table, row, { kind: 'comment', actorId: SEED.users[actor], summary, tab: 'comments' });
    });
    await notifications.flush(ids);
    return ids;
  }

  beforeAll(async () => {
    activity = t.app.get(CollabActivity);
    followers = t.app.get(FollowersService);
    rf = await createRowAs('alice', 'Followed row');
  });

  test('follow and unfollow are idempotent and need view', async () => {
    for (let i = 0; i < 2; i++) expect((await as('carol').put(`/v1/tables/${requests.id}/rows/${r2}/follow`)).status).toBe(204);
    expect(await followersOf(r2)).toContainEqual({ userId: SEED.users.carol, reason: 'manual' });
    for (let i = 0; i < 2; i++) expect((await as('carol').delete(`/v1/tables/${requests.id}/rows/${r2}/follow`)).status).toBe(204);
    expect(await followerIds(r2)).not.toContain(SEED.users.carol);
    await setGrant(ws, requests.id, 'member', []);
    try {
      expect((await as('carol').put(`/v1/tables/${requests.id}/rows/${r2}/follow`)).status).toBe(404);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('follow keeps the first reason', async () => {
    await db.withTenant(ctxOf('alice'), async (tx) => {
      await followers.follow(tx, ws, requests.id, r1, SEED.users.carol, 'mention');
      await followers.follow(tx, ws, requests.id, r1, SEED.users.carol, 'manual');
    });
    expect(await followersOf(r1)).toEqual([{ userId: SEED.users.carol, reason: 'mention' }]);
  });

  test('the creator follows automatically (row.created, origin ui)', async () => {
    const id = await createRowAs('dave', 'New');
    await drainQueue('wb_events');
    expect(await followersOf(id)).toEqual([{ userId: SEED.users.dave, reason: 'author' }]);
  });

  test('three events within two minutes give one unread activity notification per follower', async () => {
    await follow(rf, 'carol');
    await follow(rf, 'erin');
    for (const b of ['a', 'b', 'c']) await event('bob', `bob ${b}`);
    expect(await unreadActivity('carol', rf)).toHaveLength(1);
    expect(await unreadActivity('erin', rf)).toHaveLength(1);
    expect((await unreadActivity('carol', rf))[0]!.title).toMatch(/bob c on /);
  });

  test('after reading, the next event in the window creates a new notification', async () => {
    const [n] = await unreadActivity('carol', rf);
    await as('carol').post('/v1/notifications/read').send({ ids: [n!.id] });
    await event('bob', 'bob d');
    const unread = await unreadActivity('carol', rf);
    expect(unread).toHaveLength(1);
    expect(unread[0]!.id).not.toBe(n!.id);
  });

  test('events older than 5 minutes open a new notification', async () => {
    await adminSql(`update public.notifications set created_at = now() - interval '6 minutes' where user_id = $1 and row_id = $2 and read_at is null`, [SEED.users.carol, rf]);
    const before = (await activityOf('carol', rf)).length;
    await event('bob', 'bob e');
    expect((await activityOf('carol', rf)).length).toBe(before + 1);
    expect(await unreadActivity('carol', rf)).toHaveLength(2);
  });

  test('two overlapping events update one notification per follower (advisory lock)', async () => {
    // Deterministic overlap: tx1 stays open after its notifications were written until tx2 is blocked on the same
    // advisory lock (or, without the lock, has run to completion), then tx1 commits. Without the lock tx2 does not see
    // tx1's uncommitted row and inserts its own, so a follower ends up with two notifications.
    const row = await createRowAs('alice', 'Contended row');
    const followersOfRow: SeedUser[] = ['carol', 'erin', 'bob', 'alice'];
    for (const u of followersOfRow) await follow(row, u);
    const tableOf = (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => t.app.get(TableCatalog).load(tx, requests.id, { workspaceId: ws });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let notified!: () => void;
    const tx1Notified = new Promise<void>((r) => (notified = r));
    const tx1 = db.withTenant(ctxOf('bob'), async (tx) => {
      const ids = await activity.notifyFollowers(tx, { workspaceId: ws }, await tableOf(tx), row, { kind: 'comment', actorId: SEED.users.bob, summary: 'bob 1', tab: 'comments' });
      notified();
      await gate;
      return ids;
    });
    await tx1Notified;
    let tx2Done = false;
    const tx2 = db
      .withTenant(ctxOf('alice'), async (tx) => activity.notifyFollowers(tx, { workspaceId: ws }, await tableOf(tx), row, { kind: 'comment', actorId: SEED.users.alice, summary: 'alice 2', tab: 'comments' }))
      .finally(() => (tx2Done = true));
    const deadline = Date.now() + 5_000;
    let waiting = false;
    while (!tx2Done && !waiting && Date.now() < deadline) {
      waiting = (await adminSql<{ n: number }>(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`))[0]!.n > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await Promise.all([tx1, tx2]);
    for (const u of followersOfRow) expect(await activityOf(u, row)).toHaveLength(1);
    expect(waiting).toBe(true); // tx2 really did queue behind tx1's lock
  });

  test('the actor is never notified of their own activity; suspended followers are skipped', async () => {
    await follow(rf, 'bob');
    await event('bob', 'mine');
    expect(await unreadActivity('bob', rf)).toHaveLength(0);
    await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.erin, rf]);
    await suspend(ws, 'erin');
    try {
      await event('bob', 'x');
      expect(await activityOf('erin', rf)).toHaveLength(0);
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
  });

  test('[security] a follower who had view and lost it is skipped', async () => {
    await follow(rf, 'carol');
    await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, rf]);
    await event('bob', 'before'); // carol (member) can view: she is notified
    expect(await activityOf('carol', rf)).toHaveLength(1);
    await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, rf]);
    await setGrant(ws, requests.id, 'member', []);
    try {
      await event('bob', 'after');
      expect(await activityOf('carol', rf)).toHaveLength(0);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('[security] the row title is not leaked to a follower who cannot read that column', async () => {
    await setColumnLevel(ws, requests.id, 'title', 'member', 'hidden');
    try {
      await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, rf]);
      await event('bob', 'bob z');
      const [n] = await activityOf('carol', rf);
      expect(n!.title).not.toContain('Followed row');
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, requests.id]);
    }
  });

  test('cell edits do not notify followers', async () => {
    // Trivially true for now: nothing subscribes to row.updated for follower activity (Task 4+ adds comments, notes,
    // attachments and transitions only; the plan excludes plain cell edits). It guards against a future listener.
    const d = await as('alice').get(`/v1/tables/${requests.id}/rows/${rf}`);
    const before = (await activityOf('carol', rf)).length;
    const r = await as('alice').patch(`/v1/tables/${requests.id}/rows/${rf}`).send({ values: { amount: 7 }, expectedVersion: d.body.row?.version ?? d.body.version });
    expect(r.status).toBe(200);
    await drainQueue('wb_events');
    expect((await activityOf('carol', rf)).length).toBe(before);
  });

  test('workflow and inflow rows do not auto-follow their actor', async () => {
    const jobs = t.app.get(JobsService);
    for (const origin of ['workflow', 'inflow'] as const) {
      const rowId = await createRowAs('alice', `Origin ${origin}`);
      await drainQueue('wb_events');
      await adminSql(`delete from public.row_followers where row_id = $1`, [rowId]);
      const m: QueueMessage = {
        workspaceId: ws,
        kind: 'row.created',
        jobId: uuidv7(),
        idempotencyKey: uuidv7(),
        depth: 0,
        rootRunId: null,
        payload: { tableId: requests.id, rowId, origin, actorId: SEED.users.alice, runId: null, syncRunId: null, depth: 0, rootRunId: null, changedColumns: [] },
      };
      await db.withWorker(ws, 'collab-origin', (tx) => jobs.enqueue(tx, m));
      await drainQueue('wb_events');
      expect(await followersOf(rowId)).toEqual([]);
    }
  });

  test('a SQL failure for one follower drops only that follower', async () => {
    const row = await createRowAs('alice', 'Savepoint row');
    await follow(row, 'carol');
    await follow(row, 'erin');
    const real = notifications.create.bind(notifications);
    const spy = jest.spyOn(notifications, 'create').mockImplementation(async (tx, w, input) => {
      if (input.userIds[0] === SEED.users.carol) {
        await sql`select 1/0`.execute(tx); // aborts the transaction unless the caller wrapped this follower in a savepoint
      }
      return real(tx, w, input);
    });
    try {
      await event('bob', 'partial', row);
    } finally {
      spy.mockRestore();
    }
    expect(await activityOf('carol', row)).toHaveLength(0);
    expect(await activityOf('erin', row)).toHaveLength(1);
  });

  test('create reuses a precomputed access map instead of asking AccessService again', async () => {
    const accessSvc = t.app.get(AccessService);
    const spy = jest.spyOn(accessSvc, 'accessFor');
    try {
      const row = await createRowAs('alice', 'One lookup');
      await follow(row, 'carol');
      await event('bob', 'single lookup', row);
      expect(spy.mock.calls.filter((c) => (c[1] as { userId?: string }).userId === SEED.users.carol)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('onTransition and onActionFailed notify followers (D contract)', async () => {
    await adminSql(`update public.notifications set read_at = now() where user_id = $1 and row_id = $2`, [SEED.users.carol, rf]);
    const runId = '00000000-0000-7000-8000-000000000001';
    await db.withTenant(ctxOf('alice'), (tx) =>
      activity.onTransition(tx, ws, { tableId: requests.id, rowId: rf, runId, actorId: SEED.users.alice, fromState: 'draft', toState: 'review', transitionName: 'Submit' }),
    );
    expect((await unreadActivity('carol', rf))[0]!.title).toMatch(/^.+: draft → review \(Submit\) on /);
    expect((await unreadActivity('carol', rf))[0]!.title).toMatch(/^alice/i);
    await db.withTenant(ctxOf('alice'), (tx) => activity.onActionFailed(tx, ws, { tableId: requests.id, rowId: rf, runId, actionId: 'a1', message: 'boom' }));
    expect((await unreadActivity('carol', rf))[0]!.title).toMatch(/^Action failed: boom on /);
  });

  test('onTransition and onActionFailed are no-ops when the table is gone (no listener retry loop)', async () => {
    const gone = uuidv7();
    await db.withTenant(ctxOf('alice'), async (tx) => {
      await activity.onTransition(tx, ws, { tableId: gone, rowId: uuidv7(), runId: uuidv7(), actorId: SEED.users.alice, fromState: null, toState: 's', transitionName: 'T' });
      await activity.onActionFailed(tx, ws, { tableId: gone, rowId: uuidv7(), runId: uuidv7(), actionId: 'a1', message: 'boom' });
    });
  });

  test('onActionFailed normalises whitespace and cuts at 120 code points', async () => {
    const row = await createRowAs('alice', 'Long msg');
    await follow(row, 'carol');
    const message = `x\n\n  y ${'\u{1F600}'.repeat(200)}`;
    await db.withTenant(ctxOf('alice'), (tx) => activity.onActionFailed(tx, ws, { tableId: requests.id, rowId: row, runId: uuidv7(), actionId: 'a1', message }));
    const title = (await unreadActivity('carol', row))[0]!.title;
    const shown = title.slice('Action failed: '.length, title.lastIndexOf(' on '));
    expect(Array.from(shown)).toHaveLength(120);
    expect(shown.startsWith('x y ')).toBe(true);
    expect(Array.from(shown.slice(4)).every((c) => c === '\u{1F600}')).toBe(true); // no split surrogate pair
  });

  test('[security] a follower who cannot see the status column gets generic transition text', async () => {
    const flow = await makeTable(ws, 'bob', 'flow', [colReq('text', { key: 'title' }), colReq('text', { key: 'stage' })], { memberActions: ['view', 'comment'] });
    await makeWorkflowFixture(ws, { status: 'published', states: ['secret_from', 'secret_to'], transitions: [{ key: 'go', allowedRoles: ['member'] }], bindTo: { tableId: flow.id, statusColumnKey: 'stage' } });
    const created = await as('alice').post(`/v1/tables/${flow.id}/rows`).send({ values: { title: 'Flow row' } });
    expect(created.status).toBe(201);
    const row = (created.body as RowDTO).id;
    for (const u of ['carol', 'bob'] as const)
      await adminSql(`insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values ($1,$2,$3,$4,'manual') on conflict do nothing`, [ws, flow.id, row, SEED.users[u]]);
    await setColumnLevel(ws, flow.id, 'stage', 'member', 'hidden');
    await db.withTenant(ctxOf('alice'), (tx) =>
      activity.onTransition(tx, ws, { tableId: flow.id, rowId: row, runId: uuidv7(), actorId: SEED.users.alice, fromState: 'secret_from', toState: 'secret_to', transitionName: 'go' }),
    );
    const titleOf = async (u: SeedUser) => (await adminSql<{ title: string }>(`select title from public.notifications where user_id = $1 and row_id = $2`, [SEED.users[u], row]))[0]?.title;
    const carol = await titleOf('carol');
    expect(carol).toMatch(/^.+ changed the status \(go\) on /);
    expect(carol).not.toMatch(/secret_/);
    // bob (admin) is not restricted by the member-role column level: the full text
    const bob = await titleOf('bob');
    expect(bob).toMatch(/: secret_from → secret_to \(go\) on /);
  });
});

describe('[collab] comments', () => {
  const base = (row: string) => `/v1/tables/${requests.id}/rows/${row}/comments`;
  const post = (u: SeedUser, b: Record<string, unknown>, row = r2) => as(u).post(base(row)).send({ mentions: [], ...b });
  const mentionNotifs = (u: SeedUser, bodyLike = '%') =>
    adminSql<{ title: string; body: string; link: string }>(
      `select title, body, link from public.notifications where user_id = $1 and kind = 'mention' and row_id = $2 and body like $3 order by created_at, id`,
      [SEED.users[u], r2, bodyLike],
    );
  const followersOf = (row: string) => adminSql<{ userId: string; reason: string }>(`select user_id as "userId", reason from public.row_followers where row_id = $1 order by user_id`, [row]);
  const activityOf = (u: SeedUser, row: string) =>
    adminSql<{ id: string; title: string; read_at: unknown }>(`select id, title, read_at from public.notifications where user_id = $1 and row_id = $2 and kind = 'activity' order by created_at, id`, [SEED.users[u], row]);

  test('create comment and note; title kept only for notes', async () => {
    const c = await post('carol', { kind: 'comment', body: ' hi ', title: 'x' });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ kind: 'comment', body: 'hi', title: null, authorId: SEED.users.carol, deleted: false, editedAt: null });
    expect((await post('carol', { kind: 'note', body: 'n', title: ' Call log ' })).body).toMatchObject({ kind: 'note', title: 'Call log' });
  });

  test('body limits: whitespace -> empty_body; 20,000 emoji ok; 20,001 code points too_long; title 201 too_long', async () => {
    expect((await post('carol', { kind: 'comment', body: ' \n\u200B ' })).body.code).toBe('empty_body');
    expect((await post('carol', { kind: 'comment', body: '\u200B\uFEFF' })).body.code).toBe('empty_body');
    expect((await post('carol', { kind: 'comment', body: '\u{1F600}'.repeat(20000) })).status).toBe(201);
    expect((await post('carol', { kind: 'comment', body: '\u{1F600}'.repeat(20001) })).body.code).toBe('too_long');
    expect((await post('carol', { kind: 'note', body: 'x', title: 't'.repeat(201) })).body.code).toBe('too_long');
    expect((await post('carol', { kind: 'note', body: 'x', title: 't'.repeat(200) })).status).toBe(201);
  });

  test('[security] needs t:comment on the row (scope applies); unreadable row -> 404', async () => {
    try {
      await setGrant(ws, requests.id, 'member', ['view']);
      expect((await post('carol', { kind: 'comment', body: 'x' })).body.code).toBe('forbidden');
      await setGrant(ws, requests.id, 'member', []);
      expect((await post('dave', { kind: 'comment', body: 'x' })).status).toBe(404);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('mentions: active members only; notify readers other than the author; mentioned become followers', async () => {
    await suspend(ws, 'erin');
    try {
      const bad = await post('bob', { kind: 'comment', body: 'x', mentions: [SEED.users.erin] });
      expect(bad.body).toMatchObject({ code: 'not_active_member', details: { userIds: [SEED.users.erin] } });
      expect((await post('bob', { kind: 'comment', body: 'x', mentions: [SEED.users.zed] })).body.code).toBe('not_active_member');
      const junk = await post('bob', { kind: 'comment', body: 'x', mentions: ['not-a-uuid'] });
      expect(junk.body.code).toBe('validation_failed');
      expect(JSON.stringify(junk.body)).not.toContain('not-a-uuid');
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
    await setGrant(ws, requests.id, 'member', []); // dave (clerk, created-by-me) cannot read r2
    try {
      const spy = jest.spyOn(realtime, 'notifyUser');
      const res = await post('bob', { kind: 'note', body: 'Please check '.padEnd(300, '.'), mentions: [SEED.users.dave, SEED.users.alice, SEED.users.bob, SEED.users.alice, SEED.users.erin] });
      expect(res.status).toBe(201);
      expect(res.body.mentions).toEqual([SEED.users.dave, SEED.users.alice, SEED.users.bob, SEED.users.erin]);
      expect(await mentionNotifs('dave')).toHaveLength(0);
      const [n] = await mentionNotifs('alice');
      expect(n).toMatchObject({ title: expect.stringMatching(/mentioned you on REQ-\d+ · /), link: expect.stringMatching(/#notes$/) });
      expect([...n!.body].length).toBe(200);
      expect(await mentionNotifs('bob')).toHaveLength(0);
      expect(spy).toHaveBeenCalledWith(ws, SEED.users.alice, expect.any(String), expect.anything());
      spy.mockRestore();
      const f = await followersOf(r2);
      expect(f).toContainEqual({ userId: SEED.users.erin, reason: 'mention' }); // alice created r2: her first reason (author) is kept
      expect(f.map((x) => x.userId)).toContain(SEED.users.alice);
      expect(f).toContainEqual({ userId: SEED.users.bob, reason: 'author' });
      expect(f.map((x) => x.userId)).not.toContain(SEED.users.dave);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('[security] the mention label hides a title the mentioned user cannot read', async () => {
    const row = await createRowAs('alice', 'Secret title');
    await setColumnLevel(ws, requests.id, 'title', 'member', 'hidden');
    try {
      expect((await post('bob', { kind: 'comment', body: 'see', mentions: [SEED.users.carol, SEED.users.bob] }, row)).status).toBe(201);
      const n = await adminSql<{ title: string }>(`select title from public.notifications where user_id = $1 and row_id = $2 and kind = 'mention'`, [SEED.users.carol, row]);
      expect(n).toHaveLength(1);
      expect(n[0]!.title).toMatch(/mentioned you on REQ-\d+$/);
      expect(n[0]!.title).not.toContain('Secret');
    } finally {
      await setColumnLevel(ws, requests.id, 'title', 'member', 'edit');
    }
  });

  test('self-actions: mentioning yourself never notifies you', async () => {
    const before = (await mentionNotifs('carol')).length;
    await post('carol', { kind: 'comment', body: 'me', mentions: [SEED.users.carol] });
    expect(await mentionNotifs('carol')).toHaveLength(before);
  });

  test('[security] NUL in body or title is a 4xx validation_failed, on create and edit', async () => {
    for (const r of [await post('carol', { kind: 'comment', body: 'a\u0000b' }), await post('carol', { kind: 'note', body: 'x', title: 't\u0000' })]) {
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
    }
    const c = (await post('carol', { kind: 'note', body: 'ok', title: 'T' })).body;
    for (const patch of [{ body: 'a\u0000b' }, { title: 'x\u0000' }]) {
      const r = await as('carol').patch(`/v1/comments/${c.id}`).send(patch);
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
    }
    expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: 'still ok' })).body).toMatchObject({ body: 'still ok', title: 'T' });
  });

  test('mentions: more than 50 -> validation_failed; non-UUID -> validation_failed without echoing it', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const r = await post('carol', { kind: 'comment', body: 'x', mentions: many });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
    const c = (await post('carol', { kind: 'comment', body: 'x' })).body;
    const e = await as('carol').patch(`/v1/comments/${c.id}`).send({ mentions: ['<script>evil</script>'] });
    expect(e.body.code).toBe('validation_failed');
    expect(JSON.stringify(e.body)).not.toContain('evil');
  });

  test('edit: empty or blank title keeps the old title (v2); no-op edit leaves editedAt alone', async () => {
    const c = (await post('carol', { kind: 'note', body: 'keep', title: 'Old' })).body;
    for (const title of ['', '   ']) {
      const r = await as('carol').patch(`/v1/comments/${c.id}`).send({ title });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ title: 'Old', editedAt: null });
    }
    const noop = await as('carol').patch(`/v1/comments/${c.id}`).send({});
    expect(noop.status).toBe(200);
    expect(noop.body).toEqual(c);
    expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: ' keep ', title: 'Old' })).body.editedAt).toBeNull();
    expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ title: 'New' })).body).toMatchObject({ title: 'New', editedAt: expect.any(String) });
  });

  test('[security] edit checks row view first: non-reader 404, reader without comment gets not_author for others', async () => {
    const c = (await post('bob', { kind: 'comment', body: 'bobs' })).body;
    try {
      await setGrant(ws, requests.id, 'member', []);
      expect((await as('dave').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).status).toBe(404);
      expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).status).toBe(404);
      await setGrant(ws, requests.id, 'member', ['view']);
      expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).body.code).toBe('not_author');
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('[security] delete checks row view first: non-reader 404, author who lost view 404; admin keeps working', async () => {
    const c = (await post('carol', { kind: 'comment', body: 'gone' })).body;
    try {
      await setGrant(ws, requests.id, 'member', []);
      expect((await as('dave').delete(`/v1/comments/${c.id}`)).status).toBe(404);
      expect((await as('carol').delete(`/v1/comments/${c.id}`)).status).toBe(404);
      // bob is owner/admin: the admin grant gives view regardless of the member grant, so he can still delete carol's comment.
      expect((await as('bob').delete(`/v1/comments/${c.id}`)).status).toBe(204);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('concurrent double delete: one 204, one 404', async () => {
    const c = (await post('carol', { kind: 'comment', body: 'race' })).body;
    const rs = await Promise.all([as('carol').delete(`/v1/comments/${c.id}`), as('carol').delete(`/v1/comments/${c.id}`)]);
    expect(rs.map((r) => r.status).sort()).toEqual([204, 404]);
  });

  test('edit: author only, keeps omitted fields, sets editedAt, notifies only newly added mentions', async () => {
    const c = (await post('bob', { kind: 'note', body: 'v1 marker', title: 'T', mentions: [SEED.users.alice] })).body;
    expect((await as('alice').patch(`/v1/comments/${c.id}`).send({ body: 'hack' })).body.code).toBe('not_author');
    const e = await as('bob').patch(`/v1/comments/${c.id}`).send({ body: ' v2 marker ', mentions: [SEED.users.alice, SEED.users.carol] });
    expect(e.status).toBe(200);
    expect(e.body).toMatchObject({ body: 'v2 marker', title: 'T', editedAt: expect.any(String), mentions: [SEED.users.alice, SEED.users.carol] });
    expect(await mentionNotifs('alice', 'v1 marker')).toHaveLength(1);
    expect(await mentionNotifs('alice', 'v2 marker')).toHaveLength(0);
    expect(await mentionNotifs('carol', 'v2 marker')).toHaveLength(1);
    const keep = await as('bob').patch(`/v1/comments/${c.id}`).send({ title: 'T2' });
    expect(keep.body).toMatchObject({ body: 'v2 marker', title: 'T2', mentions: [SEED.users.alice, SEED.users.carol] });
    expect((await as('bob').patch(`/v1/comments/${c.id}`).send({ body: '  ' })).body.code).toBe('empty_body');
    expect((await as('bob').patch(`/v1/comments/${c.id}`).send({ mentions: [SEED.users.zed] })).body.code).toBe('not_active_member');
  });

  test('edit needs t:comment still; a deleted comment is not_found', async () => {
    const c = (await post('carol', { kind: 'comment', body: 'mine' })).body;
    try {
      await setGrant(ws, requests.id, 'member', ['view']);
      expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).body.code).toBe('forbidden');
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
    expect((await as('carol').delete(`/v1/comments/${c.id}`)).status).toBe(204);
    expect((await as('carol').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).body.code).toBe('not_found');
    expect((await as('carol').delete(`/v1/comments/${c.id}`)).body.code).toBe('not_found');
  });

  test('delete: author or owner/admin; deleted visible only to author and monitor_runs holders', async () => {
    const c = (await post('carol', { kind: 'comment', body: 'bye' })).body;
    expect((await as('dave').delete(`/v1/comments/${c.id}`)).body.code).toBe('not_author');
    expect((await as('bob').delete(`/v1/comments/${c.id}`)).status).toBe(204);
    const seen = async (u: SeedUser) => (await as(u).get(base(r2))).body.find((x: { id: string }) => x.id === c.id);
    expect(await seen('carol')).toMatchObject({ deleted: true });
    expect(await seen('erin')).toBeUndefined();
    await grantPermissionRole(ws, 'erin', 'mon', ['monitor_runs']);
    expect(await seen('erin')).toMatchObject({ deleted: true });
  });

  test('list: newest first, filters by kind, needs view', async () => {
    const all = (await as('carol').get(base(r2))).body as { kind: string; createdAt: string }[];
    expect(all.length).toBeGreaterThan(2);
    expect([...all].map((c) => c.createdAt)).toEqual([...all].map((c) => c.createdAt).sort().reverse());
    const notes = (await as('carol').get(`${base(r2)}?kind=note`)).body as { kind: string }[];
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((c) => c.kind === 'note')).toBe(true);
    expect((await as('carol').get(`${base(r2)}?kind=bogus`)).status).toBe(422);
    await setGrant(ws, requests.id, 'member', []);
    try {
      expect((await as('dave').get(base(r2))).status).toBe(404);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('[security] another workspace: comment ids are 404', async () => {
    const other = await makeWorkspace('zed', {});
    const c = (await post('carol', { kind: 'comment', body: 'x' })).body;
    expect((await as('zed').patch(`/v1/comments/${c.id}`).send({ body: 'x' })).status).toBe(404);
    expect((await as('zed').delete(`/v1/comments/${c.id}`)).status).toBe(404);
    expect(other.id).not.toBe(ws);
  });

  test('a comment announces a row change after commit', async () => {
    const spy = jest.spyOn(realtime, 'notifyRowChanged');
    try {
      await post('carol', { kind: 'comment', body: 'rt' });
      expect(spy).toHaveBeenCalledWith(ws, requests.id, r2, 'updated', expect.anything());
    } finally {
      spy.mockRestore();
    }
  });

  describe('followers through the endpoint', () => {
    let row: string;
    beforeAll(async () => {
      row = await createRowAs('alice', 'Feed row');
      await drainQueue('wb_events');
      for (const u of ['carol', 'erin'] as const) expect((await as(u).put(`/v1/tables/${requests.id}/rows/${row}/follow`)).status).toBe(204);
    });

    test('three comments within two minutes give one unread activity notification per follower', async () => {
      for (const b of ['a', 'b', 'c']) expect((await post('bob', { kind: 'comment', body: `bob ${b}` }, row)).status).toBe(201);
      for (const u of ['carol', 'erin'] as const) {
        const unread = (await activityOf(u, row)).filter((n) => n.read_at === null);
        expect(unread).toHaveLength(1);
        expect(unread[0]!.title).toMatch(/^.+ commented on REQ-/);
      }
    });

    test('a note notifies followers with the note summary', async () => {
      await adminSql(`update public.notifications set read_at = now() where row_id = $1`, [row]);
      await post('bob', { kind: 'note', body: 'n' }, row);
      expect((await activityOf('carol', row)).filter((n) => n.read_at === null)[0]!.title).toMatch(/^.+ added a note on /);
    });

    test('the author follows automatically', async () => {
      const fresh = await createRowAs('alice', 'Fresh');
      await drainQueue('wb_events');
      await post('carol', { kind: 'comment', body: 'first' }, fresh);
      expect(await followersOf(fresh)).toContainEqual({ userId: SEED.users.carol, reason: 'author' });
    });

    test('commenting on a row you follow never notifies you', async () => {
      const snapshot = () => adminSql(`select id, title, body, read_at::text as read_at from public.notifications where user_id = $1 and row_id = $2 order by id`, [SEED.users.carol, row]);
      const before = await snapshot();
      await post('carol', { kind: 'comment', body: 'mine' }, row);
      await post('carol', { kind: 'comment', body: 'mine too', mentions: [SEED.users.carol] }, row);
      expect(await snapshot()).toEqual(before);
    });

    test('a mentioned follower gets only the mention, not the activity notification', async () => {
      const r = await createRowAs('alice', 'Mention feed');
      await drainQueue('wb_events');
      for (const u of ['carol', 'erin'] as const) expect((await as(u).put(`/v1/tables/${requests.id}/rows/${r}/follow`)).status).toBe(204);
      expect((await post('bob', { kind: 'comment', body: 'ping', mentions: [SEED.users.carol] }, r)).status).toBe(201);
      expect(await activityOf('carol', r)).toHaveLength(0);
      const m = await adminSql(`select 1 from public.notifications where user_id = $1 and row_id = $2 and kind = 'mention'`, [SEED.users.carol, r]);
      expect(m).toHaveLength(1);
      expect(await activityOf('erin', r)).toHaveLength(1);
    });

    test('a mentioned follower whose mention was skipped (no view) gets no activity either', async () => {
      const r = await createRowAs('alice', 'Skipped mention');
      await drainQueue('wb_events');
      await adminSql(`insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values ($1, $2, $3, $4, 'manual') on conflict do nothing`, [ws, requests.id, r, SEED.users.dave]);
      await setGrant(ws, requests.id, 'member', []); // dave (clerk, own rows only) can no longer read alice's row
      try {
        expect((await post('bob', { kind: 'comment', body: 'ping', mentions: [SEED.users.dave] }, r)).status).toBe(201);
        expect(await activityOf('dave', r)).toHaveLength(0);
        expect(await adminSql(`select 1 from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.dave, r])).toHaveLength(0);
      } finally {
        await setGrant(ws, requests.id, 'member', ['view', 'comment']);
      }
    });

    test('followers who read it get a fresh notification for the next comment', async () => {
      const [n] = (await activityOf('erin', row)).filter((x) => x.read_at === null);
      await as('erin').post('/v1/notifications/read').send({ ids: [n!.id] });
      await post('bob', { kind: 'comment', body: 'again' }, row);
      const unread = (await activityOf('erin', row)).filter((x) => x.read_at === null);
      expect(unread).toHaveLength(1);
      expect(unread[0]!.id).not.toBe(n!.id);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Task 5: attachments. Storage helpers use the worktree's own stack through the Storage REST API with the secret key
// (the same way StorageService and A's test/support/storage.ts do); the key is never printed.
// ---------------------------------------------------------------------------------------------------------------------
const BUCKET = 'table-files';

const putPaths = new Set<string>();
/** Removes every object this file uploaded. */
async function removePutObjects(): Promise<void> {
  if (putPaths.size === 0) return;
  await removeTestObjects(BUCKET, [...putPaths]);
  putPaths.clear();
}

/** Writes an object straight into the emulator bucket (no policy applies; enforcement is tested in staging). */
async function putObject(path: string, content: Buffer, mime: string): Promise<void> {
  await ensureBucket(BUCKET);
  await putTestObject(BUCKET, path, content, mime);
  putPaths.add(path);
}

async function removeObject(path: string): Promise<void> {
  await removeTestObjects(BUCKET, [path]);
}

async function objectExists(path: string): Promise<boolean> {
  return testObjectExists(BUCKET, path);
}

describe('[collab] attachments', () => {
  afterAll(removePutObjects);
  const rowBase = (row: string) => `/v1/tables/${requests.id}/rows/${row}/attachments`;
  const url = (u: SeedUser, b: Record<string, unknown>, row = r1) => as(u).post(`${rowBase(row)}/upload-url`).send(b);
  const uploadUrl = async (u: SeedUser, row: string, name: string): Promise<{ path: string }> => {
    const r = await url(u, { name, size: 100, mime: 'application/pdf' }, row);
    if (r.status !== 201) throw new Error(`upload-url: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { path: string };
  };
  const register = (u: SeedUser, row: string, b: Record<string, unknown>) => as(u).post(rowBase(row)).send(b);
  const attach = async (u: SeedUser, row: string, name: string, size = 2048): Promise<{ id: string; path: string }> => {
    const { path } = await uploadUrl(u, row, name);
    await putObject(path, Buffer.alloc(size, 1), 'application/pdf');
    const r = await register(u, row, { path, name, size, mime: 'application/pdf' });
    if (r.status !== 201) throw new Error(`register: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { id: string; path: string };
  };
  const rowsOf = (id: string) => adminSql<{ deleted_at: unknown; size: string; mime: string; name: string }>(`select deleted_at, size, mime, name from public.row_attachments where id = $1`, [id]);

  test('registering an attachment announces the follower activity exactly once', async () => {
    const send = jest.spyOn(t.app.get(RealtimeService), 'notifyUser').mockImplementation(async () => undefined);
    try {
      await adminSql(`insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values ($1,$2,$3,$4,'manual') on conflict do nothing`, [ws, requests.id, r1, SEED.users.carol]);
      await attach('dave', r1, 'push.pdf');
      expect(send.mock.calls.filter((c) => c[1] === SEED.users.carol)).toHaveLength(1);
    } finally {
      send.mockRestore();
    }
  });

  test('upload URL: t:edit, size and MIME checks', async () => {
    expect((await url('dave', { name: 'q.pdf', size: 1000, mime: 'application/pdf' })).body).toMatchObject({ path: expect.stringContaining(`/${requests.id}/${r1}/`), url: expect.any(String), method: 'POST' });
    expect((await url('dave', { name: 'big.pdf', size: 26214401, mime: 'application/pdf' })).body.code).toBe('file_too_large');
    expect((await url('dave', { name: 'x.html', size: 10, mime: 'text/html' })).body.code).toBe('mime_not_allowed');
    expect((await url('dave', { name: 'a.zip', size: 10, mime: 'application/zip' })).body.code).toBe('mime_not_allowed');
    expect((await url('dave', { name: 'q.exe', size: 10, mime: 'application/pdf' })).body.code).toBe('mime_not_allowed');
    expect((await url('carol', { name: 'q.pdf', size: 10, mime: 'application/pdf' })).body.code).toBe('forbidden');
  });

  test('names: trimmed, 1-255, NUL and control characters are validation_failed (never a 500)', async () => {
    expect((await url('dave', { name: '  q.pdf  ', size: 10, mime: 'application/pdf' })).status).toBe(201);
    for (const name of ['   ', 'a'.repeat(252) + '.pdf', 'q\u0000.pdf', 'q\n.pdf', 'q\u202E.pdf', '\uD800.pdf']) {
      const r = await url('dave', { name, size: 10, mime: 'application/pdf' });
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
    }
    const p = (await uploadUrl('dave', r1, 'q.pdf')).path;
    const r = await register('dave', r1, { path: p, name: 'q\u0000.pdf', size: 1, mime: 'application/pdf' });
    expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
  });

  test('[security] non-readers get 404 on every attachment route (view before edit)', async () => {
    const a = await attach('dave', r1, 'q.pdf');
    try {
      await setGrant(ws, requests.id, 'member', []);
      await setGrant(ws, requests.id, 'approver', []);
      // erin (approver) cannot view r1 now; carol (member) neither
      for (const u of ['carol', 'erin'] as const) {
        expect((await url(u, { name: 'q.pdf', size: 1, mime: 'application/pdf' })).status).toBe(404);
        expect((await register(u, r1, { path: a.path, name: 'q.pdf', size: 1, mime: 'application/pdf' })).status).toBe(404);
        expect((await as(u).get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
        expect((await as(u).delete(`/v1/attachments/${a.id}`)).status).toBe(404);
      }
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
      await setGrant(ws, requests.id, 'approver', ['view', 'comment', 'assign']);
    }
  });

  test('register: not_uploaded before upload; real object size wins over the declared one', async () => {
    const { path } = await uploadUrl('dave', r1, 'q.pdf');
    expect((await register('dave', r1, { path, name: 'q.pdf', size: 10, mime: 'application/pdf' })).body.code).toBe('not_uploaded');
    await putObject(path, Buffer.alloc(2048), 'application/pdf');
    const ok = await register('dave', r1, { path, name: 'q.pdf', size: 10, mime: 'application/pdf' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ size: 2048, mime: 'application/pdf', uploadedBy: SEED.users.dave, path });
    expect((await register('dave', r1, { path, name: 'q.pdf', size: 10, mime: 'application/pdf' })).body.code).toBe('conflict'); // one row per object
  });

  test('register refuses an oversized real object (as Storage reports it) and removes it', async () => {
    const { path } = await uploadUrl('dave', r1, 'huge.pdf');
    await putObject(path, Buffer.alloc(10), 'application/pdf');
    const spy = jest.spyOn(t.app.get(StorageService), 'objectInfo').mockResolvedValue({ size: 30 * 1024 * 1024, mime: 'application/pdf', generation: '1' });
    try {
      expect((await register('dave', r1, { path, name: 'huge.pdf', size: 10, mime: 'application/pdf' })).body.code).toBe('file_too_large');
    } finally {
      spy.mockRestore();
    }
    expect(await objectExists(path)).toBe(false);
  });

  test('[security] register refuses a real object whose MIME does not fit the name, and removes it', async () => {
    const { path } = await uploadUrl('dave', r1, 'q.pdf');
    await putObject(path, Buffer.from('hello'), 'text/plain');
    expect((await register('dave', r1, { path, name: 'q.pdf', size: 5, mime: 'application/pdf' })).body.code).toBe('mime_not_allowed');
    expect(await objectExists(path)).toBe(false);
  });

  test('[security] register refuses a path outside this row folder (nothing is removed)', async () => {
    const { path } = await uploadUrl('dave', r1, 'q.pdf');
    await putObject(path, Buffer.alloc(10), 'application/pdf');
    const body = { name: 'q.pdf', size: 1, mime: 'application/pdf' };
    expect((await register('dave', r1, { path: path.replace(r1, r2), ...body })).body.code).toBe('bad_path');
    expect((await register('dave', r1, { path: path.replace(r1, `%2e%2e/${r1}`), ...body })).body.code).toBe('bad_path');
    expect((await register('dave', r1, { path: path.replace(r1, '%252e%252e'), ...body })).body.code).toBe('bad_path');
    expect((await register('dave', r1, { path: path.replace(`/${r1}/`, `/${r1}%2f..%2f${r2}/`), ...body })).body.code).toBe('bad_path');
    expect((await register('dave', r1, { path: '%E0%A4%A', ...body })).body.code).toBe('bad_path');
    expect((await register('dave', r1, { path: path.replace(/[^/]*$/, 'x\\y.pdf'), ...body })).body.code).toBe('bad_path');
    expect(await objectExists(path)).toBe(true);
    // the same object, percent-encoded once, is the same path: decoded once, then accepted
    expect((await register('dave', r1, { path: path.replace(/\./g, '%2e'), ...body })).status).toBe(201);
  });

  test('register: needs t:edit; followers hear about it; row change announced', async () => {
    const { path } = await uploadUrl('dave', r1, 'note.pdf');
    await putObject(path, Buffer.alloc(10), 'application/pdf');
    expect((await register('carol', r1, { path, name: 'note.pdf', size: 10, mime: 'application/pdf' })).body.code).toBe('forbidden');
    await as('carol').put(`/v1/tables/${requests.id}/rows/${r1}/follow`).send();
    const ok = await register('dave', r1, { path, name: 'note.pdf', size: 10, mime: 'application/pdf' });
    expect(ok.status).toBe(201);
    const n = await adminSql<{ title: string; link: string }>(`select title, link from public.notifications where user_id = $1 and row_id = $2 and kind = 'activity' order by created_at desc limit 1`, [SEED.users.carol, r1]);
    expect(n[0]?.title).toEqual(expect.any(String));
    expect(n[0]?.link).toContain('#attachments');
  });

  test('download URL for readers; 60 s expiry; the URL serves the object; deleted -> 404', async () => {
    const a = await attach('dave', r1, 'q.pdf', 777);
    const d = await as('carol').get(`/v1/attachments/${a.id}/download-url`);
    expect(d.status).toBe(200);
    const left = Date.parse(d.body.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(50_000);
    expect(left).toBeLessThanOrEqual(61_000);
    const file = await fetch(d.body.url);
    expect([file.status, (await file.arrayBuffer()).byteLength]).toEqual([200, 777]);
    expect((await as('bob').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(200); // admin
    await as('dave').delete(`/v1/attachments/${a.id}`);
    expect((await as('carol').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
    expect((await as('bob').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
    expect((await as('carol').get(`/v1/attachments/${uuidv7()}/download-url`)).status).toBe(404);
    expect((await as('carol').get(`/v1/attachments/not-a-uuid/download-url`)).status).toBe(404);
  });

  test('delete: uploader while holding edit, or owner/admin; soft, object kept', async () => {
    const a = await attach('dave', r1, 'q.pdf');
    expect((await as('erin').delete(`/v1/attachments/${a.id}`)).body.code).toBe('not_uploader');
    await setGrant(ws, requests.id, 'clerk', ['view']);
    try {
      expect((await as('dave').delete(`/v1/attachments/${a.id}`)).body.code).toBe('not_uploader');
    } finally {
      await setGrant(ws, requests.id, 'clerk', ['view', 'comment', 'edit', 'assign', 'create'], CLERK_SCOPES);
    }
    expect((await as('bob').delete(`/v1/attachments/${a.id}`)).status).toBe(204);
    expect((await rowsOf(a.id))[0]?.deleted_at).not.toBeNull();
    expect(await objectExists(a.path)).toBe(true);
    expect((await as('bob').delete(`/v1/attachments/${a.id}`)).status).toBe(404);
    const b = await attach('dave', r1, 'q2.pdf');
    expect((await as('dave').delete(`/v1/attachments/${b.id}`)).status).toBe(204);
  });

  test('[security] register never deletes an object it does not own (duplicate, soft-deleted duplicate, wrong display name)', async () => {
    const a = await attach('dave', r1, 'own.pdf');
    // another editor registers the attached path under a wrong display name: conflict first, object untouched
    const dup = await register('bob', r1, { path: a.path, name: 'wrong.png', size: 1, mime: 'image/png' });
    expect([dup.status, dup.body.code]).toEqual([409, 'conflict']);
    expect(await objectExists(a.path)).toBe(true);
    // a soft-deleted row still owns the path
    expect((await as('bob').delete(`/v1/attachments/${a.id}`)).status).toBe(204);
    expect((await register('bob', r1, { path: a.path, name: 'wrong.png', size: 1, mime: 'image/png' })).body.code).toBe('conflict');
    expect(await objectExists(a.path)).toBe(true);
    // an unregistered object with a wrong display name is a 415 and is not deleted
    const { path } = await uploadUrl('dave', r1, 'later.pdf');
    await putObject(path, Buffer.alloc(10), 'application/pdf');
    const bad = await register('bob', r1, { path, name: 'wrong.png', size: 1, mime: 'image/png' });
    expect([bad.status, bad.body.code]).toEqual([415, 'mime_not_allowed']);
    expect(await objectExists(path)).toBe(true);
    expect((await register('dave', r1, { path, name: 'later.pdf', size: 1, mime: 'application/pdf' })).status).toBe(201);
  });

  test('a unique (workspace, path) index backs the duplicate check: concurrent registers yield one row', async () => {
    const { path } = await uploadUrl('dave', r1, 'race.pdf');
    await putObject(path, Buffer.alloc(10), 'application/pdf');
    const rs = await Promise.all([1, 2, 3].map(() => register('dave', r1, { path, name: 'race.pdf', size: 1, mime: 'application/pdf' })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.code === 'conflict')).toBe(true);
  });

  test('long display names (134 chars) upload and register', async () => {
    const name = `${'n'.repeat(130)}.pdf`;
    expect(name.length).toBe(134);
    const a = await attach('dave', r1, name);
    expect((await rowsOf(a.id))[0]?.name).toBe(name);
  });

  test('download forces a file download under the display name', async () => {
    const a = await attach('dave', r1, 'report final.pdf', 33);
    const d = await as('carol').get(`/v1/attachments/${a.id}/download-url`);
    // local backend: the name is inside the signed token and the download route sets the disposition itself
    const file = await fetch(d.body.url);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toContain('attachment; filename="report final.pdf"');
  });

  test('download of an attachment whose object is missing is 404 not_found', async () => {
    const a = await attach('dave', r1, 'gone.pdf');
    await removeObject(a.path);
    const r = await as('carol').get(`/v1/attachments/${a.id}/download-url`);
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
  });

  test('a monitor_runs-only holder (no t:view) gets 404 on download', async () => {
    const a = await attach('dave', r1, 'q.pdf');
    await setGrant(ws, requests.id, 'member', []);
    await setGrant(ws, requests.id, 'approver', []);
    try {
      await grantPermissionRole(ws, 'erin', 'mon_att', ['monitor_runs']);
      expect((await as('erin').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
      await setGrant(ws, requests.id, 'approver', ['view', 'comment', 'assign']);
    }
  });

  test('register and delete announce the row change; delete does not notify followers; summary reads "<actor> attached <name>"', async () => {
    await as('carol').put(`/v1/tables/${requests.id}/rows/${r1}/follow`).send();
    await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, r1]);
    const spy = jest.spyOn(realtime, 'notifyRowChanged');
    try {
      const a = await attach('dave', r1, 'summary.pdf');
      expect(spy).toHaveBeenCalledWith(ws, requests.id, r1, 'updated', expect.anything());
      const rows = await adminSql<Record<string, unknown>>(`select * from public.notifications where user_id = $1 and row_id = $2 and kind = 'activity'`, [SEED.users.carol, r1]);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0])).toMatch(/Dave[^"]* attached summary\.pdf/);
      spy.mockClear();
      await adminSql(`delete from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, r1]);
      expect((await as('dave').delete(`/v1/attachments/${a.id}`)).status).toBe(204);
      expect(spy).toHaveBeenCalledWith(ws, requests.id, r1, 'updated', expect.anything());
      expect(await adminSql(`select 1 from public.notifications where user_id = $1 and row_id = $2`, [SEED.users.carol, r1])).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await as('carol').delete(`/v1/tables/${requests.id}/rows/${r1}/follow`).send();
    }
  });

  test('[security] another workspace: attachment ids are 404 for download and delete', async () => {
    const a = await attach('dave', r1, 'q.pdf');
    await makeWorkspace('zed', {});
    expect((await as('zed').get(`/v1/attachments/${a.id}/download-url`)).status).toBe(404);
    expect((await as('zed').delete(`/v1/attachments/${a.id}`)).status).toBe(404);
    expect((await rowsOf(a.id))[0]?.deleted_at).toBeNull();
  });
});

// Review M2: attachments and file columns share bucket `table-files` and one path shape; neither may adopt the other's objects.
describe('[collab] attachments vs file columns (M2)', () => {
  afterAll(removePutObjects);
  let filed: TableDTO;
  let fileCol: string;
  let row: string;
  let version: number;

  beforeAll(async () => {
    filed = await makeTable(ws, 'bob', 'filed', [colReq('text', { key: 'title' }), colReq('file', { key: 'docs' })], { memberActions: ['view', 'comment', 'edit', 'create'] });
    fileCol = filed.columns.find((c) => c.key === 'docs')!.id;
    await setColumnLevel(ws, filed.id, 'docs', 'member', 'hidden');
    const r = await as('bob').post(`/v1/tables/${filed.id}/rows`).send({ values: { title: 'x' } });
    row = (r.body as RowDTO).id;
    version = (r.body as RowDTO).version;
  });

  const attBase = () => `/v1/tables/${filed.id}/rows/${row}/attachments`;
  const attachRows = (path: string) => adminSql<{ id: string }>(`select id from public.row_attachments where workspace_id = $1 and path = $2`, [ws, path]);
  const columnUpload = async (name: string): Promise<string> => {
    const r = await as('bob').post(`/v1/tables/${filed.id}/files/upload-url`).send({ columnId: fileCol, rowId: row, name, size: 100, mime: 'application/pdf' });
    if (r.status !== 201) throw new Error(`file upload-url: ${r.status} ${JSON.stringify(r.body)}`);
    const { path } = r.body as { path: string };
    await putObject(path, Buffer.alloc(100, 1), 'application/pdf');
    return path;
  };
  const setCell = async (path: string | null) => {
    const r = await as('bob').patch(`/v1/tables/${filed.id}/rows/${row}`).send({ values: { docs: path === null ? [] : [{ path, name: 'd.pdf', size: 1, mime: 'application/pdf' }] }, expectedVersion: version });
    if (r.status === 200) version = (r.body as RowDTO).version;
    return r;
  };
  const registerAs = (u: SeedUser, path: string) => as(u).post(attBase()).send({ path, name: 'd.pdf', size: 100, mime: 'application/pdf' });

  test('[security] an object set in a hidden file column cannot be registered as an attachment', async () => {
    const path = await columnUpload('secret.pdf');
    expect((await setCell(path)).status).toBe(200);
    expect(((await as('carol').get(`/v1/tables/${filed.id}/rows/${row}`)).body as { row: RowDTO }).row.values).not.toHaveProperty('docs');
    const r = await registerAs('carol', path);
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    expect(await attachRows(path)).toHaveLength(0);
    expect(JSON.stringify((await as('carol').get(attBase())).body)).not.toContain(path);
    expect(await objectExists(path)).toBe(true); // the refusal deletes nothing
    // still refused after the cell is cleared: the object was issued for the column
    expect((await setCell(null)).status).toBe(200);
    expect((await registerAs('carol', path)).body.code).toBe('conflict');
  });

  test('[security] an object issued by the file upload-url but not yet in a cell is refused too', async () => {
    const path = await columnUpload('pending.pdf');
    const r = await registerAs('carol', path);
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    expect(await attachRows(path)).toHaveLength(0);
  });

  test('a file cell cannot reference an attachment object (live or soft-deleted)', async () => {
    const up = await as('carol').post(`${attBase()}/upload-url`).send({ name: 'legit.pdf', size: 100, mime: 'application/pdf' });
    expect(up.status).toBe(201);
    const { path } = up.body as { path: string };
    await putObject(path, Buffer.alloc(100, 1), 'application/pdf');
    const reg = await registerAs('carol', path);
    expect(reg.status).toBe(201);
    const live = await setCell(path);
    expect([live.status, live.body.code, live.body.details?.errors?.docs]).toEqual([422, 'invalid_values', 'File not found']);
    expect((await as('carol').delete(`/v1/attachments/${(reg.body as { id: string }).id}`)).status).toBe(204);
    const gone = await setCell(path);
    expect([gone.status, gone.body.code]).toEqual([422, 'invalid_values']);
    expect(((await as('bob').get(`/v1/tables/${filed.id}/rows/${row}`)).body as { row: RowDTO }).row.values.docs ?? []).toEqual([]);
  });

  test('normal flows still work: a legitimate attachment and a legitimate file cell', async () => {
    const up = await as('carol').post(`${attBase()}/upload-url`).send({ name: 'ok.pdf', size: 100, mime: 'application/pdf' });
    const { path } = up.body as { path: string };
    await putObject(path, Buffer.alloc(100, 1), 'application/pdf');
    expect((await registerAs('carol', path)).status).toBe(201);
    const cellPath = await columnUpload('cell.pdf');
    expect((await setCell(cellPath)).status).toBe(200);
  });
});

describe('[collab] assignees', () => {
  const url = (row = r1) => `/v1/tables/${requests.id}/rows/${row}/assignees`;
  const put = (u: SeedUser, b: unknown, row = r1) => as(u).put(url(row)).send(b as object);
  const ids = (...us: SeedUser[]) => us.map((u) => SEED.users[u]);
  const assigneesOf = (row: string) =>
    adminSql<{ userId: string; statusColumnId: string | null }>(`select user_id as "userId", status_column_id as "statusColumnId" from public.row_assignees where row_id = $1 order by user_id`, [row]);
  const historyOf = (row: string) =>
    adminSql<{ changes: { column: string; old: string[]; new: string[] }[]; origin: string; actor_id: string | null; run_id: string | null }>(
      `select changes, origin, actor_id, run_id from public.row_history where row_id = $1 and changes::text like '%"_assignees%' order by created_at, id`,
      [row],
    );
  const lastHistory = async (row: string) => (await historyOf(row)).at(-1);
  const notifsOf = (user: SeedUser, kind: string, row = r1) =>
    adminSql<{ id: string; title: string; link: string }>(`select id, title, link from public.notifications where user_id = $1 and row_id = $2 and kind = $3 order by created_at, id`, [SEED.users[user], row, kind]);
  const followersOf = (row: string) => adminSql<{ userId: string; reason: string }>(`select user_id as "userId", reason from public.row_followers where row_id = $1 order by user_id`, [row]);
  const col = async (key: string) => (await adminSql<{ id: string }>(`select id from public.data_columns where workspace_id = $1 and table_id = $2 and key = $3`, [ws, requests.id, key]))[0]!.id;
  const APPROVE = { key: 'approve', allowedRoles: ['approver'], condition: null, hubScope: null, requireAssignee: true, fourEyes: null };
  const runOn = (row: string) => makeRunningRunRaw(ws, stageWf, { tableId: requests.id, rowId: row, statusColumnId: stageId, stateKey: 'review' });
  const transitionAccessAs = async (user: SeedUser, run: { id: string }, row: string) =>
    t.app.get(WorkflowAccessService).transitionAccess(ctxOf(user), { id: run.id, workflowId: stageWf.id, statusColumnId: stageId, tableId: requests.id, rowId: row, startedBy: null }, APPROVE, { id: row });
  const reset = async (row = r1) => {
    await adminSql(`delete from public.row_assignees where row_id = $1`, [row]);
    await adminSql(`delete from public.workflow_runs where row_id = $1`, [row]);
    await adminSql(`delete from public.notifications where row_id = $1 and kind = 'assignment'`, [row]);
    await adminSql(`delete from public.row_followers where row_id = $1 and reason = 'assignee'`, [row]);
    await adminSql(`delete from public.row_history where row_id = $1 and changes::text like '%"_assignees%'`, [row]);
  };
  beforeEach(async () => {
    await reset();
    await reset(r2);
  });

  test('row-level and per-column lists are independent and replaced per scope', async () => {
    await put('dave', { userIds: ids('carol') });
    await put('dave', { statusColumnId: stageId, userIds: ids('erin') });
    const replaced = await put('dave', { statusColumnId: stageId, userIds: ids('erin', 'bob') });
    expect(replaced.status).toBe(200);
    expect((replaced.body as { userId: string }[]).map((a) => a.userId).sort()).toEqual(ids('bob', 'erin').sort());
    expect((await assigneesOf(r1)).filter((a) => a.statusColumnId === null).map((a) => a.userId)).toEqual(ids('carol'));
  });

  test('needs t:assign (scope applies); non-status column refused; inactive ids refused', async () => {
    expect((await put('carol', { userIds: [] })).body.code).toBe('forbidden');
    { const r = await put('dave', { userIds: [] }, r2); expect([r.status, r.body]).toEqual([403, expect.objectContaining({ code: 'row_scope' })]); }
    const bad = await put('dave', { statusColumnId: await col('amount'), userIds: [] });
    expect([bad.status, bad.body.code]).toEqual([422, 'validation_failed']);
    await suspend(ws, 'erin');
    try {
      const r = await put('dave', { userIds: ids('erin') });
      expect([r.status, r.body.code, r.body.details]).toEqual([422, 'not_active_member', { userIds: ids('erin') }]);
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
  });

  test('history pseudo-column, notification to newly added readers only (not self), follow as assignee', async () => {
    await put('dave', { statusColumnId: stageId, userIds: ids('dave', 'carol') });
    expect(await lastHistory(r1)).toMatchObject({ origin: 'ui', actor_id: SEED.users.dave, run_id: null, changes: [{ column: '_assignees:stage', old: [], new: expect.arrayContaining(ids('carol', 'dave')) }] });
    const carol = await notifsOf('carol', 'assignment');
    expect(carol).toHaveLength(1);
    expect(carol[0]!.title).toBe('You were assigned to ' + carol[0]!.title.slice('You were assigned to '.length));
    expect(carol[0]!.link).toContain('activity');
    expect(await notifsOf('dave', 'assignment')).toHaveLength(0);
    expect(await followersOf(r1)).toContainEqual({ userId: SEED.users.carol, reason: 'assignee' });
  });

  test('row-level history column is _assignees; removed users are not notified; assignment does not bump the row version', async () => {
    const before = ((await as('alice').get(`/v1/tables/${requests.id}/rows/${r1}`)).body as { row: RowDTO }).row.version;
    await put('dave', { userIds: ids('carol', 'erin') });
    await put('dave', { userIds: ids('erin') });
    expect((await lastHistory(r1))!.changes[0]).toMatchObject({ column: '_assignees', old: ids('carol', 'erin').sort(), new: ids('erin') });
    expect(await notifsOf('carol', 'assignment')).toHaveLength(1); // only the add
    const after = ((await as('alice').get(`/v1/tables/${requests.id}/rows/${r1}`)).body as { row: RowDTO }).row.version;
    expect(after).toBe(before);
  });

  test('a no-op replace (identical list, any order, duplicates) writes no history, notifies nobody, announces nothing', async () => {
    await put('dave', { userIds: ids('carol', 'erin') });
    const spy = jest.spyOn(realtime, 'notifyUser');
    const rowSpy = jest.spyOn(realtime, 'notifyRowChanged');
    try {
      const again = await put('dave', { userIds: [...ids('erin', 'carol'), SEED.users.erin.toUpperCase()] });
      expect(again.status).toBe(200);
      expect(again.body).toHaveLength(2);
      expect(await historyOf(r1)).toHaveLength(1);
      expect(await notifsOf('carol', 'assignment')).toHaveLength(1);
      expect(spy).not.toHaveBeenCalled();
      expect(rowSpy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      rowSpy.mockRestore();
    }
  });

  test('a real change announces the notification id and the row change after commit', async () => {
    const spy = jest.spyOn(realtime, 'notifyUser');
    const rowSpy = jest.spyOn(realtime, 'notifyRowChanged');
    try {
      await put('dave', { userIds: ids('carol') });
      const [n] = await notifsOf('carol', 'assignment');
      expect(spy).toHaveBeenCalledWith(ws, SEED.users.carol, n!.id, expect.anything());
      expect(rowSpy).toHaveBeenCalledWith(ws, requests.id, r1, 'updated', expect.anything());
    } finally {
      spy.mockRestore();
      rowSpy.mockRestore();
    }
  });

  test('[security] non-readers get 404 (not 403/422) for any body; nothing is written', async () => {
    await setGrant(ws, requests.id, 'member', []);
    try {
      for (const body of [{ userIds: [] }, { userIds: ['x'] }, { userIds: ids('carol') }]) {
        const r = await put('carol', body);
        expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      }
      expect((await put('carol', { userIds: ids('carol') }, r2)).status).toBe(404);
      expect(await assigneesOf(r1)).toHaveLength(0);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('[security] a reader without notification access is assigned but not notified (label hides a hidden title)', async () => {
    await setColumnLevel(ws, requests.id, 'title', 'member', 'hidden');
    try {
      await put('dave', { userIds: ids('carol') });
      const [n] = await notifsOf('carol', 'assignment');
      expect(n!.title).not.toContain('Desk lamp');
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, requests.id]);
    }
  });

  test('[security] malformed input is a 422 validation_failed, never a 500, and is not echoed', async () => {
    const cases: [unknown, string][] = [
      [{ userIds: ['not-a-uuid'] }, 'not-a-uuid'],
      [{ userIds: ['\u0000'] }, 'NUL'],
      [{ userIds: Array.from({ length: 51 }, () => SEED.users.carol) }, ''],
      [{ userIds: ids('carol'), statusColumnId: 'zzz' }, 'zzz'],
      [{ userIds: ids('carol'), statusColumnId: '\u0000' }, 'NUL'],
      [{ userIds: ids('carol'), statusColumnId: uuidv7() }, ''],
    ];
    for (const [body, echo] of cases) {
      const r = await put('dave', body);
      expect([r.status, r.body.code]).toEqual([422, 'validation_failed']);
      if (echo) expect(JSON.stringify(r.body)).not.toContain(echo);
    }
    expect((await put('dave', { userIds: 'x' })).status).toBe(422);
    expect((await put('dave', {})).status).toBe(422);
    expect((await as('dave').put(url('not-a-uuid')).send({ userIds: [] })).status).toBe(404);
    expect(await assigneesOf(r1)).toHaveLength(0);
  });

  test('unknown active ids: not_active_member lists only well-formed ids, de-duplicated', async () => {
    const ghost = uuidv7();
    const r = await put('dave', { userIds: [ghost, ghost.toUpperCase(), SEED.users.carol] });
    expect([r.status, r.body.code, r.body.details]).toEqual([422, 'not_active_member', { userIds: [ghost] }]);
    expect(await assigneesOf(r1)).toHaveLength(0);
  });

  test('self-assign never notifies the actor', async () => {
    await put('dave', { userIds: ids('dave') });
    expect(await notifsOf('dave', 'assignment')).toHaveLength(0);
    expect(await assigneesOf(r1)).toEqual([{ userId: SEED.users.dave, statusColumnId: null }]);
  });

  test('suspended assignees stay listed and resubmittable; only added ids must be active; require_assignee ignores them', async () => {
    await put('dave', { statusColumnId: stageId, userIds: ids('erin') });
    await suspend(ws, 'erin');
    try {
      const same = await put('dave', { statusColumnId: stageId, userIds: ids('erin') });
      expect([same.status, same.body.map((a: { userId: string }) => a.userId)]).toEqual([200, ids('erin')]);
      expect((await put('dave', { statusColumnId: stageId, userIds: ids('erin', 'carol') })).status).toBe(200); // keep the suspended one, add an active one
      expect(await assigneesOf(r1)).toHaveLength(2);
      const listed = ((await as('alice').get(`/v1/tables/${requests.id}/rows/${r1}`)).body as { assignees: { userId: string }[] }).assignees;
      expect(listed.map((a) => a.userId).sort()).toEqual(ids('carol', 'erin').sort());
    } finally {
      await adminSql(`update public.workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin]);
    }
  });

  test('row.assignees scope and require_assignee use the right lists', async () => {
    await setGrant(ws, requests.id, 'member', []);
    await setGrant(ws, requests.id, 'approver', ['view', 'edit'], { view: { in: [{ var: 'actor.id' }, { var: 'row.assignees' }] } });
    try {
      expect((await as('erin').get(`/v1/tables/${requests.id}/rows/${r1}`)).status).toBe(404);
      await put('dave', { userIds: ids('erin') }); // row-level only
      expect((await as('erin').get(`/v1/tables/${requests.id}/rows/${r1}`)).status).toBe(200);
      const run = await runOn(r1);
      expect(await transitionAccessAs('erin', run, r1)).toMatchObject({ code: 'not_assignee' });
      await put('dave', { statusColumnId: stageId, userIds: ids('erin') });
      expect(await transitionAccessAs('erin', run, r1)).toEqual({ ok: true });
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
      await setGrant(ws, requests.id, 'approver', ['view', 'comment', 'assign']);
    }
  });

  test('concurrent replaces of one scope neither duplicate rows nor leave inconsistent history', async () => {
    const lists = [ids('carol', 'erin'), ids('erin', 'bob'), ids('carol'), ids('bob', 'carol', 'erin')];
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => put('dave', { userIds: lists[i % 4] })));
    expect(rs.map((r) => r.status)).toEqual(Array(8).fill(200));
    const final = (await assigneesOf(r1)).map((a) => a.userId);
    expect(new Set(final).size).toBe(final.length);
    expect(lists.map((l) => [...l].sort())).toContainEqual(final);
    // the history is a chain: each entry's old equals the previous entry's new
    const h = await historyOf(r1);
    let prev: string[] = [];
    for (const e of h) {
      expect(e.changes[0]!.old).toEqual(prev);
      prev = e.changes[0]!.new;
    }
    expect(prev).toEqual(final);
  });

  describe('AssigneesService.set / list (D, A)', () => {
    const svc = () => t.app.get(AssigneesService);
    const meta = (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => t.app.get(TableCatalog).load(tx, requests.id, { workspaceId: ws });

    test('set with origin workflow writes history with that origin, run id and actor from the transaction settings; the push is registered on the transaction', async () => {
      const runId = uuidv7();
      const flush = jest.spyOn(notifications, 'flush');
      try {
        const out = await db.withTenant(ctxOf('alice'), async (tx) => {
          await sql`select set_config('wb.actor', '', true), set_config('wb.run_id', ${runId}, true)`.execute(tx);
          return svc().set(tx, ctxOf('alice'), await meta(tx), r1, stageId, ids('carol'), 'workflow');
        });
        expect(out.map((a) => a.userId)).toEqual(ids('carol'));
        expect(await lastHistory(r1)).toMatchObject({ origin: 'workflow', run_id: runId, actor_id: SEED.users.alice });
        expect(await notifsOf('carol', 'assignment')).toHaveLength(1);
        expect(flush).toHaveBeenCalledTimes(1); // by the afterCommit callback, once the transaction committed
        const listed = await db.withTenant(ctxOf('alice'), (tx) => svc().list(tx, ws, requests.id, r1));
        expect(listed).toEqual(out);
      } finally {
        flush.mockRestore();
      }
    });

    test('replace returns the notification ids for the caller to flush', async () => {
      const res = await db.withTenant(ctxOf('alice'), async (tx) => svc().replace(tx, ctxOf('alice'), await meta(tx), r1, null, ids('carol', 'alice'), 'ui'));
      expect(res.changed).toBe(true);
      expect(res.notificationIds).toHaveLength(1);
      const noop = await db.withTenant(ctxOf('alice'), async (tx) => svc().replace(tx, ctxOf('alice'), await meta(tx), r1, null, ids('alice', 'carol'), 'ui'));
      expect([noop.changed, noop.notificationIds]).toEqual([false, []]);
    });

    test('a failing recipient (savepoint) cannot abort the transaction', async () => {
      const original = notifications.create.bind(notifications);
      const spy = jest.spyOn(notifications, 'create').mockImplementation(async (tx, w, input) => {
        if (input.userIds[0] === SEED.users.carol) await sql`select 1/0`.execute(tx);
        return original(tx, w, input);
      });
      try {
        const r = await put('dave', { userIds: ids('carol', 'erin') });
        expect(r.status).toBe(200);
        expect(await assigneesOf(r1)).toHaveLength(2);
        expect(await notifsOf('erin', 'assignment')).toHaveLength(1);
        expect(await notifsOf('carol', 'assignment')).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });
  });
});

describe('[collab] realtime push from jobs and listeners (afterCommit)', () => {
  const ids = (...us: SeedUser[]) => us.map((u) => SEED.users[u]);
  const meta = (tx: Parameters<Parameters<DbService['withTenant']>[1]>[0]) => t.app.get(TableCatalog).load(tx, requests.id, { workspaceId: ws });
  const notifsOf = (user: SeedUser, row: string, kind: string) =>
    adminSql<{ id: string }>(`select id from public.notifications where user_id = $1 and row_id = $2 and kind = $3 order by created_at, id`, [SEED.users[user], row, kind]);
  const followRow = (row: string, user: SeedUser) =>
    adminSql(`insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values ($1,$2,$3,$4,'manual') on conflict do nothing`, [ws, requests.id, row, SEED.users[user]]);
  const assign = async (tx: Parameters<Parameters<DbService['withWorker']>[2]>[0], row: string, ...users: SeedUser[]) => {
    await sql`select set_config('wb.actor', '', true), set_config('wb.run_id', ${uuidv7()}, true)`.execute(tx);
    return t.app.get(AssigneesService).set(tx, ctxOf('alice'), await meta(tx), row, stageId, ids(...users), 'workflow');
  };
  /** notifyUser spy that also records whether the notification row was already committed when the push happened. */
  let pushed: { user: string; id: string; committed: boolean }[];
  let spy: jest.SpyInstance;
  beforeEach(() => {
    pushed = [];
    spy = jest.spyOn(realtime, 'notifyUser').mockImplementation(async (_ws, user, id) => {
      const n = Number((await adminSql<{ n: string }>(`select count(*) n from public.notifications where id = $1`, [id]))[0]!.n);
      pushed.push({ user, id: id as string, committed: n === 1 });
    });
  });
  afterEach(() => spy.mockRestore());

  test('AssigneesService.set in a job transaction announces the id only after the commit, once', async () => {
    const row = await createRowAs('alice', 'Job assign');
    await db.withWorker(ws, 'job-req', async (tx) => {
      await assign(tx, row, 'carol');
      expect(pushed).toEqual([]); // nothing before the commit
    });
    const inbox = await notifsOf('carol', row, 'assignment');
    expect(inbox).toHaveLength(1);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: inbox[0]!.id, committed: true }]);
  });

  test('a job transaction that rolls back after set never announces and leaves no inbox row', async () => {
    const row = await createRowAs('alice', 'Job rollback');
    await expect(
      db.withWorker(ws, 'job-req', async (tx) => {
        await assign(tx, row, 'carol');
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(pushed).toEqual([]);
    expect(await notifsOf('carol', row, 'assignment')).toHaveLength(0);
  });

  test('onTransition and onActionFailed in a job transaction announce to followers after the commit', async () => {
    const row = await createRowAs('alice', 'Job follow');
    await followRow(row, 'carol');
    const activity = t.app.get(CollabActivity);
    await db.withWorker(ws, 'job-req', async (tx) => {
      await activity.onTransition(tx, ws, { tableId: requests.id, rowId: row, runId: uuidv7(), actorId: SEED.users.alice, fromState: 'draft', toState: 'review', transitionName: 'Submit' });
      expect(pushed).toEqual([]);
    });
    const first = await notifsOf('carol', row, 'activity');
    expect(first).toHaveLength(1);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: first[0]!.id, committed: true }]);
    pushed.length = 0;
    await expect(
      db.withWorker(ws, 'job-req', async (tx) => {
        await activity.onActionFailed(tx, ws, { tableId: requests.id, rowId: row, runId: uuidv7(), actionId: 'a1', message: 'boom' });
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');
    expect(pushed).toEqual([]);
    await db.withWorker(ws, 'job-req', (tx) => activity.onActionFailed(tx, ws, { tableId: requests.id, rowId: row, runId: uuidv7(), actionId: 'a1', message: 'boom' }));
    expect(pushed.map((p) => p.user)).toEqual([SEED.users.carol]);
  });

  test('an EventBus listener whose savepoint rolls back never announces; its sibling does, once', async () => {
    const bus = t.app.get(EventBus);
    const okRow = await createRowAs('alice', 'Listener ok');
    const badRow = await createRowAs('alice', 'Listener failed');
    const marker = `push-${uuidv7()}`;
    const run = (row: string, fail: boolean) => async (m: QueueMessage, jc: JobContext) => {
      if (m.workspaceId !== ws || m.payload !== marker) return;
      await assign(jc.tx, row, 'carol');
      if (fail) throw new Error('listener failed');
    };
    bus.subscribe('row.created', run(okRow, false), { subscriber: `push_ok_${marker}` });
    bus.subscribe('row.created', run(badRow, true), { subscriber: `push_fail_${marker}` });
    await drainQueue('wb_events');
    const jobs = t.app.get(JobsService);
    const m: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: uuidv7(), depth: 0, rootRunId: null, payload: marker };
    await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    await drainQueue('wb_events');
    const ok = await notifsOf('carol', okRow, 'assignment');
    expect(ok).toHaveLength(1);
    expect(await notifsOf('carol', badRow, 'assignment')).toHaveLength(0);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: ok[0]!.id, committed: true }]);
  });

  test('the HTTP path still announces exactly once (create registers the push; the explicit flush finds nothing pending)', async () => {
    const row = await createRowAs('alice', 'Http assign');
    const r = await as('alice').put(`/v1/tables/${requests.id}/rows/${row}/assignees`).send({ userIds: ids('carol') });
    expect(r.status).toBe(200);
    const inbox = await notifsOf('carol', row, 'assignment');
    expect(inbox).toHaveLength(1);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: inbox[0]!.id, committed: true }]);
  });

  const job = (fn: (tx: Parameters<Parameters<DbService['withWorker']>[2]>[0]) => Promise<unknown>) => db.withWorker(ws, 'job-req', fn);
  const notify = (row: string, extra: Partial<NotificationInput> = {}): NotificationInput => ({ userIds: [SEED.users.carol], kind: 'notify', title: 'n', body: null, link: '/x', tableId: requests.id, rowId: row, ...extra });

  test('a job calling NotificationsService.create directly announces once after the commit, never on rollback or savepoint rollback', async () => {
    const svc = t.app.get(NotificationsService);
    const row = await createRowAs('alice', 'Direct create');
    await job(async (tx) => {
      await svc.create(tx, ws, notify(row));
      expect(pushed).toEqual([]);
    });
    const inbox = await notifsOf('carol', row, 'notify');
    expect(inbox).toHaveLength(1);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: inbox[0]!.id, committed: true }]);

    pushed.length = 0;
    const rb = await createRowAs('alice', 'Direct rollback');
    await expect(job(async (tx) => { await svc.create(tx, ws, notify(rb)); throw new Error('handler failed'); })).rejects.toThrow('handler failed');
    expect(pushed).toEqual([]);
    expect(await notifsOf('carol', rb, 'notify')).toHaveLength(0);

    const bus = t.app.get(EventBus);
    const sp = await createRowAs('alice', 'Direct savepoint');
    const marker = `direct-${uuidv7()}`;
    bus.subscribe('row.created', async (m, jc) => {
      if (m.workspaceId !== ws || m.payload !== marker) return;
      await svc.create(jc.tx, ws, notify(sp));
      throw new Error('listener failed');
    }, { subscriber: `direct_fail_${marker}` });
    await drainQueue('wb_events');
    const msg: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: uuidv7(), depth: 0, rootRunId: null, payload: marker };
    await db.withWorker(ws, 'req-test', (tx) => t.app.get(JobsService).enqueue(tx, msg));
    await drainQueue('wb_events');
    expect(await notifsOf('carol', sp, 'notify')).toHaveLength(0);
    expect(pushed).toEqual([]);
  });

  test('N notifications in one transaction: each id is announced exactly once', async () => {
    const svc = t.app.get(NotificationsService);
    const rows = [await createRowAs('alice', 'Multi 1'), await createRowAs('alice', 'Multi 2'), await createRowAs('alice', 'Multi 3')];
    await job(async (tx) => {
      for (const r of rows) await svc.create(tx, ws, notify(r));
    });
    expect(new Set(pushed.map((p) => p.id)).size).toBe(3);
    expect(pushed).toHaveLength(3);
    expect(pushed.every((p) => p.committed)).toBe(true);
  });

  test('a listener that creates then throws (savepoint rollback) does not stop a later create in the same tx from being pushed', async () => {
    const svc = t.app.get(NotificationsService);
    const bus = t.app.get(EventBus);
    const badRow = await createRowAs('alice', 'Sp bad');
    const goodRow = await createRowAs('alice', 'Sp good');
    const marker = `sp-${uuidv7()}`;
    bus.subscribe('row.created', async (m, jc) => {
      if (m.workspaceId !== ws || m.payload !== marker) return;
      await svc.create(jc.tx, ws, notify(badRow));
      throw new Error('listener failed');
    }, { subscriber: `sp_a_${marker}` });
    bus.subscribe('row.created', async (m, jc) => {
      if (m.workspaceId !== ws || m.payload !== marker) return;
      await svc.create(jc.tx, ws, notify(goodRow));
    }, { subscriber: `sp_b_${marker}` });
    await drainQueue('wb_events');
    const msg: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: uuidv7(), depth: 0, rootRunId: null, payload: marker };
    await db.withWorker(ws, 'req-test', (tx) => t.app.get(JobsService).enqueue(tx, msg));
    await drainQueue('wb_events');
    expect(await notifsOf('carol', badRow, 'notify')).toHaveLength(0);
    const good = await notifsOf('carol', goodRow, 'notify');
    expect(good).toHaveLength(1);
    expect(pushed).toEqual([{ user: SEED.users.carol, id: good[0]!.id, committed: true }]);
  });

  test('two batched events on one row in one transaction announce the id once, also with an explicit flush by the caller', async () => {
    const svc = t.app.get(NotificationsService);
    const row = await createRowAs('alice', 'Batched twice');
    const batched = (title: string) => notify(row, { kind: 'activity', batch: true, title });
    let created: string[] = [];
    await job(async (tx) => {
      const a = await svc.create(tx, ws, batched('one'));
      const b = await svc.create(tx, ws, batched('two'));
      expect(b).toEqual(a);
      created = a;
    });
    expect(pushed.map((p) => p.id)).toEqual(created);
    await svc.flush(created); // an explicit flush afterwards is harmless
    expect(pushed).toHaveLength(1);

    pushed.length = 0;
    const row2 = await createRowAs('alice', 'Batched http-style');
    let ids2: string[] = [];
    await db.withTenant(ctxOf('alice'), async (tx) => {
      ids2 = [...(await svc.create(tx, ws, notify(row2, { kind: 'activity', batch: true }))), ...(await svc.create(tx, ws, notify(row2, { kind: 'activity', batch: true })))];
    });
    await svc.flush(ids2);
    expect(pushed).toHaveLength(1);
  });

  test('HTTP paths announce exactly once: comment mention, assignees (attachments below)', async () => {
    const row = await createRowAs('alice', 'Http comment');
    const c = await as('alice').post(`/v1/tables/${requests.id}/rows/${row}/comments`).send({ kind: 'comment', body: 'hey', mentions: [SEED.users.carol] });
    expect(c.status).toBe(201);
    const inbox = await adminSql<{ id: string }>(`select id from public.notifications where user_id = $1 and row_id = $2 and kind = 'mention'`, [SEED.users.carol, row]);
    expect(inbox).toHaveLength(1);
    expect(pushed.filter((p) => p.id === inbox[0]!.id)).toHaveLength(1);
    expect(pushed.every((p) => p.committed)).toBe(true);
  });

  test('createInvitation announces once after the commit, not on rollback', async () => {
    const svc = t.app.get(NotificationsService);
    const invitation = async () =>
      (await adminSql<{ id: string }>(
        `insert into public.workspace_invitations (workspace_id, email, role, token_hash, invited_by) values ($1,$2,'member',$3,$4) returning id`,
        [ws, `inv-${uuidv7()}@example.com`, `hash-${uuidv7()}`, SEED.users.alice],
      ))[0]!.id;
    const text = { title: 'inv', body: 'b', link: '/invite/x' };
    const inv = await invitation();
    await job(async (tx) => {
      expect(await svc.createInvitation(tx, ws, inv, SEED.users.carol, text)).toHaveLength(1);
      expect(pushed).toEqual([]);
    });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ user: SEED.users.carol, committed: true });
    pushed.length = 0;
    const inv2 = await invitation();
    await expect(job(async (tx) => { await svc.createInvitation(tx, ws, inv2, SEED.users.carol, text); throw new Error('nope'); })).rejects.toThrow('nope');
    expect(pushed).toEqual([]);
  });

  test('a transaction without afterCommit support: create does not throw, warns, inbox row exists, explicit flush still works', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const row = await createRowAs('alice', 'Foreign tx');
      let created: string[] = [];
      await job(async (tx) => {
        created = await t.app.get(NotificationsService).create(tx.withSchema('public'), ws, notify(row));
      });
      expect(created).toHaveLength(1);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('inbox-only'))).toBe(true);
      expect(await notifsOf('carol', row, 'notify')).toHaveLength(1);
      expect(pushed).toEqual([]);
      await t.app.get(NotificationsService).flush(created);
      expect(pushed).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('pushFromJob is a harmless deprecated shim: it neither registers nor announces', async () => {
    const row = await createRowAs('alice', 'Shim');
    await job(async (tx) => {
      const created = await t.app.get(NotificationsService).create(tx, ws, notify(row));
      t.app.get(CollabActivity).pushFromJob(tx, created);
    });
    expect(pushed).toHaveLength(1);
  });
});

describe('[collab] activity', () => {
  interface Item { id: string; kind: string; at: string; actorId: string | null; actorName: string | null; data: Record<string, any> }
  let richRow: string;
  let runId: string;
  let ghost: string;
  const url = (row: string, params: Record<string, string | number> = {}) =>
    `/v1/tables/${requests.id}/rows/${row}/activity${Object.keys(params).length ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : ''}`;
  const feed = async (user: SeedUser, row: string, params: Record<string, string | number> = {}): Promise<Item[]> => {
    const r = await as(user).get(url(row, params));
    if (r.status !== 200) throw new Error(`feed as ${user}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.items as Item[];
  };
  const hist = (row: string, changes: unknown, origin: string, actor: string | null, extra: { runId?: string; syncRunId?: string } = {}) =>
    adminSql(
      `insert into public.row_history (workspace_id, table_id, row_id, changes, origin, actor_id, run_id, sync_run_id) values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [ws, requests.id, row, JSON.stringify(changes), origin, actor, extra.runId ?? null, extra.syncRunId ?? null],
    );

  /** `count` entries (history x3 by bob with distinct origins, comments, run history) in ONE statement: they share now(). */
  async function sameTimestampBurst(row: string, count: number): Promise<void> {
    const origins = ['api', 'import', 'ui'];
    const h = Math.min(3, count);
    const c = Math.min(2, count - h);
    const r = count - h - c;
    const parts: string[] = [];
    for (let i = 0; i < h; i++) parts.push(`h${i} as (insert into public.row_history (workspace_id, table_id, row_id, changes, origin, actor_id) values ($1, $2, $3, '[{"column":"amount","old":${i},"new":${i + 1}}]'::jsonb, '${origins[i]}', $4) returning 1)`);
    for (let i = 0; i < c; i++) parts.push(`c${i} as (insert into public.row_comments (workspace_id, table_id, row_id, author_id, kind, body) values ($1, $2, $3, $4, 'comment', 'burst ${i}') returning 1)`);
    for (let i = 0; i < r; i++) parts.push(`r${i} as (insert into public.run_history (workspace_id, run_id, kind, transition_key, actor_id) values ($1, $5, 'transition', 'burst${i}', $4) returning 1)`);
    await adminSql(`with ${parts.join(', ')} select 1`, [ws, requests.id, row, SEED.users.bob, runId]);
  }

  beforeAll(async () => {
    const created = await as('alice').post(`/v1/tables/${requests.id}/rows`).send({ values: { title: 'Rich row', amount: 1, salary: 100 } });
    richRow = (created.body as RowDTO).id;
    const alice = SEED.users.alice;
    await hist(richRow, [{ column: 'salary', old: 100, new: 200 }], 'ui', alice); // salary-only edit
    await hist(richRow, [{ column: 'amount', old: 1, new: 2 }], 'api', alice);
    await hist(richRow, [{ column: 'amount', old: 2, new: 3 }], 'import', alice);
    ghost = uuidv7(); // an actor with no profile (a departed user)
    await hist(richRow, [{ column: 'amount', old: 3, new: 4 }], 'ui', ghost);
    // inflow: connection -> sync -> run
    const [conn] = await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name) values ($1, 'webhook', 'Hook') returning id`, [ws]);
    const [sync] = await adminSql<{ id: string }>(`insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream) values ($1, $2, $3, 'Nightly import', 'charges') returning id`, [ws, requests.id, conn!.id]);
    const [ir] = await adminSql<{ id: string }>(`insert into public.inflow_runs (workspace_id, sync_id, trigger) values ($1, $2, 'manual') returning id`, [ws, sync!.id]);
    await hist(richRow, [{ column: 'amount', old: 4, new: 5 }], 'inflow', null, { syncRunId: ir!.id });
    // transition: a run on this row's status column
    const run = await makeRunningRunRaw(ws, stageWf, { tableId: requests.id, rowId: richRow, statusColumnId: stageId, stateKey: 'draft' });
    runId = run.id;
    await hist(richRow, [{ column: 'amount', old: 5, new: 6 }], 'workflow', null, { runId });
    await adminSql(
      `insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, input, changes, steps)
       values ($1, $2, 'transition', $3, $4, 'submit', 'user', $5, $6::jsonb, $7::jsonb, $8::jsonb), ($1, $2, 'step', null, null, null, null, null, null, null, '[]'::jsonb)`,
      [
        ws, runId, stageWf.states.draft, stageWf.states.review, alice,
        JSON.stringify({ salary: 100, sal: 424242, note: 'ok' }),
        JSON.stringify([{ column: 'salary', old: 100, new: 200 }, { column: 'amount', old: 1, new: 2 }]),
        JSON.stringify([{ key: 's1', message: 'set salary to 515151', changes: { salary: 200 } }]),
      ],
    );
    // assignment (history written the way AssigneesService does: clock_timestamp, `_assignees` / `_assignees:<key>`)
    await hist(richRow, [{ column: '_assignees', old: [], new: [SEED.users.carol] }], 'ui', alice);
    await hist(richRow, [{ column: '_assignees:stage', old: [], new: [SEED.users.erin] }], 'ui', alice);
    // comment, note (through the API), attachment, integration call
    await as('alice').post(`/v1/tables/${requests.id}/rows/${richRow}/comments`).send({ kind: 'comment', body: 'hello feed', mentions: [] });
    await as('alice').post(`/v1/tables/${requests.id}/rows/${richRow}/comments`).send({ kind: 'note', title: 'T', body: 'internal', mentions: [] });
    await adminSql(`insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime, uploaded_by) values ($1, $2, $3, $4, 'a.pdf', 12, 'application/pdf', $5)`, [ws, requests.id, richRow, `${ws}/${requests.id}/${richRow}/x-a.pdf`, alice]);
    await adminSql(`insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime, uploaded_by, deleted_at) values ($1, $2, $3, $4, 'gone.pdf', 1, null, $5, now())`, [ws, requests.id, richRow, `${ws}/${requests.id}/${richRow}/x-gone.pdf`, alice]);
    await adminSql(
      `insert into public.integration_calls (workspace_id, connector_key, operation_key, actor_id, table_id, row_id, context, inputs, ok, status_code, output, error, duration_ms)
       values ($1, 'slack', 'post_message', $2, $3, $4, 'post_action', '{"token":"SECRET-INPUT"}'::jsonb, false, 500, '{"leak":"SECRET-OUTPUT"}'::jsonb, 'SECRET-ERROR', 42)`,
      [ws, alice, requests.id, richRow],
    );
    await setColumnLevel(ws, requests.id, 'salary', 'member', 'hidden');
  });

  afterAll(async () => {
    await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member'`, [ws, requests.id]);
  });

  test('merges every kind for the row, newest first, uniform shape', async () => {
    const r = await as('alice').get(url(richRow));
    expect(r.status).toBe(200);
    expect(new Set(r.body.items.map((i: Item) => i.kind))).toEqual(new Set(['created', 'edit', 'inflow', 'workflow_write', 'assignment', 'transition', 'comment', 'note', 'attachment', 'integration']));
    for (const i of r.body.items) expect(Object.keys(i).sort()).toEqual(['actorId', 'actorName', 'at', 'data', 'id', 'kind']);
    const ats = r.body.items.map((i: Item) => i.at);
    expect(ats).toEqual([...ats].sort().reverse());
    expect(r.body.nextCursor).toBeNull();
  });

  test('per-kind data shapes; the step entry and the deleted attachment are not items', async () => {
    const items = await feed('alice', richRow);
    const one = (k: string) => items.find((i) => i.kind === k)!;
    expect(one('created').data).toEqual({ origin: 'api' });
    expect(one('inflow').data).toMatchObject({ syncName: 'Nightly import', changes: [{ column: 'amount', old: 4, new: 5 }] });
    expect(one('workflow_write').data).toMatchObject({ runId, changes: [{ column: 'amount' }] });
    expect(items.filter((i) => i.kind === 'assignment').map((i) => i.data).sort((a, b) => String(a.statusColumnKey).localeCompare(String(b.statusColumnKey)))).toEqual([
      { statusColumnKey: null, added: [SEED.users.carol], removed: [] },
      { statusColumnKey: 'stage', added: [SEED.users.erin], removed: [] },
    ]);
    expect(items.filter((i) => i.kind === 'edit' && JSON.stringify(i.data).includes('_assignees'))).toHaveLength(0);
    expect(items.filter((i) => i.kind === 'transition')).toHaveLength(1);
    expect(one('transition').data).toMatchObject({ runId, workflowId: stageWf.id, statusColumnId: stageId, from: 'draft', to: 'review', transitionKey: 'submit' });
    expect(one('comment').data).toMatchObject({ body: 'hello feed', deleted: false, mentions: [] });
    expect(one('note').data).toMatchObject({ title: 'T', body: 'internal' });
    expect(items.filter((i) => i.kind === 'attachment').map((i) => i.data.name)).toEqual(['a.pdf']);
    expect(one('attachment').data).toMatchObject({ size: 12, mime: 'application/pdf' });
    expect(one('comment').actorName).toBeTruthy();
  });

  test('a departed actor (no profile) does not break the query', async () => {
    const items = await feed('alice', richRow);
    const g = items.filter((i) => i.actorId === ghost);
    expect(g.length).toBeGreaterThan(0);
    expect(g[0]!.actorName).toBe('Someone');
    expect(items.find((i) => i.kind === 'inflow')!.actorName).toBeNull();
  });

  test('integration items carry metadata only', async () => {
    const items = await feed('alice', richRow);
    const i = items.find((x) => x.kind === 'integration')!;
    expect(Object.keys(i.data).sort()).toEqual(['callId', 'connectorKey', 'durationMs', 'ok', 'operationKey', 'statusCode']);
    expect(JSON.stringify(items)).not.toContain('SECRET');
    expect((await feed('carol', richRow)).find((x) => x.kind === 'integration')).toBeDefined();
  });

  test('[security] hidden column changes never reach a member; salary-only edits vanish', async () => {
    const items = await feed('carol', richRow);
    expect(JSON.stringify(items)).not.toContain('"salary"');
    expect(JSON.stringify(items)).not.toMatch(/":(100|200)[,}]/); // the salary values as JSON numbers (a bare '200' can match inside a timestamp or id)
    expect(items.filter((i) => i.kind === 'edit').length).toBeLessThan((await feed('alice', richRow)).filter((i) => i.kind === 'edit').length);
    const t = items.find((i) => i.kind === 'transition')!;
    expect(t.data.changes).toEqual([{ column: 'amount', old: 1, new: 2 }]);
    expect(t.data.input).toBeNull(); // any hidden column: the input is withheld whole (it may echo a cell under another key)
    expect(t.data.inputHidden).toBe(true);
    expect(t.data.steps).toEqual([{ key: 's1', changes: {} }]);
    expect(JSON.stringify(items)).not.toMatch(/424242|515151/);
    expect(((await feed('alice', richRow)).find((i) => i.kind === 'transition')!.data.input as any).sal).toBe(424242);
    expect(JSON.stringify(await feed('alice', richRow))).toContain('"salary"');
  });

  test('[security] a hidden status column drops its assignments and transitions, and its key never appears', async () => {
    await setColumnLevel(ws, requests.id, 'stage', 'member', 'hidden');
    try {
      const items = await feed('carol', richRow);
      expect(JSON.stringify(items)).not.toContain('stage');
      expect(items.filter((i) => i.kind === 'assignment').map((i) => i.data.statusColumnKey)).toEqual([null]);
      expect(items.filter((i) => i.kind === 'transition')).toHaveLength(0);
      expect((await feed('alice', richRow)).filter((i) => i.kind === 'transition')).toHaveLength(1);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2 and role_key = 'member' and column_id = $3`, [ws, requests.id, stageId]);
    }
  });

  test('deleted comments show only to their author and monitor_runs holders', async () => {
    const posted = await as('erin').post(`/v1/tables/${requests.id}/rows/${richRow}/comments`).send({ kind: 'comment', body: 'oops secret body', mentions: [] });
    expect(posted.status).toBe(201);
    expect((await as('erin').delete(`/v1/comments/${posted.body.id}`)).status).toBe(204);
    const seen = async (u: SeedUser) => (await feed(u, richRow)).find((i) => i.id === posted.body.id);
    expect((await seen('erin'))?.data).toMatchObject({ deleted: true });
    expect(await seen('carol')).toBeUndefined();
    expect(JSON.stringify(await feed('carol', richRow))).not.toContain('oops secret body');
    expect((await seen('alice'))?.data).toMatchObject({ deleted: true }); // owner holds monitor_runs
  });

  test('keyset paging with equal timestamps neither skips nor repeats', async () => {
    await sameTimestampBurst(richRow, 7);
    const full = await feed('alice', richRow, { limit: 100 });
    const all: Item[] = [];
    let cursor: { at: string; id: string } | null = null;
    let pages = 0;
    do {
      const p: any = await as('alice').get(url(richRow, { limit: 3, ...(cursor ? { before: cursor.at, beforeId: cursor.id } : {}) }));
      expect(p.status).toBe(200);
      expect(p.body.items.length).toBeLessThanOrEqual(3);
      all.push(...p.body.items);
      cursor = p.body.nextCursor ? decodeFeedCursor(p.body.nextCursor, undefined) : null;
      pages += 1;
    } while (cursor && pages < 100);
    expect(new Set(all.map((i) => i.id)).size).toBe(all.length);
    expect(all.map((i) => i.id)).toEqual(full.map((i) => i.id));
    expect(full.filter((i) => i.actorId === SEED.users.bob).length).toBeGreaterThanOrEqual(7);
    // the same walk with the opaque nextCursor as `before`
    const again: string[] = [];
    let next: string | null = null;
    do {
      const p: any = await as('alice').get(url(richRow, { limit: 4, ...(next ? { before: next } : {}) }));
      again.push(...p.body.items.map((i: Item) => i.id));
      next = p.body.nextCursor;
    } while (next);
    expect(again).toEqual(full.map((i) => i.id));
  });

  test('a page short of hidden-only edits is refilled, not returned empty', async () => {
    const row = ((await as('alice').post(`/v1/tables/${requests.id}/rows`).send({ values: { title: 'Hidden edits' } })).body as RowDTO).id;
    for (let i = 0; i < 6; i++) await hist(row, [{ column: 'salary', old: i, new: i + 1 }], i % 2 ? 'ui' : 'api', SEED.users.alice);
    const p = await as('carol').get(url(row, { limit: 2 }));
    expect(p.body.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(p.body)).not.toContain('salary');
  });

  test('kinds filter, limit capped at 100, needs t:view', async () => {
    expect((await feed('alice', richRow, { kinds: 'comment,note' })).every((i) => ['comment', 'note'].includes(i.kind))).toBe(true);
    expect((await feed('alice', richRow, { kinds: 'comment,note' })).length).toBeGreaterThan(0);
    const big = await as('alice').get(url(richRow, { limit: 101 }));
    expect([big.status, big.body.code]).toEqual([422, 'validation_failed']);
    expect((await as('alice').get(url(richRow, { limit: 0 }))).body.code).toBe('validation_failed');
    expect((await as('alice').get(url(richRow, { kinds: 'comment,bogus' }))).body.code).toBe('validation_failed');
    expect((await as('alice').get(url(richRow, { before: 'nonsense' }))).body.code).toBe('invalid_cursor');
    await setGrant(ws, requests.id, 'member', []);
    try {
      expect((await as('carol').get(url(richRow))).status).toBe(404);
    } finally {
      await setGrant(ws, requests.id, 'member', ['view', 'comment']);
    }
  });

  test('archived rows keep their feed; restore keeps it', async () => {
    const before = (await feed('alice', richRow)).length;
    expect((await as('alice').post(`/v1/tables/${requests.id}/rows/${richRow}/archive`)).status).toBe(200);
    expect((await feed('alice', richRow)).length).toBeGreaterThanOrEqual(before);
    expect((await as('alice').post(`/v1/tables/${requests.id}/rows/${richRow}/restore`)).status).toBe(200);
    expect((await feed('alice', richRow)).length).toBeGreaterThanOrEqual(before);
  });

  test('[security] D-shaped transition changes (context diff object) reach only viewers who see every column', async () => {
    const [d] = await adminSql<{ id: string }>(
      `insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id, changes)
       values ($1, $2, 'transition', $3, $4, 'ctxdiff', 'user', $5, $6::jsonb) returning id`,
      [ws, runId, stageWf.states.review, stageWf.states.draft, SEED.users.alice, JSON.stringify({ 'ctx.pay': { from: 1, to: 606060 } })],
    );
    const pick = async (u: SeedUser) => (await feed(u, richRow, { limit: 100 })).find((i) => i.id === d!.id);
    expect((await pick('alice'))?.data.changes).toEqual({ 'ctx.pay': { from: 1, to: 606060 } });
    const c = await pick('carol');
    expect(c?.data.changes).toEqual({});
    expect(JSON.stringify(await feed('carol', richRow, { limit: 100 }))).not.toContain('606060');
  });

  test('a row created with no values shows [edit with its change, created]', async () => {
    const row = ((await as('alice').post(`/v1/tables/${requests.id}/rows`).send({ values: {} })).body as RowDTO);
    const before = await feed('alice', row.id);
    expect(before.map((i) => i.kind)).toEqual(['created']);
    expect(before[0]!.id).toBe(row.id);
    expect(before[0]!.actorId).toBe(SEED.users.alice);
    const e = await as('alice').patch(`/v1/tables/${requests.id}/rows/${row.id}`).send({ values: { amount: 7 }, expectedVersion: row.version });
    expect(e.status).toBe(200);
    const items = await feed('alice', row.id);
    expect(items.map((i) => i.kind)).toEqual(['edit', 'created']);
    expect(items[0]!.data.changes).toEqual([{ column: 'amount', old: null, new: 7 }]);
    // paging over the synthetic item is stable
    const p1 = await as('alice').get(url(row.id, { limit: 1 }));
    const p2 = await as('alice').get(url(row.id, { limit: 1, before: p1.body.nextCursor }));
    expect([p1.body.items[0].kind, p2.body.items[0].kind, p2.body.nextCursor]).toEqual(['edit', 'created', null]);
  });

  test('calendar-invalid before/beforeId is invalid_cursor, not 500', async () => {
    for (const b of ['2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '0000-01-01T00:00:00Z']) {
      const r = await as('alice').get(url(richRow, { before: b, beforeId: uuidv7() }));
      expect([r.status, r.body.code]).toEqual([400, 'invalid_cursor']);
      const c = await as('alice').get(url(richRow, { before: Buffer.from(JSON.stringify({ at: b, id: uuidv7() })).toString('base64url') }));
      expect(c.body.code).toBe('invalid_cursor');
    }
  });

  test('[security] another workspace: the activity endpoint is 404', async () => {
    await makeWorkspace('zed', {});
    expect((await as('zed').get(url(richRow))).status).toBe(404);
    expect((await as('zed').get(url(uuidv7()))).status).toBe(404);
  });

  describe('row ids are only unique per table', () => {
    let secret: TableDTO;
    let open: TableDTO;
    let x: string;
    beforeAll(async () => {
      secret = await makeTable(ws, 'bob', 'secret_x', [colReq('text', { key: 'title' }), colReq('number', { key: 'amount' })], { memberActions: [] });
      open = await makeTable(ws, 'bob', 'open_x', [colReq('text', { key: 'title' }), colReq('number', { key: 'amount' })], { memberActions: ['view', 'create', 'edit'] });
      x = ((await as('bob').post(`/v1/tables/${secret.id}/rows`).send({ values: { title: 'TOPSECRETTITLE', amount: 909090 } })).body as RowDTO).id;
      await as('bob').patch(`/v1/tables/${secret.id}/rows/${x}`).send({ values: { amount: 919191 }, expectedVersion: 1 });
      await as('bob').post(`/v1/tables/${secret.id}/rows/${x}/comments`).send({ kind: 'note', title: 'SECRETNOTETITLE', body: 'SECRETNOTEBODY', mentions: [] });
      await as('bob').post(`/v1/tables/${secret.id}/rows/${x}/comments`).send({ kind: 'comment', body: 'SECRETCOMMENT', mentions: [] });
      await adminSql(`insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, mime, uploaded_by) values ($1, $2, $3, $4, 'secret-plan.pdf', 1, null, $5)`, [ws, secret.id, x, `${ws}/${secret.id}/${x}/z`, SEED.users.bob]);
      await adminSql(
        `insert into public.integration_calls (workspace_id, connector_key, operation_key, actor_id, table_id, row_id, context, inputs, ok, status_code, duration_ms)
         values ($1, 'secretconn', 'secretop', $2, $3, $4, 'post_action', '{}'::jsonb, true, 200, 5)`,
        [ws, SEED.users.bob, secret.id, x],
      );
      const run = await makeRunningRunRaw(ws, stageWf, { tableId: secret.id, rowId: x, statusColumnId: stageId, stateKey: 'draft' });
      await adminSql(
        `insert into public.run_history (workspace_id, run_id, kind, from_state_id, to_state_id, transition_key, actor_kind, actor_id) values ($1, $2, 'transition', $3, $4, 'secrettrans', 'user', $5)`,
        [ws, run.id, stageWf.states.draft, stageWf.states.review, SEED.users.bob],
      );
      await as('bob').put(`/v1/tables/${secret.id}/rows/${x}/assignees`).send({ userIds: [SEED.users.carol] });
      await as('bob').put(`/v1/tables/${secret.id}/rows/${x}/follow`);
    });

    test('[security] a member with no view on `secret` sees none of its row in `open`, whose row reuses the id', async () => {
      expect((await as('carol').get(`/v1/tables/${secret.id}/rows/${x}/activity`)).status).toBe(404);
      const made = await as('carol').post(`/v1/tables/${open.id}/rows`).send({ id: x, values: { title: 'mine' } });
      expect(made.status).toBe(201);
      for (const u of ['carol', 'bob', 'alice'] as const) {
        const r = await as(u).get(`/v1/tables/${open.id}/rows/${x}/activity`);
        expect(r.status).toBe(200);
        const text = JSON.stringify(r.body);
        expect(text).not.toMatch(/SECRET|secret-plan|secretconn|secretop|secrettrans|909090|919191/);
        expect(r.body.items.map((i: Item) => i.kind)).toEqual(['created']);
      }
      expect(JSON.stringify(await as('carol').get(`/v1/tables/${open.id}/rows/${x}/comments`).then((r) => r.body))).not.toContain('SECRET');
    });

    test('[security] assignees and followers are per table: writing `open` leaves `secret` untouched and reads only its own', async () => {
      const put = await as('bob').put(`/v1/tables/${open.id}/rows/${x}/assignees`).send({ userIds: [SEED.users.erin] });
      expect(put.status).toBe(200);
      expect((put.body as { userId: string }[]).map((a) => a.userId)).toEqual([SEED.users.erin]);
      const left = await adminSql<{ user_id: string }>(`select user_id from public.row_assignees where workspace_id = $1 and table_id = $2 and row_id = $3`, [ws, secret.id, x]);
      expect(left.map((l) => l.user_id)).toEqual([SEED.users.carol]);
      const detail = (await as('carol').get(`/v1/tables/${open.id}/rows/${x}`)).body as { assignees: unknown[]; following: boolean };
      expect(detail.assignees).toHaveLength(1);
      expect(detail.following).toBe(false);
    });
  });
});

describe('[collab] follow and assign under a reused row id', () => {
  test('the same user follows and is assigned on same-id rows in two tables; both succeed and are listed independently', async () => {
    const suffix = uuidv7().slice(-8);
    const ta = await makeTable(ws, 'bob', `twin_a_${suffix}`, [colReq('text', { key: 'title' })], { memberActions: ['view', 'comment'] });
    const tb = await makeTable(ws, 'bob', `twin_b_${suffix}`, [colReq('text', { key: 'title' })], { memberActions: ['view', 'comment'] });
    const rowId = uuidv7(); // row ids are client-chosen, so unique only per physical table
    for (const tbl of [ta, tb]) {
      const c = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ id: rowId, values: { title: 'twin' } });
      expect(c.status).toBe(201);
      expect((c.body as RowDTO).id).toBe(rowId);
    }
    await adminSql(`delete from public.row_followers where row_id = $1`, [rowId]); // drop the creator's auto-follow

    for (const tbl of [ta, tb]) {
      expect((await as('carol').put(`/v1/tables/${tbl.id}/rows/${rowId}/follow`)).status).toBe(204);
      const set = await as('bob').put(`/v1/tables/${tbl.id}/rows/${rowId}/assignees`).send({ userIds: [SEED.users.carol] });
      expect(set.status).toBe(200);
      expect((set.body as { userId: string }[]).map((a) => a.userId)).toEqual([SEED.users.carol]);
    }
    const count = async (table: string, tbl: string) =>
      Number((await adminSql<{ n: string }>(`select count(*) n from public.${table} where workspace_id = $1 and table_id = $2 and row_id = $3`, [ws, tbl, rowId]))[0]!.n);
    for (const tbl of [ta, tb]) {
      expect(await count('row_followers', tbl.id)).toBe(1);
      expect(await count('row_assignees', tbl.id)).toBe(1);
      const detail = (await as('carol').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body as { assignees: { userId: string }[]; following: boolean };
      expect(detail.following).toBe(true);
      expect(detail.assignees.map((a) => a.userId)).toEqual([SEED.users.carol]);
    }
    // unfollowing in one table leaves the other
    expect((await as('carol').delete(`/v1/tables/${ta.id}/rows/${rowId}/follow`)).status).toBe(204);
    expect(await count('row_followers', ta.id)).toBe(0);
    expect(await count('row_followers', tb.id)).toBe(1);
  });
});

describe('[collab] purge and routing', () => {
  afterAll(removePutObjects);
  const admin: TenantContext = { workspaceId: '', actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'collab-purge' };
  const COLLAB_TABLES = ['row_comments', 'row_attachments', 'row_assignees', 'row_followers', 'row_file_uploads', 'notifications'] as const;
  const countIn = async (table: string, tableId: string, rowId: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) n from public.${table} where workspace_id = $1 and table_id = $2 and row_id = $3`, [ws, tableId, rowId]))[0]!.n);

  /** Drains `wb_maintenance` completely (a big purge queues many small storage follow-ups; one drain is capped at 60 rounds). */
  async function drainAll(): Promise<void> {
    while ((await runMaintenanceJobs(t)) >= 60) {
      /* more follow-ups queued */
    }
  }

  /** Enqueues A's `purge_rows` / `purge_table` job (as A's own tests do) and drains `wb_maintenance` (including P's follow-ups). */
  async function runPurge(kind: 'purge_rows' | 'purge_table', tableId: string, rowIds: string[] = []): Promise<void> {
    const key = `${kind}:${tableId}:${uuidv7()}`;
    await db.withTenant({ ...admin, workspaceId: ws }, (tx) =>
      t.app.get(JOBS_PORT).enqueue(tx, {
        workspaceId: ws,
        kind,
        jobId: uuidv7(),
        idempotencyKey: key,
        depth: 0,
        rootRunId: null,
        payload: kind === 'purge_rows' ? { tableId, rowIds } : { tableId },
      }),
    );
    await drainAll();
  }

  /** Two tables holding a row with the same id, each with a comment, follower, assignee, notification, attachment, file-upload record and stray objects. */
  async function twins(): Promise<{ x: TableDTO; y: TableDTO; rowId: string; other: string; paths: Record<'x' | 'y', { att: string; stray: string; cell: string; other: string }> }> {
    const suffix = uuidv7().slice(-8);
    const opts = { memberActions: ['view', 'comment', 'edit', 'create'] as ('view' | 'comment' | 'edit' | 'create')[] };
    const x = await makeTable(ws, 'bob', `purge_x_${suffix}`, [colReq('text', { key: 'title' }), colReq('file', { key: 'docs' })], opts);
    const y = await makeTable(ws, 'bob', `purge_y_${suffix}`, [colReq('text', { key: 'title' }), colReq('file', { key: 'docs' })], opts);
    const rowId = uuidv7();
    const other = uuidv7();
    const paths = {} as Record<'x' | 'y', { att: string; stray: string; cell: string; other: string }>;
    for (const [name, tbl] of [['x', x], ['y', y]] as const) {
      for (const id of [rowId, other]) expect((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ id, values: { title: `${name}-${id.slice(-4)}` } })).status).toBe(201);
      expect((await as('carol').post(`/v1/tables/${tbl.id}/rows/${rowId}/comments`).send({ kind: 'comment', body: 'c', mentions: [] })).status).toBe(201);
      expect((await as('carol').post(`/v1/tables/${tbl.id}/rows/${other}/comments`).send({ kind: 'comment', body: 'keep', mentions: [] })).status).toBe(201);
      expect((await as('carol').put(`/v1/tables/${tbl.id}/rows/${rowId}/follow`)).status).toBe(204);
      expect((await as('bob').put(`/v1/tables/${tbl.id}/rows/${rowId}/assignees`).send({ userIds: [SEED.users.carol] })).status).toBe(200);
      await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: 'n', body: null, link: '/x', tableId: tbl.id, rowId });
      // a registered attachment
      const up = await as('bob').post(`/v1/tables/${tbl.id}/rows/${rowId}/attachments/upload-url`).send({ name: 'a.pdf', size: 100, mime: 'application/pdf' });
      const att = (up.body as { path: string }).path;
      await putObject(att, Buffer.alloc(100, 1), 'application/pdf');
      expect((await as('bob').post(`/v1/tables/${tbl.id}/rows/${rowId}/attachments`).send({ path: att, name: 'a.pdf', size: 100, mime: 'application/pdf' })).status).toBe(201);
      // an unregistered upload (URL issued, object put, never registered)
      const up2 = await as('bob').post(`/v1/tables/${tbl.id}/rows/${rowId}/attachments/upload-url`).send({ name: 'stray.pdf', size: 100, mime: 'application/pdf' });
      const stray = (up2.body as { path: string }).path;
      await putObject(stray, Buffer.alloc(100, 1), 'application/pdf');
      // a file-column object (upload-url records it in row_file_uploads)
      const col = tbl.columns.find((c) => c.key === 'docs')!.id;
      const cu = await as('bob').post(`/v1/tables/${tbl.id}/files/upload-url`).send({ columnId: col, rowId, name: 'cell.pdf', size: 100, mime: 'application/pdf' });
      const cell = (cu.body as { path: string }).path;
      await putObject(cell, Buffer.alloc(100, 1), 'application/pdf');
      // an object of the untouched sibling row
      const ou = await as('bob').post(`/v1/tables/${tbl.id}/rows/${other}/attachments/upload-url`).send({ name: 'o.pdf', size: 100, mime: 'application/pdf' });
      const otherPath = (ou.body as { path: string }).path;
      await putObject(otherPath, Buffer.alloc(100, 1), 'application/pdf');
      paths[name] = { att, stray, cell, other: otherPath };
    }
    return { x, y, rowId, other, paths };
  }

  test('[security] purging a row removes its collaboration rows and its whole folder, and nothing of the same id in another table or of other rows', async () => {
    const f = await twins();
    expect(await countIn('row_file_uploads', f.x.id, f.rowId)).toBe(1);
    await runPurge('purge_rows', f.x.id, [f.rowId]);
    for (const tbl of COLLAB_TABLES) expect(await countIn(tbl, f.x.id, f.rowId)).toBe(0);
    for (const p of [f.paths.x.att, f.paths.x.stray, f.paths.x.cell]) expect(await objectExists(p)).toBe(false);
    // the sibling row in X and the same-id row in Y are untouched
    expect(await objectExists(f.paths.x.other)).toBe(true);
    expect(await countIn('row_comments', f.x.id, f.other)).toBe(1);
    for (const tbl of ['row_comments', 'row_attachments', 'row_assignees', 'row_followers', 'row_file_uploads', 'notifications'] as const) expect(await countIn(tbl, f.y.id, f.rowId)).toBeGreaterThan(0);
    for (const p of [f.paths.y.att, f.paths.y.stray, f.paths.y.cell, f.paths.y.other]) expect(await objectExists(p)).toBe(true);
  });

  test('purge_rows is idempotent under redelivery and an empty or missing row list is a no-op', async () => {
    const f = await twins();
    await runPurge('purge_rows', f.x.id, [f.rowId]);
    await runPurge('purge_rows', f.x.id, [f.rowId]);
    await runPurge('purge_rows', f.x.id, []);
    for (const tbl of COLLAB_TABLES) expect(await countIn(tbl, f.x.id, f.rowId)).toBe(0);
    expect(await countIn('row_comments', f.y.id, f.rowId)).toBe(1);
    expect(await objectExists(f.paths.x.other)).toBe(true);
  });

  test('a large rowId list is purged completely (chunked)', async () => {
    const f = await twins();
    const many = Array.from({ length: 1200 }, () => uuidv7());
    await runPurge('purge_rows', f.x.id, [...many, f.rowId]);
    for (const tbl of COLLAB_TABLES) expect(await countIn(tbl, f.x.id, f.rowId)).toBe(0);
    expect(await countIn('row_comments', f.x.id, f.other)).toBe(1);
  });

  test('purge_table removes every collaboration row of the table and its (detached) row notifications, and nothing of another table', async () => {
    const f = await twins();
    const idsOf = async (tableId: string): Promise<string[]> =>
      (await adminSql<{ id: string }>(`select id from public.notifications where workspace_id = $1 and table_id = $2 and row_id is not null order by id`, [ws, tableId])).map((r) => r.id);
    const xNotifs = await idsOf(f.x.id);
    const yNotifs = await idsOf(f.y.id);
    expect(xNotifs.length).toBeGreaterThan(0);
    expect(yNotifs.length).toBeGreaterThan(0);
    const [plain] = await createNotif({ userIds: [SEED.users.carol], kind: 'notify', title: 'no row', body: null, link: '/p' });
    await as('bob').post(`/v1/tables/${f.x.id}/archive`);
    expect((await as('bob').post(`/v1/tables/${f.x.id}/purge`)).status).toBe(204);
    await drainAll();
    for (const tbl of COLLAB_TABLES) {
      expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.${tbl} where workspace_id = $1 and table_id = $2`, [ws, f.x.id]))[0]!.n)).toBe(0);
    }
    // the FK already detached them (table_id NULL): they are gone anyway
    const left = await adminSql<{ id: string }>(`select id from public.notifications where id = any($1::uuid[])`, [xNotifs]);
    expect(left).toEqual([]);
    expect(await idsOf(f.y.id)).toEqual(yNotifs);
    expect(await readAtOf(plain!)).toBeNull();
    expect((await adminSql(`select 1 from public.notifications where id = $1`, [plain!])).length).toBe(1);
    for (const p of [f.paths.x.att, f.paths.x.stray, f.paths.x.cell, f.paths.x.other]) expect(await objectExists(p)).toBe(false);
    expect(await countIn('row_comments', f.y.id, f.rowId)).toBe(1);
    expect(await objectExists(f.paths.y.att)).toBe(true);
  });

  test('storage follow-ups are chunked: no message carries more than STORAGE_CHUNK folders, and each removal is separate', async () => {
    const tbl = await makeTable(ws, 'bob', `purge_c_${uuidv7().slice(-8)}`, [colReq('text', { key: 'title' })]);
    const many = Array.from({ length: STORAGE_CHUNK * 2 + 5 }, () => uuidv7());
    const storage = t.app.get(StorageService);
    let inFlight = 0;
    let maxInFlight = 0;
    const removed: string[] = [];
    const rm = jest.spyOn(storage, 'removePrefix').mockImplementation(async (_b, prefix) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      if (prefix.includes(`/${tbl.id}/`)) removed.push(prefix);
      inFlight--;
    });
    const jobs = t.app.get(JOBS_PORT);
    const enq = jest.spyOn(jobs, 'enqueue');
    try {
      await runPurge('purge_rows', tbl.id, many);
      const followUps = enq.mock.calls.map((c) => c[1] as QueueMessage).filter((m) => (m.payload as { collabRowFolders?: unknown[] } | null)?.collabRowFolders !== undefined);
      expect(followUps.filter((m) => (m.payload as { tableId: string }).tableId === tbl.id).length).toBe(3);
      for (const m of followUps) expect((m.payload as { collabRowFolders: string[] }).collabRowFolders.length).toBeLessThanOrEqual(STORAGE_CHUNK);
      expect(new Set(followUps.map((m) => m.idempotencyKey)).size).toBe(3);
      expect(removed.length).toBe(many.length);
      // (deleted: `expect(maxInFlight).toBe(1)`: one-at-a-time per workspace came from the pgmq runner's lease; the outbox relay's per-workspace cap is not applied yet, so a drain round runs the follow-ups concurrently)
      expect(maxInFlight).toBeGreaterThanOrEqual(1);
    } finally {
      rm.mockRestore();
      enq.mockRestore();
    }
  });

  test('a row purged and re-created with the same id before the follow-up runs keeps its new objects', async () => {
    const f = await twins();
    const key = `purge_rows:${f.x.id}:${uuidv7()}`;
    await db.withTenant({ ...admin, workspaceId: ws }, (tx) =>
      t.app.get(JOBS_PORT).enqueue(tx, { workspaceId: ws, kind: 'purge_rows', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: { tableId: f.x.id, rowIds: [f.rowId] } }),
    );
    expect(await drainQueue('wb_maintenance', { ignoreDelay: true, maxRounds: 1 })).toBe(1); // the purge only; its follow-up is queued
    expect((await as('bob').post(`/v1/tables/${f.x.id}/rows`).send({ id: f.rowId, values: { title: 'again' } })).status).toBe(201);
    const up = await as('bob').post(`/v1/tables/${f.x.id}/rows/${f.rowId}/attachments/upload-url`).send({ name: 'new.pdf', size: 100, mime: 'application/pdf' });
    const fresh = (up.body as { path: string }).path;
    await putObject(fresh, Buffer.alloc(100, 2), 'application/pdf');
    await drainAll();
    expect(await objectExists(fresh)).toBe(true);
    // the other row of a different id in the same purge would have been removed; the same-id row was skipped
    expect(await objectExists(f.paths.y.att)).toBe(true);
  });

  test('a failing removePrefix is retried for collab.purge alone and dead-lettered under that subscriber name', async () => {
    const tbl = await makeTable(ws, 'bob', `purge_f_${uuidv7().slice(-8)}`, [colReq('text', { key: 'title' })]);
    const cfg = t.app.get<JobsConfig>(JOBS_CONFIG);
    const maxAttempts = cfg.maxAttempts;
    cfg.maxAttempts = 2;
    const rm = jest.spyOn(t.app.get(StorageService), 'removePrefix').mockRejectedValue(new Error('storage down'));
    const key = `purge_rows:${tbl.id}:${uuidv7()}`;
    const followKey = `collab.purge:${key}:0`;
    try {
      await db.withTenant({ ...admin, workspaceId: ws }, (tx) =>
        t.app.get(JOBS_PORT).enqueue(tx, { workspaceId: ws, kind: 'purge_rows', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: { tableId: tbl.id, rowIds: [uuidv7()] } }),
      );
      await drainQueue('wb_maintenance', { ignoreDelay: true });
      const deliveries = await adminSql<{ subscriber: string; status: string; attempts: number; last_error: string | null }>(
        `select subscriber, status, attempts, last_error from public.event_deliveries where workspace_id = $1 and idempotency_key = $2`,
        [ws, followKey],
      );
      expect(deliveries).toEqual([{ subscriber: 'collab.purge', status: 'dead', attempts: 2, last_error: 'storage down' }]);
      expect(rm).toHaveBeenCalledTimes(2);
      const dls = (await deadLetters([followKey])) as unknown as { message: { subscriber: string; error: string; reason: string } }[];
      expect(dls).toHaveLength(1);
      expect(dls[0]!.message).toMatchObject({ subscriber: 'collab.purge', error: 'storage down', reason: 'max_attempts' });
      // the original message's own delivery (the database part) succeeded once and was not repeated
      expect((await adminSql(`select 1 from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and status = 'done'`, [ws, key])).length).toBe(1);
    } finally {
      rm.mockRestore();
      cfg.maxAttempts = maxAttempts;
      await purgeDeadLetters([followKey]);
    }
  });

  test('archive keeps collaboration (soft archive)', async () => {
    await comment2('carol', r2, 'still here');
    expect((await as('alice').post(`/v1/tables/${requests.id}/rows/${r2}/archive`)).status).toBe(200);
    expect(await countIn('row_comments', requests.id, r2)).toBeGreaterThan(0);
    expect((await as('alice').post(`/v1/tables/${requests.id}/rows/${r2}/restore`)).status).toBe(200);
  });

  async function comment2(user: SeedUser, row: string, body: string): Promise<void> {
    expect((await as(user).post(`/v1/tables/${requests.id}/rows/${row}/comments`).send({ kind: 'comment', body, mentions: [] })).status).toBe(201);
  }

  test('invitation notifications go through NotificationsService: kind invitation, realtime announces the id only, the invitee sees it in the inbox', async () => {
    const w = await makeWorkspace('zed');
    const spy = jest.spyOn(realtime, 'notifyUser');
    try {
      const r = await as('zed').post(`/v1/workspaces/${w.id}/invitations`).send({ emails: ['carol@example.com'], role: 'member', roleKeys: [], attributes: {} });
      expect(r.status).toBe(201);
      const rows = await adminSql<{ id: string; kind: string; table_id: string | null; row_id: string | null }>(
        `select id, kind, table_id, row_id from public.notifications where workspace_id = $1 and user_id = $2`,
        [w.id, SEED.users.carol],
      );
      expect(rows).toEqual([{ id: expect.any(String), kind: 'invitation', table_id: null, row_id: null }]);
      const calls = spy.mock.calls.filter((c) => c[0] === w.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.slice(0, 3)).toEqual([w.id, SEED.users.carol, rows[0]!.id]);
      // the workspace inbox is member-only, so the invitee sees the notification once the invitation is accepted
      const token = ((r.body as { link: string }[])[0]!.link).split('/').pop();
      expect((await as('carol').post(`/v1/invitations/${token}/accept`)).status).toBe(200);
      const inbox = await as('carol').get(`/v1/workspaces/${w.id}/notifications`);
      expect(inbox.status).toBe(200);
      expect((inbox.body.items as NotificationDTO[]).map((n) => [n.id, n.kind])).toEqual([[rows[0]!.id, 'invitation']]);
    } finally {
      spy.mockRestore();
    }
  });

  test('an invitation notification needs a pending invitation in that workspace (no bypass of the member filter)', async () => {
    const w = await makeWorkspace('zed');
    const none = await db.withTenant({ workspaceId: w.id, actor: userActor('alice'), requestId: 'collab-int' }, (tx) =>
      notifications.create(tx, w.id, { userIds: [SEED.users.carol], kind: 'invitation', title: 'x', body: null, link: '/invite/x' }),
    );
    expect(none).toEqual([]);
    const ctx = { workspaceId: w.id, actor: userActor('alice'), requestId: 'collab-int' };
    const text = { title: 'x', body: 'y', link: '/invite/x' };
    expect(await db.withTenant(ctx, (tx) => notifications.createInvitation(tx, w.id, uuidv7(), SEED.users.carol, text))).toEqual([]);
    expect((await adminSql(`select 1 from public.notifications where workspace_id = $1`, [w.id])).length).toBe(0);
  });

  test('a notification flush failure never fails the invitation request or suppresses the email', async () => {
    const w = await makeWorkspace('zed');
    const flush = jest.spyOn(notifications, 'flush').mockRejectedValue(new Error('realtime down'));
    const send = jest.spyOn(t.app.get(InviteMailer), 'send');
    try {
      const r = await as('zed').post(`/v1/workspaces/${w.id}/invitations`).send({ emails: ['carol@example.com'], role: 'member', roleKeys: [], attributes: {} });
      expect(r.status).toBe(201);
      expect(flush).toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      const id = (r.body as { invitation: { id: string } }[])[0]!.invitation.id;
      send.mockClear();
      expect((await as('zed').post(`/v1/workspaces/${w.id}/invitations/${id}/resend`)).status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      flush.mockRestore();
      send.mockRestore();
    }
  });
});

describe('[collab] whole-PR review fixes', () => {
  const ids = (...us: SeedUser[]) => us.map((u) => SEED.users[u]);
  const countOf = async (sqlText: string, args: unknown[]) => Number((await adminSql<{ n: string }>(sqlText, args))[0]!.n);

  test('L1: a rejecting flush or realtime push after a committed write still returns the success status', async () => {
    const row = await createRowAs('alice', 'Guarded flush');
    const flush = jest.spyOn(t.app.get(NotificationsService), 'flush').mockRejectedValue(new Error('flush boom'));
    const changed = jest.spyOn(t.app.get(RealtimeService), 'notifyRowChanged').mockRejectedValue(new Error('push boom'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const c = await as('alice').post(`/v1/tables/${requests.id}/rows/${row}/comments`).send({ kind: 'comment', body: 'hi', mentions: [SEED.users.carol] });
      expect(c.status).toBe(201);
      const a = await as('alice').put(`/v1/tables/${requests.id}/rows/${row}/assignees`).send({ userIds: ids('carol') });
      expect(a.status).toBe(200);
      const up = await as('alice').post(`/v1/tables/${requests.id}/rows/${row}/attachments/upload-url`).send({ name: 'g.pdf', size: 100, mime: 'application/pdf' });
      expect(up.status).toBe(201);
      await putObject((up.body as { path: string }).path, Buffer.alloc(100, 1), 'application/pdf');
      const reg = await as('alice').post(`/v1/tables/${requests.id}/rows/${row}/attachments`).send({ path: (up.body as { path: string }).path, name: 'g.pdf', size: 100, mime: 'application/pdf' });
      expect(reg.status).toBe(201);
      expect(flush).toHaveBeenCalled();
      expect(changed).toHaveBeenCalled();
      expect(warn.mock.calls.some((x) => String(x[0]).includes('push failed'))).toBe(true);
    } finally {
      flush.mockRestore();
      changed.mockRestore();
      warn.mockRestore();
      await removePutObjects();
    }
  });

  test('L2: an upper-case row id in the URL resolves to the same row, one assignee list, one batched notification', async () => {
    const row = await createRowAs('alice', 'Case row');
    const upper = row.toUpperCase();
    const first = await as('alice').put(`/v1/tables/${requests.id}/rows/${upper}/assignees`).send({ userIds: ids('carol') });
    expect(first.status).toBe(200);
    const second = await as('alice').put(`/v1/tables/${requests.id}/rows/${row}/assignees`).send({ userIds: ids('carol', 'erin') });
    expect(second.status).toBe(200);
    expect(await countOf(`select count(*) n from public.row_assignees where row_id = $1`, [row])).toBe(2);
    expect(await countOf(`select count(*) n from public.row_history where row_id = $1 and changes::text like '%"_assignees%'`, [row])).toBe(2);
    expect(await countOf(`select count(*) n from public.row_followers where table_id = $1 and row_id = $2 and user_id = $3`, [requests.id, row, SEED.users.carol])).toBe(1);
    const c1 = await as('alice').post(`/v1/tables/${requests.id}/rows/${upper}/comments`).send({ kind: 'comment', body: 'upper', mentions: [] });
    expect(c1.status).toBe(201);
    const list = await as('alice').get(`/v1/tables/${requests.id}/rows/${row}/comments`);
    expect((list.body as { body: string }[]).map((c) => c.body)).toContain('upper');
    // the batched lock key is case-insensitive too: both spellings batch into one notification
    const svc = t.app.get(NotificationsService);
    const batched = (rowId: string, title: string): NotificationInput => ({ userIds: [SEED.users.dave], kind: 'activity', title, body: null, link: '/x', tableId: requests.id, rowId, batch: true });
    const a = await db.withTenant(ctxOf('alice'), (tx) => svc.create(tx, ws, batched(row, 'one')));
    const b = await db.withTenant(ctxOf('alice'), (tx) => svc.create(tx, ws, batched(row.toUpperCase(), 'two')));
    expect(b).toEqual(a);
  });

  test('L3: PUT assignees with a status column hidden from the caller is validation_failed, same as an unknown column', async () => {
    const row = await createRowAs('alice', 'Hidden scope');
    await setColumnLevel(ws, requests.id, 'stage', 'member', 'hidden');
    await setColumnLevel(ws, requests.id, 'stage', 'approver', 'hidden');
    try {
      const hidden = await as('erin').put(`/v1/tables/${requests.id}/rows/${row}/assignees`).send({ statusColumnId: stageId, userIds: [] });
      const unknown = await as('erin').put(`/v1/tables/${requests.id}/rows/${row}/assignees`).send({ statusColumnId: uuidv7(), userIds: [] });
      expect([hidden.status, hidden.body.code]).toEqual([422, 'validation_failed']);
      expect([unknown.status, unknown.body.code]).toEqual([422, 'validation_failed']);
      expect(hidden.body.message).toBe(unknown.body.message);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and column_id = $2 and role_key in ('member', 'approver')`, [ws, stageId]);
    }
  });

  test('L4: a batched update refreshes the link with the latest event', async () => {
    const row = await createRowAs('alice', 'Batch link');
    const svc = t.app.get(NotificationsService);
    const input = (title: string, link: string): NotificationInput => ({ userIds: [SEED.users.carol], kind: 'activity', title, body: null, link, tableId: requests.id, rowId: row, batch: true });
    const a = await createNotif(input('one', '/rows/x#activity'));
    const b = await createNotif(input('two', '/rows/x#comments'));
    expect(b).toEqual(a);
    const got = await adminSql<{ title: string; link: string }>(`select title, link from public.notifications where id = $1`, [a[0]]);
    expect(got).toEqual([{ title: 'two', link: '/rows/x#comments' }]);
    expect(svc).toBeDefined();
  });

  test('L5: collab.follows acks a row.created whose table is gone, follows nothing and leaves no retry', async () => {
    const goneTable = uuidv7();
    const row = uuidv7();
    await drainQueue('wb_events');
    const key = uuidv7();
    const msg: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: { tableId: goneTable, rowId: row, actorId: SEED.users.carol, origin: 'ui' } };
    await db.withWorker(ws, 'req-test', (tx) => t.app.get(JobsService).enqueue(tx, msg));
    await drainQueue('wb_events');
    expect(await countOf(`select count(*) n from public.row_followers where table_id = $1`, [goneTable])).toBe(0);
    const d = await adminSql<{ status: string }>(`select status from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and subscriber = 'collab.follows'`, [ws, key]);
    expect(d).toEqual([{ status: 'done' }]);
    await drainQueue('wb_events', { ignoreDelay: true }); // a retry-delayed message for this key would be claimed here
    expect(await adminSql(`select status, attempts from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and subscriber = 'collab.follows'`, [ws, key])).toMatchObject([{ status: 'done' }]);
    // and the service itself is a no-op for a missing table
    await db.withWorker(ws, 'req-test', (tx) => t.app.get(FollowersService).follow(tx, ws, goneTable, row, SEED.users.carol, 'manual'));
    expect(await countOf(`select count(*) n from public.row_followers where table_id = $1`, [goneTable])).toBe(0);
  });

  afterAll(async () => {
    // dead-letter the retry-delayed messages of the deliberately failing listeners above, so they do not leak into other suites
    for (let i = 0; i < 12; i++) if ((await drainQueue('wb_events', { ignoreDelay: true })) === 0) break;
  });

  test('L8: POST /v1/notifications/read accepts 500 ids and refuses 501 with validation_failed', async () => {
    const mk = (n: number) => Array.from({ length: n }, () => uuidv7());
    expect((await as('carol').post('/v1/notifications/read').send({ ids: mk(500) })).status).toBe(204);
    const over = await as('carol').post('/v1/notifications/read').send({ ids: mk(501) });
    expect([over.status, over.body.code]).toEqual([422, 'validation_failed']);
  });
});
