import { Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Server, Socket } from 'socket.io';
import { AccessTokenVerifier } from '../auth/access-token.verifier';
import { RealtimeAccess } from './realtime.access';
import { RealtimeRedis } from './realtime.redis';
import { parseTopic } from './realtime-topic';

/** Rooms a socket may join (not counting its own `user:<sub>` room). */
export const MAX_ROOMS_PER_SOCKET = 200;
/** `subscribe` calls per second per socket. */
export const MAX_SUBSCRIBES_PER_SECOND = 20;
/** Concurrent sockets per user, across processes. */
export const MAX_SOCKETS_PER_USER = 100;
/** Per-user subscribe bucket shared by all of the user's sockets (per process): burst, then refill per second. */
export const USER_SUBSCRIBE_BURST = 40;
const USER_SUBSCRIBE_REFILL_PER_SECOND = 40;
/** A socket whose token passed `exp` by this long without an `auth:refresh` is disconnected. */
export const TOKEN_GRACE_MS = 30_000;
/** Longest delay `setTimeout` accepts; larger values fire immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type SubscribeAck = { ok: true } | { ok: false; code: 'forbidden' | 'not_found' | 'rate_limited' | 'limit_exceeded' };
export type RefreshAck = { ok: true } | { ok: false; code: 'unauthenticated' | 'forbidden' };

interface SocketData {
  sub: string;
  /** Epoch ms of the current disconnect deadline (`exp` + grace). */
  deadline: number;
  rate: { windowStart: number; count: number };
}
type WbSocket = Socket<never, never, never, SocketData>;

/**
 * Socket.IO gateway on the API's HTTP server (supabase-reduction design §10; S8). WebSocket-only at `/v1/realtime`
 * (CORS origins come from `RealtimeIoAdapter`).
 *
 * - **Handshake.** `auth.token` goes through `AccessTokenVerifier.verifyAccessToken`; any failure ends the connection
 *   with `connect_error` `unauthenticated`. A user may hold at most 100 sockets. Every socket joins `user:<sub>`.
 * - **Events.** `subscribe {topic}` (ack `{ok:true}` or `{ok:false, code}`), `unsubscribe {topic}`, `auth:refresh {token}`.
 *   Every subscribe re-checks access through `RealtimeAccess`; an unknown or malformed topic gets the same answer as a
 *   missing one (`not_found`).
 * - **Expiry.** The deadline is the token's `exp` plus 30 s; `auth:refresh` moves it, and a socket past it is sent
 *   `token_expired` and disconnected.
 * - **Limits.** 200 rooms per socket; 20 subscribes per second per socket (fixed one-second window).
 * - **Scale-out.** With `REDIS_URL` the Redis adapter is installed, so emits and `fetchSockets` span processes.
 *
 */
@WebSocketGateway({ path: '/v1/realtime', transports: ['websocket'] })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  readonly #logger = new Logger(RealtimeGateway.name);
  readonly #timers = new Map<string, NodeJS.Timeout>();
  /** Sockets of a user admitted by this process (reserved synchronously in the handshake, so parallel handshakes cannot overshoot). */
  readonly #local = new Map<string, number>();
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  @WebSocketServer() server!: Server;

  constructor(
    private readonly verifier: AccessTokenVerifier,
    private readonly access: RealtimeAccess,
    private readonly redis: RealtimeRedis,
  ) {}

  afterInit(server: Server): void {
    if (this.redis.connections) server.adapter(createAdapter(this.redis.connections.pub, this.redis.connections.sub));
    this.access.attach(server);
    server.use((socket, next) => {
      void this.authenticate(socket as WbSocket).then(
        () => next(),
        (err: Error) => next(err),
      );
    });
  }

  /** Handshake middleware: verifies `auth.token`, enforces the per-user socket cap, and stores `sub` and the deadline. */
  async authenticate(socket: WbSocket): Promise<void> {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== 'string' || token === '') throw new Error('unauthenticated');
    let verified: { sub: string; exp: number | null };
    try {
      verified = await this.verifier.verifyAccessToken(token);
    } catch {
      throw new Error('unauthenticated');
    }
    if (verified.exp === null) throw new Error('unauthenticated');
    const sub = verified.sub.toLowerCase();
    // Reserve a local slot before any await: the cap holds for parallel handshakes. The cluster-wide count (other
    // processes, through the adapter) is a second guard; it counts only sockets already joined, hence the local slot.
    const reserved = (this.#local.get(sub) ?? 0) + 1;
    if (reserved > MAX_SOCKETS_PER_USER) throw new Error('too_many_connections');
    this.#local.set(sub, reserved);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const n = (this.#local.get(sub) ?? 1) - 1;
      if (n <= 0) {
        this.#local.delete(sub);
        this.#buckets.delete(sub);
      } else this.#local.set(sub, n);
    };
    // A client that closes during the handshake never gets a socket 'disconnect' (Socket.IO only fires it for connected
    // sockets), so the engine.io connection's 'close' releases the slot too.
    socket.once('disconnect', release);
    socket.conn.once('close', release);
    try {
      const existing = await this.server.in(`user:${sub}`).fetchSockets();
      if (socket.conn.readyState !== 'open') throw new Error('unauthenticated');
      if (existing.length >= MAX_SOCKETS_PER_USER) throw new Error('too_many_connections');
    } catch (err) {
      release();
      throw err;
    }
    socket.data.sub = sub;
    socket.data.deadline = verified.exp * 1000 + TOKEN_GRACE_MS;
    socket.data.rate = { windowStart: 0, count: 0 };
  }

  /** Sockets of `sub` currently admitted or mid-handshake in this process (diagnostics and tests). */
  localSlots(sub: string): number {
    return this.#local.get(sub.toLowerCase()) ?? 0;
  }

  handleConnection(socket: WbSocket): void {
    void socket.join(`user:${socket.data.sub}`);
    this.#armDeadline(socket);
  }

  handleDisconnect(socket: WbSocket): void {
    const t = this.#timers.get(socket.id);
    if (t) clearTimeout(t);
    this.#timers.delete(socket.id);
  }

  onModuleDestroy(): void {
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
  }

  #armDeadline(socket: WbSocket): void {
    const old = this.#timers.get(socket.id);
    if (old) clearTimeout(old);
    const delay = socket.data.deadline - Date.now();
    const expire = (): void => {
      this.#timers.delete(socket.id);
      (socket as unknown as Socket).emit('token_expired');
      socket.disconnect(true);
    };
    if (delay <= 0) return expire();
    this.#timers.set(socket.id, setTimeout(expire, Math.min(delay, MAX_TIMER_MS)).unref());
  }

  @SubscribeMessage('subscribe')
  async onSubscribe(@ConnectedSocket() socket: WbSocket, @MessageBody() body: unknown): Promise<SubscribeAck> {
    const rate = socket.data.rate;
    const now = Date.now();
    if (now - rate.windowStart >= 1000) {
      rate.windowStart = now;
      rate.count = 0;
    }
    if (++rate.count > MAX_SUBSCRIBES_PER_SECOND || !this.#takeUserToken(socket.data.sub, now)) return { ok: false, code: 'rate_limited' };
    if (now > socket.data.deadline) return { ok: false, code: 'forbidden' };

    const parsed = parseTopic((body as { topic?: unknown } | null | undefined)?.topic);
    if (!parsed) return { ok: false, code: 'not_found' };
    const generation = this.access.generation(socket.data.sub);
    try {
      const verdict = await this.access.check(socket.data.sub, parsed);
      if (verdict !== 'ok') return { ok: false, code: verdict };
    } catch (err) {
      this.#logger.warn({ topic: parsed.topic, err: (err as Error)?.message }, 'realtime access check failed; denied');
      return { ok: false, code: 'forbidden' };
    }
    // Everything from here to the join is synchronous, so none of it can go stale before the room is joined.
    if (!socket.connected) return { ok: false, code: 'forbidden' };
    if (Date.now() > socket.data.deadline) return { ok: false, code: 'forbidden' };
    // A recheck or disconnectUser ran while the check was in flight: its verdict may predate the change.
    if (this.access.generation(socket.data.sub) !== generation) return { ok: false, code: 'forbidden' };
    if (!socket.rooms.has(parsed.topic)) {
      // `user:<sub>` and the socket's own id room are not subscriptions
      if (socket.rooms.size - 2 >= MAX_ROOMS_PER_SOCKET) return { ok: false, code: 'limit_exceeded' };
      await socket.join(parsed.topic);
    }
    return { ok: true };
  }

  /** Per-user token bucket (this process only; sockets of one user on another process have their own). */
  #takeUserToken(sub: string, now: number): boolean {
    const b = this.#buckets.get(sub) ?? { tokens: USER_SUBSCRIBE_BURST, at: now };
    b.tokens = Math.min(USER_SUBSCRIBE_BURST, b.tokens + ((now - b.at) / 1000) * USER_SUBSCRIBE_REFILL_PER_SECOND);
    b.at = now;
    this.#buckets.set(sub, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  @SubscribeMessage('unsubscribe')
  async onUnsubscribe(@ConnectedSocket() socket: WbSocket, @MessageBody() body: unknown): Promise<{ ok: true }> {
    const parsed = parseTopic((body as { topic?: unknown } | null | undefined)?.topic);
    // The user's own room is the revocation handle; it cannot be left.
    if (parsed && parsed.topic !== `user:${socket.data.sub}`) await socket.leave(parsed.topic);
    return { ok: true };
  }

  @SubscribeMessage('auth:refresh')
  async onRefresh(@ConnectedSocket() socket: WbSocket, @MessageBody() body: unknown): Promise<RefreshAck> {
    const token = (body as { token?: unknown } | null | undefined)?.token;
    if (typeof token !== 'string' || token === '') return { ok: false, code: 'unauthenticated' };
    let verified: { sub: string; exp: number | null };
    try {
      verified = await this.verifier.verifyAccessToken(token);
    } catch {
      return { ok: false, code: 'unauthenticated' };
    }
    if (verified.exp === null) return { ok: false, code: 'unauthenticated' };
    if (verified.sub.toLowerCase() !== socket.data.sub) return { ok: false, code: 'forbidden' };
    if (!socket.connected) return { ok: false, code: 'forbidden' };
    socket.data.deadline = verified.exp * 1000 + TOKEN_GRACE_MS;
    this.#armDeadline(socket);
    return { ok: true };
  }
}
