import { Injectable } from '@nestjs/common';
import type { RevokeOtherSessionsResult, SecurityEventDTO, SecurityEventKind, SecurityStatusDTO, UserSessionDTO } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { IdentityService } from './identity.service';
import { mfaRequiredByPolicy } from './mfa-policy';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SECURITY_EVENTS_LIMIT = 50;
/** At most this many `mfa_failed` rows appear in the view (the newest), so a burst of them cannot flush the other events. */
export const SECURITY_EVENTS_FAILED_LIMIT = 10;

interface Caller {
  userId: string;
  aal: 'aal1' | 'aal2';
  /** The session this request's token came from; absent on a token minted before `sid` existed. */
  sid?: string;
  ip?: string | null;
  userAgent?: string | null;
}

const iso = (d: Date | string): string => new Date(d).toISOString();

/**
 * SP1-01: the signed-in user's own security surface. Enrolment, the code step at sign-in and recovery codes are Better Auth's
 * routes (`/v1/auth/two-factor/*`); this adds what a UI also needs and Better Auth does not give safely: a session list without
 * tokens, revoke by id, a status read and the user's security trail. Everything is scoped to the caller's own user id.
 */
@Injectable()
export class SecurityService {
  constructor(private readonly identity: IdentityService) {}

  async #twoFactorOn(userId: string): Promise<boolean> {
    const r = await (await this.identity.pool()).query<{ on: boolean }>('select two_factor_enabled as on from identity.users where id = $1', [userId]);
    return r.rows[0]?.on === true;
  }

  async #event(c: Caller, kind: SecurityEventKind, sessionId: string | null): Promise<void> {
    await (await this.identity.pool()).query(
      'insert into identity.security_events (user_id, kind, session_id, ip_address, user_agent) values ($1, $2, $3, $4, $5)',
      [c.userId, kind, sessionId, c.ip?.slice(0, 64) ?? null, c.userAgent?.slice(0, 300) ?? null],
    );
  }

  /** Changing which sessions exist is a security change: an enrolled user needs a session that passed the second factor (as for the factor itself). */
  async #requireStrong(c: Caller): Promise<void> {
    if (c.aal !== 'aal2' && (await this.#twoFactorOn(c.userId))) throw new PlatformError('mfa_required', 'A second factor is required to change your sessions.');
  }

  async status(c: Caller): Promise<SecurityStatusDTO> {
    const pool = await this.identity.pool();
    const [user, sessions, byPolicy] = await Promise.all([
      pool.query<{ on: boolean }>('select two_factor_enabled as on from identity.users where id = $1', [c.userId]),
      pool.query<{ n: number }>('select count(*)::int as n from identity.sessions where user_id = $1 and expires_at > now()', [c.userId]),
      mfaRequiredByPolicy(pool, this.identity.config ?? {}, c.userId),
    ]);
    const on = user.rows[0]?.on === true;
    let left = 0;
    if (on) {
      // the count only: the plugin's server-side read decrypts the list, and the codes themselves leave this method never
      const r = (await (await this.identity.auth()).api.viewBackupCodes({ body: { userId: c.userId } }).catch(() => null)) as { backupCodes?: unknown } | null;
      left = Array.isArray(r?.backupCodes) ? r.backupCodes.length : 0;
    }
    return { twoFactorEnabled: on, aal: c.aal, recoveryCodesLeft: left, sessionCount: sessions.rows[0]?.n ?? 0, mfaRequiredByPolicy: byPolicy };
  }

  async sessions(c: Caller): Promise<UserSessionDTO[]> {
    const r = await (await this.identity.pool()).query<{ id: string; aal2: boolean; ip_address: string | null; user_agent: string | null; created_at: Date; updated_at: Date; expires_at: Date }>(
      'select id, aal2, ip_address, user_agent, created_at, updated_at, expires_at from identity.sessions where user_id = $1 and expires_at > now() order by updated_at desc, id',
      [c.userId],
    );
    return r.rows.map((s) => ({
      id: s.id,
      current: s.id === c.sid,
      aal2: s.aal2,
      ipAddress: s.ip_address,
      userAgent: s.user_agent,
      createdAt: iso(s.created_at),
      lastSeenAt: iso(s.updated_at),
      expiresAt: iso(s.expires_at),
    }));
  }

  async revoke(c: Caller, sessionId: string): Promise<void> {
    if (!UUID_RE.test(sessionId)) throw new PlatformError('not_found', 'Session not found');
    await this.#requireStrong(c);
    const r = await (await this.identity.pool()).query('delete from identity.sessions where id = $1 and user_id = $2', [sessionId, c.userId]);
    if (r.rowCount === 0) throw new PlatformError('not_found', 'Session not found');
    this.identity.forgetSessions([sessionId]);
    await this.#event(c, 'session_revoked', sessionId);
  }

  async revokeOthers(c: Caller): Promise<RevokeOtherSessionsResult> {
    if (!c.sid) throw new PlatformError('validation_failed', 'Sign in again to revoke your other sessions.');
    await this.#requireStrong(c);
    const r = await (await this.identity.pool()).query<{ id: string }>('delete from identity.sessions where user_id = $1 and id <> $2 returning id', [c.userId, c.sid]);
    this.identity.forgetSessions(r.rows.map((x) => x.id));
    if (r.rows.length > 0) await this.#event(c, 'other_sessions_revoked', c.sid);
    return { revoked: r.rows.length };
  }

  async events(c: Caller): Promise<SecurityEventDTO[]> {
    const r = await (await this.identity.pool()).query<{ id: string; kind: SecurityEventKind; session_id: string | null; ip_address: string | null; user_agent: string | null; created_at: Date }>(
      // HYG-F3: failed second-factor attempts are the one kind anyone can generate, so the view keeps only the newest few of them;
      // without that a burst pushes every older event out of the last-50 window (until the held retention job purges rows).
      `select id, kind, session_id, ip_address, user_agent, created_at from (
         select e.*, row_number() over (partition by (kind = 'mfa_failed') order by created_at desc, id desc) as rn
           from identity.security_events e where user_id = $1
       ) t where kind <> 'mfa_failed' or rn <= $3
       order by created_at desc, id desc limit $2`,
      [c.userId, SECURITY_EVENTS_LIMIT, SECURITY_EVENTS_FAILED_LIMIT],
    );
    return r.rows.map((e) => ({ id: e.id, kind: e.kind, sessionId: e.session_id, ipAddress: e.ip_address, userAgent: e.user_agent, createdAt: iso(e.created_at) }));
  }
}
