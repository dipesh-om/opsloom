import { PlatformError } from '../../common/errors';
import type { AccessTokenVerifier } from '../auth/access-token.verifier';
import type { RealtimeAccess, TopicVerdict } from './realtime.access';
import { MAX_ROOMS_PER_SOCKET, MAX_SOCKETS_PER_USER, MAX_SUBSCRIBES_PER_SECOND, USER_SUBSCRIBE_BURST, RealtimeGateway, TOKEN_GRACE_MS } from './realtime.gateway';
import type { RealtimeRedis } from './realtime.redis';

const T0 = 1_700_000_000_000;
beforeEach(() => jest.useFakeTimers({ now: T0 }));
afterEach(() => jest.useRealTimers());

const U = '11111111-1111-1111-1111-111111111111';
const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const T = 'bbbbbbbb-0000-0000-0000-000000000002';

/** Tokens are `<name>`: valid ones map to {sub, exp}; anything else is forged (rejected like jose does). */
function setup(tokens: Record<string, { sub: string; exp: number | null }> = {}, existingSockets = 0) {
  const verifier = {
    verifyAccessToken: async (t: string) => {
      const c = tokens[t];
      if (!c) throw new PlatformError('unauthenticated', 'Invalid token');
      return c;
    },
  } as unknown as AccessTokenVerifier;
  const verdicts: Record<string, TopicVerdict> = {};
  const gens: Record<string, number> = {};
  const access = {
    attach: jest.fn(),
    check: jest.fn(async (_sub: string, p: { topic: string }) => verdicts[p.topic] ?? 'ok'),
    generation: (sub: string) => gens[sub] ?? 0,
  } as unknown as RealtimeAccess;
  const gw = new RealtimeGateway(verifier, access, { connections: null } as unknown as RealtimeRedis);
  gw.server = { in: () => ({ fetchSockets: async () => new Array(existingSockets).fill({}) }) } as never;
  return { gw, access, verdicts, gens };
}

/** A minimal socket.io server-side Socket. */
function fakeSocket(token?: unknown) {
  const rooms = new Set<string>(['sid-1']);
  const s = {
    id: 'sid-1',
    handshake: { auth: token === undefined ? {} : { token } },
    data: {} as Record<string, unknown>,
    rooms,
    emitted: [] as string[],
    disconnected: false,
    connected: true,
    listeners: {} as Record<string, () => void>,
    once(e: string, fn: () => void) {
      this.listeners[e] = fn;
    },
    // engine.io connection: a client that closes mid-handshake fires only this (never socket 'disconnect')
    conn: {
      readyState: 'open' as string,
      listeners: {} as Record<string, () => void>,
      once(e: string, fn: () => void) {
        this.listeners[e] = fn;
      },
    },
    join: async (r: string) => void rooms.add(r),
    leave: async (r: string) => void rooms.delete(r),
    emit(e: string) {
      this.emitted.push(e);
    },
    disconnect() {
      this.disconnected = true;
    },
  };
  return s;
}
type FS = ReturnType<typeof fakeSocket>;
const asSock = (s: FS) => s as never;

async function connect(g: ReturnType<typeof setup>, token = 'good') {
  const s = fakeSocket(token);
  await g.gw.authenticate(asSock(s));
  g.gw.handleConnection(asSock(s));
  return s;
}

describe('[platform] RealtimeGateway handshake', () => {
  it('accepts a valid token, joins user:<sub> and stores the deadline', async () => {
    const s = fakeSocket('good');
    const exp = Math.floor(Date.now() / 1000) + 600;
    const g2 = setup({ good: { sub: U, exp } });
    await g2.gw.authenticate(asSock(s));
    g2.gw.handleConnection(asSock(s));
    expect(s.data.sub).toBe(U);
    expect(s.data.deadline).toBe(exp * 1000 + TOKEN_GRACE_MS);
    expect(s.rooms.has(`user:${U}`)).toBe(true);
  });

  it.each([
    ['forged', 'forged-token'],
    ['missing', undefined],
    ['empty', ''],
    ['non-string', 42],
  ])('rejects a %s token with unauthenticated', async (_n, token) => {
    const g = setup({ good: { sub: U, exp: 9e9 } });
    await expect(g.gw.authenticate(asSock(fakeSocket(token)))).rejects.toThrow('unauthenticated');
  });

  it('rejects an expired token (verifier throws) and a token without exp', async () => {
    const g = setup({ noexp: { sub: U, exp: null } });
    await expect(g.gw.authenticate(asSock(fakeSocket('expired')))).rejects.toThrow('unauthenticated');
    await expect(g.gw.authenticate(asSock(fakeSocket('noexp')))).rejects.toThrow('unauthenticated');
  });

  it('a JWKS outage (not_ready) is also unauthenticated at the handshake', async () => {
    const g = setup();
    (g.gw as unknown as { verifier: unknown }).verifier = { verifyAccessToken: async () => { throw new PlatformError('not_ready'); } };
    await expect(g.gw.authenticate(asSock(fakeSocket('x')))).rejects.toThrow('unauthenticated');
  });

  it('caps sockets per user', async () => {
    const g = setup({ good: { sub: U, exp: 9e9 } }, MAX_SOCKETS_PER_USER);
    await expect(g.gw.authenticate(asSock(fakeSocket('good')))).rejects.toThrow('too_many_connections');
    const ok = setup({ good: { sub: U, exp: 9e9 } }, MAX_SOCKETS_PER_USER - 1);
    await expect(ok.gw.authenticate(asSock(fakeSocket('good')))).resolves.toBeUndefined();
  });
});

describe('[platform] RealtimeGateway handshake cap is atomic', () => {
  it('parallel handshakes of one user never exceed the cap', async () => {
    const g = setup({ good: { sub: U, exp: 9e9 } });
    const socks = Array.from({ length: MAX_SOCKETS_PER_USER + 20 }, () => fakeSocket('good'));
    const res = await Promise.allSettled(socks.map((s) => g.gw.authenticate(asSock(s))));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_SOCKETS_PER_USER);
  });

  it('a connection closed during the cluster count releases the slot and rejects', async () => {
    const g = setup({ good: { sub: U, exp: 9e9 } });
    (g.gw.server as unknown as { in: unknown }).in = () => ({ fetchSockets: async () => { s.conn.readyState = 'closed'; return []; } });
    const s = fakeSocket('good');
    await expect(g.gw.authenticate(asSock(s))).rejects.toThrow('unauthenticated');
    (g.gw.server as unknown as { in: unknown }).in = () => ({ fetchSockets: async () => [] });
    const socks = Array.from({ length: MAX_SOCKETS_PER_USER }, () => fakeSocket('good'));
    await Promise.all(socks.map((x) => g.gw.authenticate(asSock(x)))); // full cap still available: nothing leaked
  });

  it('a connection close mid-handshake frees the slot (and a repeat is a no-op)', async () => {
    const g = setup({ good: { sub: U, exp: 9e9 } });
    const socks = Array.from({ length: MAX_SOCKETS_PER_USER }, () => fakeSocket('good'));
    await Promise.all(socks.map((s) => g.gw.authenticate(asSock(s))));
    const extra = fakeSocket('good');
    await expect(g.gw.authenticate(asSock(extra))).rejects.toThrow('too_many_connections');
    socks[0].conn.listeners.close(); // a close mid-handshake fires only conn 'close'
    socks[0].conn.listeners.close(); // idempotent
    await expect(g.gw.authenticate(asSock(fakeSocket('good')))).resolves.toBeUndefined();
    await expect(g.gw.authenticate(asSock(fakeSocket('good')))).rejects.toThrow('too_many_connections');
  });
});

describe('[platform] RealtimeGateway subscribe guards', () => {
  const make = async () => {
    const g = setup({ good: { sub: U, exp: Math.floor(T0 / 1000) + 600 } });
    return { g, s: await connect(g) };
  };

  it('a per-user bucket is shared by all of the user sockets', async () => {
    const g = setup({ good: { sub: U, exp: Math.floor(T0 / 1000) + 600 } });
    const socks = [await connect(g), await connect(g), await connect(g)];
    const acks = [];
    // each socket stays under its own 20/s; together they exceed the user burst
    for (let i = 0; i < 15; i++) for (const s of socks) acks.push(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` }));
    expect(acks.filter((a) => a.ok)).toHaveLength(USER_SUBSCRIBE_BURST);
    expect(acks.at(-1)).toEqual({ ok: false, code: 'rate_limited' });
    jest.advanceTimersByTime(1000);
    expect(await g.gw.onSubscribe(asSock(socks[0]), { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
  });

  it('revocation between check and join aborts the join', async () => {
    const { g, s } = await make();
    (g.access.check as jest.Mock).mockImplementationOnce(async () => {
      g.gens[U] = 1; // recheck/disconnectUser ran while the check was in flight
      return 'ok';
    });
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: false, code: 'forbidden' });
    expect(s.rooms.has(`ws:${WS}:runs`)).toBe(false);
  });

  it('auth:refresh on a disconnected socket does not re-arm the deadline', async () => {
    const g = setup({ good: { sub: U, exp: Math.floor(T0 / 1000) + 600 } });
    const s = await connect(g);
    g.gw.handleDisconnect(asSock(s));
    s.connected = false;
    expect(await g.gw.onRefresh(asSock(s), { token: 'good' })).toEqual({ ok: false, code: 'forbidden' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a socket that disconnected during the check does not join', async () => {
    const { g, s } = await make();
    (g.access.check as jest.Mock).mockImplementationOnce(async () => {
      s.connected = false;
      return 'ok';
    });
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: false, code: 'forbidden' });
    expect(s.rooms.has(`ws:${WS}:runs`)).toBe(false);
  });

  it('concurrent subscribes cannot overshoot the room cap', async () => {
    const { g, s } = await make();
    for (let i = 0; i < MAX_ROOMS_PER_SOCKET - 1; i++) s.rooms.add(`ws:${WS}:table:${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`);
    const [a, b] = await Promise.all([
      g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` }),
      g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:inflow` }),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(s.rooms.size - 2).toBe(MAX_ROOMS_PER_SOCKET);
  });

  it('a subscribe past the token deadline is forbidden', async () => {
    const { g, s } = await make();
    s.data.deadline = Date.now() - 1;
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: false, code: 'forbidden' });
    expect(g.access.check).not.toHaveBeenCalled();
  });
});

describe('[platform] RealtimeGateway subscribe / unsubscribe', () => {
  const valid = () => ({ good: { sub: U, exp: Math.floor(Date.now() / 1000) + 600 } });
  const make = async () => {
    const g = setup(valid());
    const s = await connect(g);
    return { g, s };
  };

  it('ok ack joins the canonical room', async () => {
    const { g, s } = await make();
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS.toUpperCase()}:runs` })).toEqual({ ok: true });
    expect(s.rooms.has(`ws:${WS}:runs`)).toBe(true);
  });

  it('forbidden and not_found acks do not join; unknown topics get not_found', async () => {
    const { g, s } = await make();
    g.verdicts[`ws:${WS}:inflow`] = 'forbidden';
    g.verdicts[`ws:${WS}:table:${T}`] = 'not_found';
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:inflow` })).toEqual({ ok: false, code: 'forbidden' });
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:table:${T}` })).toEqual({ ok: false, code: 'not_found' });
    expect(await g.gw.onSubscribe(asSock(s), { topic: 'bogus' })).toEqual({ ok: false, code: 'not_found' });
    expect(await g.gw.onSubscribe(asSock(s), undefined)).toEqual({ ok: false, code: 'not_found' });
    expect([...s.rooms]).toEqual(['sid-1', `user:${U}`]);
  });

  it('an access check failure denies', async () => {
    const { g, s } = await make();
    (g.access.check as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: false, code: 'forbidden' });
  });

  it('every subscribe re-checks, even for a room already joined', async () => {
    const { g, s } = await make();
    await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` });
    jest.advanceTimersByTime(1500);
    await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` });
    expect(g.access.check).toHaveBeenCalledTimes(2);
  });

  it('limits rooms per socket', async () => {
    const { g, s } = await make();
    for (let i = 0; i < MAX_ROOMS_PER_SOCKET; i++) s.rooms.add(`ws:${WS}:table:${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`);
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: false, code: 'limit_exceeded' });
    // a room already joined is still acknowledged
    s.rooms.add(`ws:${WS}:inflow`);
    s.rooms.delete(`ws:${WS}:table:00000000-0000-0000-0000-000000000000`);
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:inflow` })).toEqual({ ok: true });
  });

  it('limits subscribes per second, per window', async () => {
    const { g, s } = await make();
    const acks = [];
    for (let i = 0; i < MAX_SUBSCRIBES_PER_SECOND + 2; i++) acks.push(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` }));
    expect(acks.filter((a) => a.ok)).toHaveLength(MAX_SUBSCRIBES_PER_SECOND);
    expect(acks.at(-1)).toEqual({ ok: false, code: 'rate_limited' });
    jest.advanceTimersByTime(1000);
    expect(await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
  });

  it('unsubscribe leaves the room but never the user room', async () => {
    const { g, s } = await make();
    await g.gw.onSubscribe(asSock(s), { topic: `ws:${WS}:runs` });
    expect(await g.gw.onUnsubscribe(asSock(s), { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
    expect(await g.gw.onUnsubscribe(asSock(s), { topic: `user:${U}` })).toEqual({ ok: true });
    expect(await g.gw.onUnsubscribe(asSock(s), null)).toEqual({ ok: true });
    expect(s.rooms.has(`ws:${WS}:runs`)).toBe(false);
    expect(s.rooms.has(`user:${U}`)).toBe(true);
  });
});

describe('[platform] RealtimeGateway token expiry', () => {
  it('disconnects with token_expired at exp + 30 s', async () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    const g = setup({ good: { sub: U, exp } });
    const s = await connect(g);
    jest.advanceTimersByTime(60_000 + TOKEN_GRACE_MS - 1);
    expect(s.disconnected).toBe(false);
    jest.advanceTimersByTime(1);
    expect(s.emitted).toEqual(['token_expired']);
    expect(s.disconnected).toBe(true);
  });

  it('auth:refresh moves the deadline', async () => {
    const base = T0;
    const exp1 = Math.floor(base / 1000) + 60;
    const exp2 = exp1 + 900;
    const g = setup({ good: { sub: U, exp: exp1 }, fresh: { sub: U, exp: exp2 } });
    const s = await connect(g);
    jest.advanceTimersByTime(50_000);
    expect(await g.gw.onRefresh(asSock(s), { token: 'fresh' })).toEqual({ ok: true });
    jest.advanceTimersByTime(60_000); // past the old deadline
    expect(s.disconnected).toBe(false);
    jest.advanceTimersByTime(900_000 + TOKEN_GRACE_MS);
    expect(s.disconnected).toBe(true);
  });

  it('auth:refresh rejects bad tokens and another user, leaving the deadline alone', async () => {
    const exp = Math.floor(T0 / 1000) + 60;
    const g = setup({ good: { sub: U, exp }, other: { sub: '22222222-2222-2222-2222-222222222222', exp: exp + 9999 } });
    const s = await connect(g);
    expect(await g.gw.onRefresh(asSock(s), { token: 'forged' })).toEqual({ ok: false, code: 'unauthenticated' });
    expect(await g.gw.onRefresh(asSock(s), {})).toEqual({ ok: false, code: 'unauthenticated' });
    expect(await g.gw.onRefresh(asSock(s), { token: 'other' })).toEqual({ ok: false, code: 'forbidden' });
    jest.advanceTimersByTime(60_000 + TOKEN_GRACE_MS);
    expect(s.disconnected).toBe(true);
  });

  it('a token already past its grace at connect is dropped immediately; disconnect clears the timer', async () => {
    const exp = Math.floor(T0 / 1000) - 120;
    const g = setup({ old: { sub: U, exp }, good: { sub: U, exp: Math.floor(T0 / 1000) + 600 } });
    const s = await connect(g, 'old');
    expect(s.disconnected).toBe(true);
    const s2 = await connect(g, 'good');
    expect(jest.getTimerCount()).toBe(1);
    g.gw.handleDisconnect(asSock(s2));
    expect(jest.getTimerCount()).toBe(0);
  });

  it('module destroy clears every timer', async () => {
    const g = setup({ good: { sub: U, exp: Math.floor(T0 / 1000) + 600 } });
    await connect(g);
    g.gw.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
