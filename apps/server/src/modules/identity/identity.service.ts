import { Inject, Injectable, Logger, Optional, type OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import type { toNodeHandler } from 'better-auth/node';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { buildAuth, type IdentityAuth, type IdentityRuntime, resetLinkSink } from './auth';
import { CHANNEL_SENDER, type ChannelSender } from '../integrations/channels/sender.port';
import { identityConfig, type IdentityConfig } from './identity.config';
import { IdentityMailer } from './identity.mailer';

/** A live session is re-read at most this often per session; a revoke on this instance clears it at once (another instance sees it within this). */
export const SESSION_ALIVE_TTL_MS = 5_000;

export type NodeHandler = ReturnType<typeof toNodeHandler>;

export interface PublicJwks {
  keys: (Record<string, unknown> & { kid: string; alg: string })[];
}

/**
 * Owner of the Better Auth instance (spec 9.1). No pool is opened until first use: the instance is
 * built lazily.
 */
@Injectable()
export class IdentityService implements OnModuleDestroy {
  readonly #log = new Logger(IdentityService.name);
  readonly #cfg: IdentityConfig | null;
  #runtime?: Promise<IdentityRuntime>;
  #handler?: NodeHandler;
  readonly #alive = new Map<string, number>();

  constructor(
    @Inject(ENV) env: Env,
    @Optional() @Inject(CHANNEL_SENDER) private readonly sender: ChannelSender | null = null,
  ) {
    this.#cfg = identityConfig(env);
  }

  get enabled(): boolean {
    return this.#cfg !== null;
  }

  get config(): IdentityConfig | null {
    return this.#cfg;
  }

  #runtimeOrThrow(): Promise<IdentityRuntime> {
    const cfg = this.#cfg;
    if (!cfg) throw new Error('identity is not configured (BETTER_AUTH_SECRET, AUTH_DB_URL)');
    this.#runtime ??= buildAuth(cfg, cfg.smtpUrl && cfg.mailFrom ? IdentityMailer.fromUrl(cfg.smtpUrl, cfg.mailFrom, cfg.smtpRequireTls) : null, this.sender, (sids) => this.forgetSessions(sids)).catch((e: unknown) => {
      this.#runtime = undefined;
      throw e;
    });
    return this.#runtime;
  }

  async auth(): Promise<IdentityAuth> {
    return (await this.#runtimeOrThrow()).auth;
  }

  /** The identity database pool (login `wb_auth`): the security surface reads sessions and security events through it. */
  async pool(): Promise<Pool> {
    return (await this.#runtimeOrThrow()).pool;
  }

  /**
   * Whether the session `sid` of user `sub` still exists and has not expired. Cached per session for `SESSION_ALIVE_TTL_MS`
   * (only a live answer is cached). A database error fails closed (401), never a pass.
   */
  async sessionAlive(sid: string, sub: string, now: number = Date.now()): Promise<boolean> {
    const at = this.#alive.get(`${sid}:${sub}`);
    if (at !== undefined && now - at < SESSION_ALIVE_TTL_MS) return true;
    let alive: boolean;
    try {
      const r = await (await this.pool()).query('select 1 from identity.sessions where id = $1 and user_id = $2 and expires_at > now()', [sid, sub]);
      alive = (r.rowCount ?? 0) > 0;
    } catch (e) {
      this.#log.warn(`session check failed (${(e as Error).message})`);
      throw new PlatformError('unauthenticated', 'Session could not be verified');
    }
    if (alive) {
      if (this.#alive.size > 5_000) this.#alive.clear();
      this.#alive.set(`${sid}:${sub}`, now);
    }
    return alive;
  }

  /** Forget the cached answer for revoked sessions (called by whoever deletes them). */
  forgetSessions(sids: string[]): void {
    for (const k of [...this.#alive.keys()]) if (sids.some((sid) => k.startsWith(`${sid}:`))) this.#alive.delete(k);
  }

  /** Node `(req, res)` handler for `/v1/auth/*`. */
  async handler(): Promise<NodeHandler> {
    this.#handler ??= (await import('better-auth/node')).toNodeHandler(await this.auth());
    return this.#handler;
  }

  /**
   * The public keys for verifying tokens (A3). Read-only: unlike Better Auth's `api.getJwks` (which creates
   * the key when the table is empty) this never writes. The key is made at provisioning (`IDENTITY_KEY_INIT`).
   */
  async getVerificationJwks(): Promise<PublicJwks> {
    const rows = await (await this.#runtimeOrThrow()).jwks.getJwks();
    return { keys: rows.map((r) => ({ ...(JSON.parse(r.publicKey) as Record<string, unknown>), kid: r.id, alg: r.alg, use: 'sig' })) };
  }

  /** Server-side magic link (spec 9.5): mails the link; an unknown email gets an account (verified) when it is clicked. */
  async signInMagicLink(email: string, callbackURL: string): Promise<void> {
    await (await this.auth()).api.signInMagicLink({ body: { email, callbackURL }, headers: new Headers() });
  }

  /** Texts `body` to an E.164 number through the channel sender; false when there is no SMS sender or it fails (never throws). The body may hold a secret and is never logged. */
  async sendSms(to: string, body: string, idempotencyKey: string): Promise<boolean> {
    if (!this.sender?.supports('sms')) return false;
    const r = await this.sender.send({ channel: 'sms', to, body, idempotencyKey });
    return r.status === 'sent';
  }

  /** True when mail is configured (SMTP_URL and MAIL_FROM): magic links, verification and reset mails exist. */
  get mailEnabled(): boolean {
    return Boolean(this.#cfg?.smtpUrl && this.#cfg.mailFrom);
  }

  /**
   * A one-time password-reset link for `email`, for an admin to hand over (no mail). `null` when there is no such
   * account or mail is configured (then the user resets by mail). The link is never logged.
   */
  async passwordResetLink(email: string, redirectTo: string): Promise<string | null> {
    if (this.mailEnabled) return null;
    const auth = await this.auth();
    let link: string | null = null;
    await resetLinkSink.run(
      (u) => {
        link = u;
      },
      () => auth.api.requestPasswordReset({ body: { email, redirectTo }, headers: new Headers() }),
    );
    return link;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.#runtime) return;
    try {
      await (await this.#runtime).close();
    } catch (e) {
      this.#log.warn(`close failed (${(e as Error).message})`);
    }
  }
}
