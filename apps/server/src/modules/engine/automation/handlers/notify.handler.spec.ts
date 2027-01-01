import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type QueryResult, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import { NotifyHandler } from './notify.handler';
import { hiddenAnywhere, lockHiddenForRows } from '../../../rows/row-lock-hidden';

const captured: { handler?: { handle: (tx: Transaction<DB>, job: never) => Promise<Record<string, unknown>> } } = {};
jest.mock('../../jobs/engine-job-runner', () => ({ registerEngineHandler: (_k: string, v: never) => void (captured.handler = v) }));
const sendEmails = jest.fn();
jest.mock('../../../integrations/delivery/send-emails', () => ({ EMAIL_RECIPIENT_CAP: 200, sendEmails: (...a: unknown[]) => sendEmails(...a) }));
jest.mock('../../row-sql', () => ({ selectRowById: () => ({ execute: async () => ({ rows: [{ id: 'r', c_code: 'A-1', c_secret: 'CANARY_S' }] }) }) }));
jest.mock('../../../rows/row-lock-hidden', () => ({ lockHiddenForRows: jest.fn(), hiddenAnywhere: jest.fn(async () => new Set(['secret'])) }));

const TABLE_ID = '11111111-1111-4111-8111-111111111111';
const ROW_ID = '22222222-2222-4222-8222-222222222222';
const U1 = '33333333-3333-4333-8333-333333333333';
const U2 = '44444444-4444-4444-8444-444444444444';
const col = (key: string) => ({ id: `c-${key}`, key, physicalName: `c_${key}`, type: 'text', deletedAt: null });
const meta = { table: { id: TABLE_ID, workflows: [] }, columnsByKey: new Map([['code', col('code')], ['secret', col('secret')]]) };

function fakeTx(userIds: string[]): Transaction<DB> {
  const conn: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      return { rows: /workspace_members/.test(q.sql) ? (userIds.map((user_id) => ({ user_id })) as R[]) : [] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('unused');
    },
  };
  class Drv extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }
  return new Kysely<DB>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Drv(), createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } }) as unknown as Transaction<DB>;
}

function setup(viewers: Record<string, boolean>, cols: (u: string) => Record<string, string> = () => ({ code: 'read', secret: 'read' }), canManage = false) {
  const created: { userIds: string[]; title: string; body: string | null }[] = [];
  const catalog = { load: jest.fn(async () => meta) };
  const access = {
    accessFor: jest.fn(async () => ({ columns: { code: 'read', secret: 'read' }, canManage: false })),
    rowMatches: jest.fn(async (_tx: unknown, a: { who: string }) => viewers[a.who] ?? false),
  };
  access.accessFor.mockImplementation((async (_ws: string, who: { userId: string }) => ({ who: who.userId, columns: cols(who.userId), canManage })) as never);
  const notifications = { create: jest.fn(async (_tx: unknown, _ws: string, n: { userIds: string[]; title: string; body: string | null }) => (created.push(n), n.userIds)) };
  const h = new NotifyHandler(catalog as never, access as never, notifications as never, {} as never);
  return { h, created, catalog };
}

const root = { row: { code: 'A-1', secret: 'CANARY_S' }, run: { state: 'review', context: { tableId: TABLE_ID, rowId: ROW_ID, row: { code: 'A-1', secret: 'CANARY_S' } } } };
const job = (payload: Record<string, unknown>) => ({ id: 'j1', workspaceId: 'ws-1', runId: 'run-1', payload }) as never;
const base = { config: { to: { kind: 'members' }, title: 'Code {{row.code}}', body: 'secret={{row.secret}}' }, render: { title: 'Code {{row.code}}', body: 'secret={{row.secret}}', payloadMapping: {}, root } };

async function notify(h: NotifyHandler, tx: Transaction<DB>, j: never) {
  h.onModuleInit();
  return captured.handler!.handle(tx, j);
}

describe('[security] [access] [engine] notify: recipients of an UNBOUND row-triggered run', () => {
  beforeEach(() => {
    (lockHiddenForRows as jest.Mock).mockResolvedValue(new Map([['r', new Set(['secret'])]]));
  });

  test('the table and row come from run.context; a recipient who cannot view the row gets no cells, nobody is dropped', async () => {
    const { h, created, catalog } = setup({ [U1]: true, [U2]: false });
    const out = await notify(h, fakeTx([U1, U2]), job(base) as never);
    expect(catalog.load).toHaveBeenCalledWith(expect.anything(), TABLE_ID, expect.anything());
    expect(out.notified).toBe(2);
    expect(created.flatMap((c) => c.userIds).sort()).toEqual([U1, U2].sort());
    const of = (u: string) => created.find((c) => c.userIds.includes(u))!;
    expect(JSON.stringify(of(U1))).not.toContain('CANARY_S');
    expect(of(U1).title).toBe('Code A-1');
    expect(JSON.stringify(of(U2))).not.toContain('CANARY_S');
    expect(of(U2).title).toBe('Code');
  });

  test('without run.context in the snapshot the job payload names the trigger row', async () => {
    const { h, catalog } = setup({ [U1]: true });
    await notify(h, fakeTx([U1]), job({ ...base, render: { ...base.render, root: { row: root.row, run: { context: {} } } }, payload: { tableId: TABLE_ID, rowId: ROW_ID } }) as never);
    expect(catalog.load).toHaveBeenCalledWith(expect.anything(), TABLE_ID, expect.anything());
  });

  test('contrast, a BOUND run: a recipient who cannot view the row is dropped', async () => {
    const { h, created } = setup({ [U1]: true, [U2]: false });
    await notify(h, fakeTx([U1, U2]), job({ ...base, rowRef: { tableId: TABLE_ID, rowId: ROW_ID } }) as never);
    expect(created.flatMap((c) => c.userIds)).toEqual([U1]);
  });

  test('no snapshot: such a recipient gets the generic text, no row value', async () => {
    const { h, created } = setup({ [U1]: true });
    await notify(h, fakeTx([U1]), job({ ...base, rowRef: { tableId: TABLE_ID, rowId: ROW_ID }, render: undefined }) as never);
    expect(JSON.stringify(created)).not.toContain('CANARY_S');
    expect(created[0]!.title).toBe('A workflow notification');
  });
});

describe('[security] [access] [engine] notify: what a recipient may read decides the text (mutation survivors pinned by unit)', () => {
  const bound = (over: Record<string, unknown> = {}) => job({ ...base, rowRef: { tableId: TABLE_ID, rowId: ROW_ID }, ...over }) as never;
  const lockMock = lockHiddenForRows as jest.Mock;
  beforeEach(() => {
    lockMock.mockReset();
    (hiddenAnywhere as jest.Mock).mockReset().mockResolvedValue(new Set(['secret']));
    sendEmails.mockReset();
  });
  const secretIn = (created: unknown): boolean => JSON.stringify(created).includes('CANARY_S');

  test('the union rule: hidden in the state the text was rendered in is hidden although the row has since left it', async () => {
    lockMock.mockResolvedValueOnce(new Map([['r', new Set<string>()]])).mockResolvedValueOnce(new Map([['r', new Set(['secret'])]]));
    const { h, created } = setup({ [U1]: true });
    await notify(h, fakeTx([U1]), bound());
    expect(secretIn(created)).toBe(false);
    expect(created[0]!.title).toBe('Code A-1');
  });

  test('the union rule, the other half: a row that moved INTO a hiding state after the text was rendered hides the cell now', async () => {
    lockMock.mockResolvedValueOnce(new Map([['r', new Set(['secret'])]])).mockResolvedValueOnce(new Map([['r', new Set<string>()]]));
    const { h, created } = setup({ [U1]: true });
    await notify(h, fakeTx([U1]), bound());
    expect(secretIn(created)).toBe(false);
    expect(created[0]!.title).toBe('Code A-1');
  });

  test('a manager is exempt from state locks, but a column-role hide still applies to them', async () => {
    lockMock.mockResolvedValue(new Map([['r', new Set(['secret'])]]));
    const exempt = setup({ [U1]: true }, () => ({ code: 'read', secret: 'read' }), true);
    const rendered = { config: { to: { kind: 'members' }, title: 'Code A-1', body: 'secret=CANARY_S' } }; // as the commit rendered it
    await notify(exempt.h, fakeTx([U1]), bound(rendered));
    expect(secretIn(exempt.created)).toBe(true);
    const roleHidden = setup({ [U1]: true }, () => ({ code: 'read', secret: 'hidden' }), true);
    await notify(roleHidden.h, fakeTx([U1]), bound(rendered)); // the same pre-rendered text, canary in the body: only the role hide can take it out
    expect(secretIn(roleHidden.created)).toBe(false);
  });

  test('no snapshot and nothing locked now: the columns some state hides still count (hiddenAnywhere), so the text is generic', async () => {
    lockMock.mockResolvedValue(new Map([['r', new Set<string>()]]));
    const { h, created } = setup({ [U1]: true });
    await notify(h, fakeTx([U1]), bound({ render: undefined }));
    expect(hiddenAnywhere).toHaveBeenCalled();
    expect(created[0]!.title).toBe('A workflow notification');
  });

  test('the email cap is per JOB: two groups share the 200', async () => {
    lockMock.mockResolvedValue(new Map([['r', new Set<string>()]]));
    sendEmails.mockImplementation(async (_tx, _d, _ws, _job, userIds: string[]) => ({ userIds, notified: userIds.length, skipped: [], capped: [], cappedCount: 0 }));
    const users = Array.from({ length: 250 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    // the first 125 may read everything, the others have `secret` hidden by their column role: two groups
    const { h } = setup(Object.fromEntries(users.map((u) => [u, true])), (u) => ({ code: 'read', secret: users.indexOf(u) < 125 ? 'read' : 'hidden' }));
    const out = await notify(h, fakeTx(users), bound({ config: { ...base.config, channel: 'email' } }));
    const sent = sendEmails.mock.calls.reduce((n, c) => n + (c[4] as string[]).length, 0);
    expect(sent).toBe(200);
    expect(out.cappedCount).toBe(50);
  });
});
