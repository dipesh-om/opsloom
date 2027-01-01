import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import { PlatformError } from '../../common/errors';
import { ENV } from '../../config/env';
import { AccessTokenVerifier } from '../auth/access-token.verifier';
import { ApiKeyAuthService } from '../api-keys/api-key-auth.service';
import { InternalTokenService } from '../auth/internal-token.service';
import { JwtGuard } from '../auth/jwt.guard';
import { DbService } from '../../db/db.service';
import { BREAK_GLASS_METHOD_CHECK } from '../platform/break-glass';
import { PlatformGuard } from '../platform/platform.guard';
import { RATE_LIMIT_CONFIG, RateLimitService } from '../ratelimit/ratelimit.service';
import { RateLimitGuard } from '../ratelimit/ratelimit.guard';
import { TenantGuard } from '../tenant/tenant.guard';
import { RealtimeAccess } from './realtime.access';
import { RealtimeIoAdapter } from './realtime.adapter';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeRedis } from './realtime.redis';

// Real socket.io server and client through the Nest adapter (decorator wiring, ack shapes), and two server instances
// sharing a Redis adapter (the multi-instance case). Verifier and access are fakes; the Redis tests need a Redis at
// REALTIME_TEST_REDIS_URL, else WB_TEST_REDIS_PORT (the one turbo passes through to tests and CI sets; the other Redis specs read it too), else
// redis://127.0.0.1:56679, and are skipped when it is unreachable.

const U = '11111111-1111-1111-1111-111111111111';
const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const REDIS_URL = process.env.REALTIME_TEST_REDIS_URL ?? (process.env.WB_TEST_REDIS_PORT ? `redis://127.0.0.1:${process.env.WB_TEST_REDIS_PORT}` : 'redis://127.0.0.1:56679');

async function redisUp(): Promise<boolean> {
  const { Redis } = await import('ioredis');
  const r = new Redis(REDIS_URL, { lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 0 });
  r.on('error', () => undefined);
  try {
    await r.connect();
    await r.ping();
    return true;
  } catch {
    return false;
  } finally {
    r.disconnect();
  }
}

interface Instance {
  app: INestApplication;
  port: number;
  gateway: RealtimeGateway;
}

type Check = (sub: string, p: { kind: string; ws?: string }) => Promise<string>;

/** The four app-wide guards as `AppModule` registers them (APP_GUARD), their collaborators stubbed: gateway handlers run through them too (Nest 12). */
const globalGuards = [
  { provide: APP_GUARD, useClass: JwtGuard },
  { provide: APP_GUARD, useClass: TenantGuard },
  { provide: APP_GUARD, useClass: PlatformGuard },
  { provide: APP_GUARD, useClass: RateLimitGuard },
  { provide: InternalTokenService, useValue: {} },
  { provide: ApiKeyAuthService, useValue: {} },
  { provide: DbService, useValue: {} },
  { provide: RateLimitService, useValue: {} },
  { provide: RATE_LIMIT_CONFIG, useValue: { capacity: 1, refillPerMinute: 1 } },
  { provide: BREAK_GLASS_METHOD_CHECK, useValue: true },
];

async function start(redisUrl?: string, check?: Check, withGlobalGuards = false): Promise<Instance> {
  const env = { REDIS_URL: redisUrl, BUILDER_URL: 'http://127.0.0.1:3001', OPS_URL: 'http://127.0.0.1:3002' };
  const mod = await Test.createTestingModule({
    providers: [
      ...(withGlobalGuards ? globalGuards : []),
      RealtimeGateway,
      RealtimeRedis,
      { provide: ENV, useValue: env },
      {
        provide: AccessTokenVerifier,
        useValue: {
          verifyAccessToken: async (t: string) => {
            if (t !== 'good') throw new PlatformError('unauthenticated');
            return { sub: U, exp: Math.floor(Date.now() / 1000) + 600 };
          },
        },
      },
      {
        provide: RealtimeAccess,
        useValue: {
          attach: () => undefined,
          generation: () => 0,
          check: check ?? (async (_s: string, p: { kind: string }) => (p.kind === 'table' ? 'forbidden' : 'ok')),
        },
      },
    ],
  }).compile();
  const app = mod.createNestApplication();
  app.useWebSocketAdapter(new RealtimeIoAdapter(app, env as never));
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as { port: number }).port;
  return { app, port, gateway: app.get(RealtimeGateway) };
}

const client = (port: number, token: unknown): ClientSocket =>
  connectClient(`http://127.0.0.1:${port}`, { path: '/v1/realtime', transports: ['websocket'], auth: { token }, reconnection: false });

const connected = (s: ClientSocket): Promise<void> =>
  new Promise((ok, fail) => {
    s.once('connect', ok);
    s.once('connect_error', fail);
  });

const ack = <T>(s: ClientSocket, event: string, body: unknown): Promise<T> => s.timeout(3000).emitWithAck(event, body) as Promise<T>;

describe('[platform] RealtimeGateway over real socket.io', () => {
  let a: Instance;
  const sockets: ClientSocket[] = [];
  const open = (port: number, token: unknown): ClientSocket => {
    const s = client(port, token);
    sockets.push(s);
    return s;
  };
  beforeAll(async () => {
    a = await start();
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await a.app.close();
  });

  it('a forged or missing token gets connect_error unauthenticated', async () => {
    await expect(connected(open(a.port, 'forged'))).rejects.toThrow('unauthenticated');
    await expect(connected(open(a.port, undefined))).rejects.toThrow('unauthenticated');
  });

  it('a client that drops mid-handshake does not leak its connection slot', async () => {
    const server = a.gateway.server;
    const realIn = server.in.bind(server);
    let entered!: () => void;
    const inCount = new Promise<void>((ok) => (entered = ok));
    (server as unknown as { in: unknown }).in = (room: string) => ({
      fetchSockets: async () => {
        entered();
        await new Promise((r) => setTimeout(r, 300)); // the handshake is still pending when the client leaves
        return [];
      },
    });
    try {
      const s = client(a.port, 'good');
      sockets.push(s);
      await inCount;
      expect(a.gateway.localSlots(U)).toBe(1);
      s.close();
      // the server notices the close asynchronously: poll (bounded) instead of a fixed sleep that races on a loaded runner
      const deadline = Date.now() + 5_000;
      while (a.gateway.localSlots(U) !== 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(a.gateway.localSlots(U)).toBe(0);
    } finally {
      (server as unknown as { in: unknown }).in = realIn;
    }
  });

  it('subscribe acks over the wire, and server emits reach only joined sockets', async () => {
    const s = open(a.port, 'good');
    await connected(s);
    expect(await ack(s, 'subscribe', { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
    expect(await ack(s, 'subscribe', { topic: `ws:${WS}:table:bbbbbbbb-0000-0000-0000-000000000002` })).toEqual({ ok: false, code: 'forbidden' });
    expect(await ack(s, 'subscribe', { topic: 'nope' })).toEqual({ ok: false, code: 'not_found' });
    const got = new Promise((ok) => s.once('run_changed', ok));
    a.gateway.server.to(`ws:${WS}:inflow`).emit('run_changed', { run_id: 'X' });
    a.gateway.server.to(`ws:${WS}:runs`).emit('run_changed', { run_id: 'R1' });
    expect(await got).toEqual({ run_id: 'R1' });
    expect(await ack(s, 'auth:refresh', { token: 'good' })).toEqual({ ok: true });
    expect(await ack(s, 'auth:refresh', { token: 'bad' })).toEqual({ ok: false, code: 'unauthenticated' });
  });
});

describe('[platform] RealtimeGateway workspace isolation', () => {
  const WS2 = 'bbbbbbbb-0000-0000-0000-000000000001';
  let a: Instance;
  const sockets: ClientSocket[] = [];
  beforeAll(async () => {
    // U is a member of WS only
    a = await start(undefined, async (_s, p) => (p.ws === WS ? 'ok' : 'forbidden'));
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await a.app.close();
  });

  it("a member of one workspace cannot join the other's rooms and never receives its emits", async () => {
    const s = client(a.port, 'good');
    sockets.push(s);
    await connected(s);
    expect(await ack(s, 'subscribe', { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
    expect(await ack(s, 'subscribe', { topic: `ws:${WS2}:runs` })).toEqual({ ok: false, code: 'forbidden' });
    const seen: unknown[] = [];
    s.on('run_changed', (p) => seen.push(p));
    a.gateway.server.to(`ws:${WS2}:runs`).emit('run_changed', { run_id: 'OTHER' });
    a.gateway.server.to(`ws:${WS}:runs`).emit('run_changed', { run_id: 'MINE' });
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).toEqual([{ run_id: 'MINE' }]);
  });
});

describe('[platform] RealtimeGateway across two instances (Redis adapter)', () => {
  let up = false;
  let x: Instance;
  let y: Instance;
  const sockets: ClientSocket[] = [];
  beforeAll(async () => {
    up = await redisUp();
    if (!up) return;
    x = await start(REDIS_URL);
    y = await start(REDIS_URL);
  });
  afterAll(async () => {
    sockets.forEach((s) => s.close());
    if (up) await Promise.all([x.app.close(), y.app.close()]);
  });

  it('an emit on one instance reaches a socket connected to the other', async () => {
    if (!up) return console.warn(`skipped: no Redis at ${REDIS_URL}`);
    const s = client(y.port, 'good');
    sockets.push(s);
    await connected(s);
    expect(await ack(s, 'subscribe', { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
    const got = new Promise((ok) => s.once('job_changed', ok));
    x.gateway.server.to(`ws:${WS}:runs`).emit('job_changed', { job_id: 'J1' });
    expect(await got).toEqual({ job_id: 'J1' });
  });

  it('fetchSockets sees the user sockets of the other instance', async () => {
    if (!up) return;
    const s = client(y.port, 'good');
    sockets.push(s);
    await connected(s);
    const seen = await x.gateway.server.in(`user:${U}`).fetchSockets();
    expect(seen.length).toBeGreaterThanOrEqual(1);
  });
});

describe('[platform] RealtimeGateway with the app-wide guards registered', () => {
  it('subscribe still acks: the http guards skip the ws context instead of throwing on a socket', async () => {
    const inst = await start(undefined, undefined, true);
    const s = client(inst.port, 'good');
    try {
      await connected(s);
      expect(await ack(s, 'subscribe', { topic: `ws:${WS}:runs` })).toEqual({ ok: true });
    } finally {
      s.close();
      await inst.app.close();
    }
  });
});
