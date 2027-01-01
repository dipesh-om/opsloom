import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { Inject, Injectable, Logger, type OnModuleInit, Provider } from '@nestjs/common';
import { type HostChallengeDTO, normalizeHost } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import { MemBuckets } from '../../common/http/mem-buckets';
import { RateLimitService } from '../ratelimit/ratelimit.service';
import { systemContext, type TenantContext } from '../../common/request-context';
import { SystemSchedulers } from '../jobs/system-schedulers';
import { AuditService } from './audit.service';
import { platformHostDenied } from './branding-host';

/** Resolves the TXT strings of a name (each record's chunks joined). Replaced in tests. */
export interface HostTxtResolver {
  txt(name: string): Promise<string[]>;
}
export const HOST_TXT_RESOLVER = Symbol('HOST_TXT_RESOLVER');

const MAX_RECORDS = 20;
const MAX_RECORD_BYTES = 512;
const RECORD_PREFIX = '_wb-verify.';

/** One TXT query through the system resolvers: 3 s timeout, one try. NXDOMAIN, no data and timeouts are an empty answer. */
export const systemTxtResolver: Provider = {
  provide: HOST_TXT_RESOLVER,
  useFactory: (): HostTxtResolver => {
    const r = new Resolver({ timeout: 3000, tries: 1 });
    return {
      txt: async (name) => {
        try {
          return (await r.resolveTxt(name)).slice(0, MAX_RECORDS).map((chunks) => chunks.join('').slice(0, MAX_RECORD_BYTES));
        } catch {
          return [];
        }
      },
    };
  },
};

/** Constant-time compare of two strings by their UTF-8 bytes (`timingSafeEqual` throws on unequal byte lengths, which differ from string lengths for non-ASCII). */
export const equal = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A verified host is re-checked at most this often, and unverified after this many checks in a row that find no record (>= 12 h). */
export const HOST_RECHECK_EVERY = '6 hours';
export const HOST_MISS_LIMIT = 3;
/** Hosts looked at per tick (every 10 minutes). */
export const HOST_TICK_BATCH = 50;
/** A tick of at least this many hosts that ALL miss is read as a resolver outage: no miss is counted. */
export const HOST_OUTAGE_MIN = 5;

export type HostCheck = { workspaceId: string; host: string; outcome: 'found' | 'missing' | 'release'; status: string; misses: number };

/** Process-wide TXT queries per minute (all workspaces): bounds the DNS traffic one deployment can be made to send. */
export const HOST_DNS_GLOBAL_PER_MINUTE = 120;

/**
 * Custom login host verification (CE-A2, docs/architecture/design/ce-a2-host-verification.md): a DNS TXT proof at
 * `_wb-verify.<host>`. Only `verify` sets `workspaces.branding_host_verified`. No fetches: one TXT query for a name built
 * from a validated host.
 */
@Injectable()
export class BrandingHostService implements OnModuleInit {
  readonly #logger = new Logger('HostReverify');
  /** Replaced in tests. */
  globalDns = new MemBuckets(HOST_DNS_GLOBAL_PER_MINUTE, () => Date.now(), 1);

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
    @Inject(HOST_TXT_RESOLVER) private readonly resolver: HostTxtResolver,
    @Inject(ENV) private readonly env: Env,
    private readonly schedulers: SystemSchedulers,
  ) {}

  onModuleInit(): void {
    this.schedulers.registerHandler('wb_host_reverify', async () => void (await this.reverify()));
  }

  /**
   * `GET …/branding/host`: the record to publish. The challenge is made on first read (and re-made after a host change
   * cleared it); a read that finds one never writes. The first read locks the workspace row, so concurrent first reads
   * share one token. A break-glass session (read-only, and the token is a secret of the workspace) is refused.
   */
  async challenge(ctx: TenantContext): Promise<HostChallengeDTO> {
    if (ctx.actor.breakGlass) throw new PlatformError('missing_permission', 'You cannot read the verification record in this session', { permission: 'manage_workspace' });
    return this.db.withTenant(ctx, async (tx) => {
      const find = async (host: string) =>
        (await sql<{ host: string; token: string }>`select host, token from public.workspace_host_challenges where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)).rows.find((r) => r.host === host)?.token;
      let ws = await this.#workspace(tx, ctx.workspaceId);
      if (!ws.host) throw new PlatformError('not_found', 'No login host is set.');
      let token = await find(ws.host);
      if (!token) {
        ws = await this.#workspace(tx, ctx.workspaceId, true); // serializes first reads and host changes
        if (!ws.host) throw new PlatformError('not_found', 'No login host is set.');
        token = await find(ws.host);
        if (!token) {
          token = randomBytes(32).toString('base64url');
          await sql`
            insert into public.workspace_host_challenges (workspace_id, host, token) values (${ctx.workspaceId}::uuid, ${ws.host}, ${token})
            on conflict (workspace_id) do update set host = excluded.host, token = excluded.token, created_at = now()`.execute(tx);
        }
      }
      return { host: ws.host, verified: ws.verified, recordName: RECORD_PREFIX + ws.host, recordValue: `wb-verify=${token}` };
    });
  }

  /** `POST …/branding/host/verify`: 200 `HostChallengeDTO` verified; `host_unverified` when the record is not (yet) there. */
  async verify(ctx: TenantContext): Promise<HostChallengeDTO> {
    const take = await this.limits.take(ctx.workspaceId, 'host-verify', { capacity: 5, refillPerMinute: 5 });
    if (!take.allowed) throw new PlatformError('rate_limited', 'Too many verification attempts.', { retryAfterSeconds: take.retryAfterSeconds });
    const current = await this.challenge(ctx);
    if (current.verified) return current;
    if (platformHostDenied(current.host, [this.env.BUILDER_URL, this.env.OPS_URL, this.env.ADMIN_URL, this.env.PLATFORM_PUBLIC_URL, this.env.STORAGE_PUBLIC_URL])) {
      throw new PlatformError('validation_failed', 'That host belongs to the platform.', { fields: [{ path: ['settings', 'branding', 'host'], message: 'Not available as a login host' }] });
    }
    const wait = this.globalDns.take('dns');
    if (wait !== null) throw new PlatformError('rate_limited', 'Too many verification attempts.', { retryAfterSeconds: wait });
    // outside any transaction; a resolver that throws (timeout, SERVFAIL) is a miss, never a 500
    const found = await this.resolver.txt(current.recordName).catch((): string[] => []);
    if (!found.some((v) => equal(v.trim(), current.recordValue))) {
      throw new PlatformError('host_unverified', 'The verification record was not found.', { recordName: current.recordName });
    }
    return this.db.withTenant(ctx, async (tx) => {
      const ws = await this.#workspace(tx, ctx.workspaceId, true);
      if (ws.host !== current.host) throw new PlatformError('conflict', 'The login host changed while verifying; read the record again.');
      try {
        await sql`update public.workspaces set branding_host_verified = true, branding_host_misses = 0, branding_host_checked_at = now() where id = ${ctx.workspaceId}::uuid`.execute(tx);
      } catch (e) {
        if (isPgError(e) && e.code === '23505' && e.constraint === 'workspaces_branding_host_key') throw new PlatformError('host_taken', 'That login host is already verified by another workspace.');
        throw e;
      }
      await this.audit.write(tx, ctx, { action: 'workspace.branding_host_verified', targetType: 'workspace', targetId: ctx.workspaceId, data: { host: current.host } });
      return { ...current, verified: true };
    });
  }

  /**
   * `wb_host_reverify` tick (CE-L4): re-checks the TXT proof of verified hosts that are due. A host whose proof is missing
   * on HOST_MISS_LIMIT checks in a row is unverified (`workspace.branding_host_unverified`); a verified host of a suspended or
   * deleting workspace is released (`workspace.branding_host_released`) so it does not block others. The token is kept, so
   * the workspace verifies again with one click once the record is back. DNS runs outside any transaction; each outcome is
   * applied in its own workspace transaction, fenced on the host being unchanged and still verified.
   */
  async reverify(): Promise<{ checked: number; unverified: number; released: number }> {
    const due = await this.db.withQueue('host-reverify', async (tx) => {
      const r = await sql<{ workspace_id: string; host: string; status: string; token: string | null; misses: number }>`
        select workspace_id::text, host, status, token, misses from private.host_reverify_candidates(${HOST_TICK_BATCH}::int, ${HOST_RECHECK_EVERY}::interval)`.execute(tx);
      return r.rows;
    });
    const checks: HostCheck[] = [];
    for (const c of due) {
      if (c.status !== 'active') {
        checks.push({ workspaceId: c.workspace_id, host: c.host, outcome: 'release', status: c.status, misses: c.misses });
        continue;
      }
      if (this.globalDns.take('dns') !== null) break; // the rest goes next tick
      const found = c.token ? await this.resolver.txt(RECORD_PREFIX + c.host).catch((): string[] => []) : [];
      const ok = c.token !== null && found.some((v) => equal(v.trim(), `wb-verify=${c.token}`));
      checks.push({ workspaceId: c.workspace_id, host: c.host, outcome: ok ? 'found' : 'missing', status: c.status, misses: c.misses });
    }
    const dns = checks.filter((c) => c.outcome !== 'release');
    const outage = dns.length >= HOST_OUTAGE_MIN && dns.every((c) => c.outcome === 'missing');
    if (outage) this.#logger.warn(`${dns.length} hosts all missing their record in one tick: treated as a resolver outage, no miss counted`);
    let unverified = 0;
    let released = 0;
    for (const c of checks) {
      if (outage && c.outcome === 'missing') continue;
      const res = await this.#apply(c).catch((e: unknown) => {
        this.#logger.error(`host re-verify ${c.workspaceId}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      if (res === 'unverified') unverified++;
      else if (res === 'released') released++;
    }
    return { checked: checks.length, unverified, released };
  }

  async #apply(c: HostCheck): Promise<'kept' | 'unverified' | 'released' | null> {
    const ctx = systemContext(c.workspaceId, 'host-reverify');
    return this.db.withWorker(c.workspaceId, 'host-reverify', async (tx) => {
      const ws = await this.#workspace(tx, c.workspaceId, true);
      if (!ws.verified || ws.host !== c.host) return null; // changed or unverified since the candidate list
      // read under the row lock: a second process that checked this host a moment ago already counted it
      const cur = (await sql<{ misses: number; fresh: boolean }>`
        select branding_host_misses as misses, coalesce(branding_host_checked_at > now() - interval '1 minute', false) as fresh from public.workspaces where id = ${c.workspaceId}::uuid`.execute(tx)).rows[0];
      if (c.outcome !== 'release' && cur?.fresh) return null;
      if (c.outcome === 'found') {
        await sql`update public.workspaces set branding_host_checked_at = now(), branding_host_misses = 0 where id = ${c.workspaceId}::uuid`.execute(tx);
        return 'kept';
      }
      if (c.outcome === 'release') {
        await sql`update public.workspaces set branding_host_verified = false, branding_host_misses = 0, branding_host_checked_at = now() where id = ${c.workspaceId}::uuid`.execute(tx);
        await this.audit.write(tx, ctx, { action: 'workspace.branding_host_released', targetType: 'workspace', targetId: c.workspaceId, data: { host: c.host, status: c.status } });
        return 'released';
      }
      const misses = (cur?.misses ?? c.misses) + 1;
      if (misses < HOST_MISS_LIMIT) {
        await sql`update public.workspaces set branding_host_checked_at = now(), branding_host_misses = ${misses} where id = ${c.workspaceId}::uuid`.execute(tx);
        return 'kept';
      }
      await sql`update public.workspaces set branding_host_verified = false, branding_host_misses = 0, branding_host_checked_at = now() where id = ${c.workspaceId}::uuid`.execute(tx);
      await this.audit.write(tx, ctx, { action: 'workspace.branding_host_unverified', targetType: 'workspace', targetId: c.workspaceId, data: { host: c.host, misses } });
      return 'unverified';
    });
  }

  async #workspace(tx: Parameters<Parameters<DbService['withTenant']>[1]>[0], id: string, lock = false): Promise<{ host: string | null; verified: boolean }> {
    const r = await sql<{ host: string | null; verified: boolean }>`
      select settings #>> '{branding,host}' as host, branding_host_verified as verified
      from public.workspaces where id = ${id}::uuid ${lock ? sql`for update` : sql``}`.execute(tx);
    const row = r.rows[0];
    if (!row) throw new PlatformError('not_found', 'Not found');
    return { host: row.host ? normalizeHost(row.host) : null, verified: row.verified };
  }
}
