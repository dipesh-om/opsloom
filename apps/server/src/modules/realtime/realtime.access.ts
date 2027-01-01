import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Server } from 'socket.io';
import { PlatformError } from '../../common/errors';
import { tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { AccessService } from '../access/access.service';
import { type ParsedTopic, parseTopic } from './realtime-topic';

export type TopicVerdict = 'ok' | 'forbidden' | 'not_found';

/** How often every live room is re-checked (safety net behind the event-driven `recheck`). */
export const SWEEP_INTERVAL_MS = 5 * 60_000;
/** How long a `check` verdict (allow or deny) is reused; shields the DB from subscribe storms. Recheck and sweep bypass it. */
export const VERDICT_TTL_MS = 5_000;
const VERDICT_CACHE_MAX = 10_000;

/**
 * Who may be in which room (supabase-reduction design §10.4), the replacement for `private.realtime_topic_allowed`:
 *
 * | Topic | Check |
 * | --- | --- |
 * | `user:<id>` | `id === sub` |
 * | `ws:<ws>:runs`, `ws:<ws>:inflow` | active member of `ws` |
 * | `ws:<ws>:table:<t>` | active member and effective read (`view`) on table `t` (`AccessService.accessFor`) |
 *
 * `check` is used on every subscribe (with a 5 s verdict cache). `recheck(ws, userIds?)` re-runs it for already-joined rooms (callers invoke it after
 * a membership, role or table-permission change commits), removes rooms no longer allowed and emits
 * `subscription_revoked {topic}`; a 5-minute sweep does the same for every room. `disconnectUser` is the sign-out and
 * session-revocation hook. The Socket.IO server is attached by the gateway (`attach`); sockets of other processes are
 * reached through the adapter (`fetchSockets`).
 */
@Injectable()
export class RealtimeAccess implements OnModuleInit, OnModuleDestroy {
  readonly #logger = new Logger(RealtimeAccess.name);
  #io: Server | null = null;
  #sweep: NodeJS.Timeout | null = null;
  #sweeping = false;
  readonly #verdicts = new Map<string, { verdict: TopicVerdict; at: number }>();
  /** Bumped by recheck and disconnectUser (this process only): a subscribe whose check straddles a bump must not join. */
  #epoch = 0;
  readonly #generations = new Map<string, number>();

  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
  ) {}

  attach(io: Server): void {
    this.#io = io;
  }

  onModuleInit(): void {
    this.#sweep = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS).unref();
  }

  onModuleDestroy(): void {
    if (this.#sweep) clearInterval(this.#sweep);
    this.#sweep = null;
  }

  // The generation and the verdict cache are per process. A revocation handled by another process is picked up here
  // within VERDICT_TTL_MS (cache expiry) and, for already-joined rooms, by the next sweep.
  /** Revocation generation of `sub` in this process; compare before a check and again before joining the room. */
  generation(sub: string): number {
    return this.#epoch + (this.#generations.get(sub.toLowerCase()) ?? 0);
  }

  #bump(userIds?: readonly string[]): void {
    this.#verdicts.clear();
    if (!userIds) {
      this.#epoch++;
      return;
    }
    for (const u of userIds) this.#generations.set(u.toLowerCase(), (this.#generations.get(u.toLowerCase()) ?? 0) + 1);
  }

  /**
   * The decision for `sub` joining `topic`, cached for `VERDICT_TTL_MS` (allow and deny alike; errors never).
   * Throws only on infrastructure failure (callers deny and log).
   */
  async check(sub: string, parsed: ParsedTopic): Promise<TopicVerdict> {
    const key = `${sub}|${parsed.topic}`;
    const now = Date.now();
    const hit = this.#verdicts.get(key);
    if (hit && now - hit.at < VERDICT_TTL_MS) return hit.verdict;
    const gen = this.generation(sub);
    const verdict = await this.#decide(sub, parsed);
    // A recheck/disconnectUser during the decision means the verdict may predate the change: return it, do not cache it.
    if (this.generation(sub) !== gen) return verdict;
    if (this.#verdicts.size >= VERDICT_CACHE_MAX) {
      for (const [k, v] of this.#verdicts) if (now - v.at >= VERDICT_TTL_MS) this.#verdicts.delete(k);
      if (this.#verdicts.size >= VERDICT_CACHE_MAX) this.#verdicts.clear();
    }
    this.#verdicts.set(key, { verdict, at: now });
    return verdict;
  }

  /** The uncached decision (used directly by recheck and sweep). */
  async #decide(sub: string, parsed: ParsedTopic): Promise<TopicVerdict> {
    if (parsed.kind === 'user') return parsed.userId === sub ? 'ok' : 'forbidden';
    if (!(await this.isActiveMember(parsed.ws, sub))) return 'forbidden';
    if (parsed.kind !== 'table') return 'ok';
    try {
      const resolved = await this.access.accessFor(parsed.ws, { userId: sub }, parsed.tableId);
      return resolved.actions.includes('view') ? 'ok' : 'forbidden';
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') return 'not_found';
      throw err;
    }
  }

  /** Active membership of `sub` in an active workspace `ws` (a suspended member, or a member of a suspended workspace, is not a member here). */
  async isActiveMember(ws: string, sub: string): Promise<boolean> {
    const requestId = tryGetRequestContext()?.requestId ?? randomUUID();
    return this.db.withWorker(ws, requestId, async (tx) => {
      const r = await sql<{ status: string }>`
        select m.status from public.workspace_members m
        join public.workspaces w on w.id = m.workspace_id and w.status = 'active'
        where m.workspace_id = ${ws}::uuid and m.user_id = ${sub}::uuid`.execute(tx);
      return r.rows[0]?.status === 'active';
    });
  }

  /**
   * Re-checks the `ws:<ws>:*` rooms of `userIds` (default: every connected user) and revokes the ones no longer
   * allowed. A check that fails for infrastructure reasons never revokes (logged, retried by the next sweep).
   */
  async recheck(ws: string, userIds?: readonly string[]): Promise<void> {
    this.#bump(userIds);
    const io = this.#io;
    if (!io) return;
    const prefix = `ws:${ws.toLowerCase()}:`;
    const sockets = userIds
      ? (await Promise.all(userIds.map((u) => io.in(`user:${u.toLowerCase()}`).fetchSockets()))).flat()
      : await io.fetchSockets();
    await this.#revokeDisallowed(sockets, (room) => room.startsWith(prefix));
  }

  /** Re-checks every room of every connected socket. Overlapping runs are skipped. */
  async sweep(): Promise<void> {
    const io = this.#io;
    if (!io || this.#sweeping) return;
    this.#sweeping = true;
    try {
      await this.#revokeDisallowed(await io.fetchSockets(), (room) => room.startsWith('ws:'));
    } catch (err) {
      this.#logger.warn({ err: (err as Error)?.message }, 'realtime sweep failed');
    } finally {
      this.#sweeping = false;
    }
  }

  async #revokeDisallowed(sockets: Awaited<ReturnType<Server['fetchSockets']>>, pick: (room: string) => boolean): Promise<void> {
    const verdicts = new Map<string, Promise<TopicVerdict | null>>();
    const verdictFor = (sub: string, parsed: ParsedTopic): Promise<TopicVerdict | null> => {
      const key = `${sub}|${parsed.topic}`;
      let v = verdicts.get(key);
      if (!v) {
        v = this.#decide(sub, parsed).catch((err: unknown) => {
          this.#logger.warn({ topic: parsed.topic, err: (err as Error)?.message }, 'realtime recheck failed; room kept');
          return null;
        });
        verdicts.set(key, v);
      }
      return v;
    };
    for (const s of sockets) {
      const sub = (s.data as { sub?: unknown }).sub;
      if (typeof sub !== 'string') continue;
      for (const room of s.rooms) {
        if (!pick(room)) continue;
        const parsed = parseTopic(room);
        const verdict = parsed ? await verdictFor(sub, parsed) : 'not_found';
        if (verdict === null || verdict === 'ok') continue;
        s.leave(room);
        s.emit('subscription_revoked', { topic: room });
      }
    }
  }

  /** Sign-out / session revocation: drops every socket of the user, on every process. */
  async disconnectUser(userId: string): Promise<void> {
    this.#bump([userId]);
    this.#io?.in(`user:${userId.toLowerCase()}`).disconnectSockets(true);
  }
}
