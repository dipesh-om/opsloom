import { PlatformError } from '../../common/errors';
import type { DbService } from '../../db/db.service';
import type { AccessService } from '../access/access.service';
import { RealtimeAccess, SWEEP_INTERVAL_MS, VERDICT_TTL_MS } from './realtime.access';
import { parseTopic } from './realtime-topic';

const T0 = 1_700_000_000_000;
beforeEach(() => jest.useFakeTimers({ now: T0, doNotFake: ['setImmediate'] }));
afterEach(() => jest.useRealTimers());

const U = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const T = 'bbbbbbbb-0000-0000-0000-000000000002';

/** RealtimeAccess over stubbed membership and `AccessService.accessFor` answers (no database). */
function makeAccess(opts: { member?: boolean; actions?: string[] | Error } = {}) {
  const calls = { member: 0, access: 0 };
  const state = { member: opts.member ?? true, actions: opts.actions ?? ['view'] };
  const db = {} as unknown as DbService;
  const accessSvc = {
    accessFor: async () => {
      calls.access++;
      if (state.actions instanceof Error) throw state.actions;
      return { actions: state.actions };
    },
  } as unknown as AccessService;
  const ra = new RealtimeAccess(db, accessSvc);
  jest.spyOn(ra, 'isActiveMember').mockImplementation(async () => {
    calls.member++;
    return state.member;
  });
  return { ra, state, calls };
}

const topic = (t: string) => parseTopic(t)!;

describe('[platform] RealtimeAccess.check (access matrix)', () => {
  it('user:<id> only for the caller', async () => {
    const { ra, calls } = makeAccess();
    expect(await ra.check(U, topic(`user:${U}`))).toBe('ok');
    expect(await ra.check(U, topic(`user:${OTHER}`))).toBe('forbidden');
    expect(calls.member).toBe(0);
  });

  it.each(['runs', 'inflow'])('ws:<ws>:%s needs an active member', async (kind) => {
    const yes = makeAccess({ member: true });
    expect(await yes.ra.check(U, topic(`ws:${WS}:${kind}`))).toBe('ok');
    const no = makeAccess({ member: false });
    expect(await no.ra.check(U, topic(`ws:${WS}:${kind}`))).toBe('forbidden');
  });

  it('table topic: member with view -> ok', async () => {
    const { ra } = makeAccess({ actions: ['view', 'edit'] });
    expect(await ra.check(U, topic(`ws:${WS}:table:${T}`))).toBe('ok');
  });

  it('table topic: member without view -> forbidden', async () => {
    const { ra } = makeAccess({ actions: ['comment'] });
    expect(await ra.check(U, topic(`ws:${WS}:table:${T}`))).toBe('forbidden');
  });

  it('table topic: non-member is forbidden and the table is never looked up', async () => {
    const { ra, calls } = makeAccess({ member: false });
    expect(await ra.check(U, topic(`ws:${WS}:table:${T}`))).toBe('forbidden');
    expect(calls.access).toBe(0);
  });

  it('table topic: missing table -> not_found; infrastructure errors propagate', async () => {
    expect(await makeAccess({ actions: new PlatformError('not_found') }).ra.check(U, topic(`ws:${WS}:table:${T}`))).toBe('not_found');
    await expect(makeAccess({ actions: new Error('db down') }).ra.check(U, topic(`ws:${WS}:table:${T}`))).rejects.toThrow('db down');
  });
});

/** A fake RemoteSocket plus the io facade `recheck`/`sweep`/`disconnectUser` use. */
function fakeIo(sockets: Array<{ sub: string; rooms: string[] }>) {
  const left: string[] = [];
  const emitted: Array<{ sub: string; event: string; payload: unknown }> = [];
  const remote = sockets.map((s) => ({
    data: { sub: s.sub },
    rooms: new Set([`id-${s.sub}`, `user:${s.sub}`, ...s.rooms]),
    leave: (r: string) => void left.push(`${s.sub}|${r}`),
    emit: (event: string, payload: unknown) => void emitted.push({ sub: s.sub, event, payload }),
  }));
  const disconnected: string[] = [];
  const io = {
    fetchSockets: async () => remote,
    in: (room: string) => ({
      fetchSockets: async () => remote.filter((r) => r.rooms.has(room)),
      disconnectSockets: () => void disconnected.push(room),
    }),
  };
  return { io: io as never, left, emitted, disconnected };
}

describe('[platform] RealtimeAccess recheck / sweep / disconnectUser', () => {
  it('recheck revokes rooms that are no longer allowed and emits subscription_revoked', async () => {
    const { ra, state } = makeAccess({ member: false });
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:runs`, `ws:${WS}:table:${T}`, `ws:cccccccc-0000-0000-0000-000000000003:runs`] }]);
    ra.attach(f.io);
    await ra.recheck(WS, [U]);
    expect(f.left.sort()).toEqual([`${U}|ws:${WS}:runs`, `${U}|ws:${WS}:table:${T}`].sort());
    expect(f.emitted.map((e) => e.event)).toEqual(['subscription_revoked', 'subscription_revoked']);
    expect(f.emitted.map((e) => e.payload)).toContainEqual({ topic: `ws:${WS}:runs` });
    expect(state.member).toBe(false);
  });

  it('recheck keeps rooms that are still allowed, and never touches user rooms', async () => {
    const { ra } = makeAccess({ member: true, actions: ['view'] });
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:runs`, `ws:${WS}:table:${T}`] }]);
    ra.attach(f.io);
    await ra.recheck(WS, [U]);
    expect(f.left).toEqual([]);
    expect(f.emitted).toEqual([]);
  });

  it('recheck revokes only the table room when view is lost', async () => {
    const { ra } = makeAccess({ member: true, actions: [] });
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:runs`, `ws:${WS}:table:${T}`] }]);
    ra.attach(f.io);
    await ra.recheck(WS);
    expect(f.left).toEqual([`${U}|ws:${WS}:table:${T}`]);
  });

  it('a failing check keeps the room (no revoke on infrastructure errors)', async () => {
    const { ra } = makeAccess({ member: true, actions: new Error('db down') });
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:table:${T}`] }]);
    ra.attach(f.io);
    await ra.recheck(WS, [U]);
    expect(f.left).toEqual([]);
  });

  it('sweep runs every 5 minutes and is cleared on module destroy', async () => {
    const { ra } = makeAccess({ member: false });
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:inflow`] }]);
    ra.attach(f.io);
    ra.onModuleInit();
    jest.advanceTimersByTime(SWEEP_INTERVAL_MS - 1);
    await Promise.resolve();
    expect(f.left).toEqual([]);
    jest.advanceTimersByTime(1);
    await new Promise((r) => setImmediate(r));
    expect(f.left).toEqual([`${U}|ws:${WS}:inflow`]);
    ra.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('disconnectUser drops the user room sockets', async () => {
    const { ra } = makeAccess();
    const f = fakeIo([]);
    ra.attach(f.io);
    await ra.disconnectUser(U.toUpperCase());
    expect(f.disconnected).toEqual([`user:${U}`]);
  });
});

describe('[platform] RealtimeAccess verdict cache and generations', () => {
  it('caches allow and deny for the TTL, then re-checks', async () => {
    const { ra, calls, state } = makeAccess({ member: true });
    const t = topic(`ws:${WS}:runs`);
    expect(await ra.check(U, t)).toBe('ok');
    state.member = false;
    expect(await ra.check(U, t)).toBe('ok'); // cached
    expect(calls.member).toBe(1);
    jest.advanceTimersByTime(VERDICT_TTL_MS);
    expect(await ra.check(U, t)).toBe('forbidden');
    state.member = true;
    expect(await ra.check(U, t)).toBe('forbidden'); // deny cached too
    expect(calls.member).toBe(2);
  });

  it('does not cache infrastructure errors', async () => {
    const { ra, calls, state } = makeAccess({ member: true, actions: new Error('db down') });
    const t = topic(`ws:${WS}:table:${T}`);
    await expect(ra.check(U, t)).rejects.toThrow();
    state.actions = ['view'];
    expect(await ra.check(U, t)).toBe('ok');
    expect(calls.access).toBe(2);
  });

  it('recheck and sweep bypass the cache', async () => {
    const { ra, state } = makeAccess({ member: true });
    await ra.check(U, topic(`ws:${WS}:runs`)); // warm the cache with ok
    state.member = false;
    const f = fakeIo([{ sub: U, rooms: [`ws:${WS}:runs`] }]);
    ra.attach(f.io);
    await ra.recheck(WS, [U]);
    expect(f.left).toEqual([`${U}|ws:${WS}:runs`]);
    const g = fakeIo([{ sub: U, rooms: [`ws:${WS}:runs`] }]);
    ra.attach(g.io);
    await ra.sweep();
    expect(g.left).toEqual([`${U}|ws:${WS}:runs`]);
  });

  it('recheck and disconnectUser bump the user generation; a global recheck bumps everyone', async () => {
    const { ra } = makeAccess();
    ra.attach(fakeIo([]).io);
    const g0 = ra.generation(U);
    await ra.recheck(WS, [U]);
    const g1 = ra.generation(U);
    expect(g1).toBeGreaterThan(g0);
    expect(ra.generation(OTHER)).toBe(ra.generation(OTHER));
    await ra.disconnectUser(U);
    const g2 = ra.generation(U);
    expect(g2).toBeGreaterThan(g1);
    const o = ra.generation(OTHER);
    await ra.recheck(WS);
    expect(ra.generation(OTHER)).toBeGreaterThan(o);
  });

  it('a check straddling a recheck does not cache its stale verdict', async () => {
    const { ra, state } = makeAccess({ member: true });
    ra.attach(fakeIo([]).io);
    const t = topic(`ws:${WS}:runs`);
    // the decision reads membership (allow) ...
    const stale = ra.check(U, t);
    // ... and the membership change plus its recheck land before the check returns
    state.member = false;
    await ra.recheck(WS, [U]);
    expect(await stale).toBe('ok');
    expect(await ra.check(U, t)).toBe('forbidden'); // not served the stale allow
  });

  it('a recheck drops cached verdicts so the next subscribe sees the new state', async () => {
    const { ra, state } = makeAccess({ member: true });
    ra.attach(fakeIo([]).io);
    await ra.check(U, topic(`ws:${WS}:runs`));
    state.member = false;
    await ra.recheck(WS, [U]);
    expect(await ra.check(U, topic(`ws:${WS}:runs`))).toBe('forbidden');
  });
});
