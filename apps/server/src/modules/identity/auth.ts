import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { smsPhone } from '@wb/types';
import { CamelCasePlugin, Kysely, PostgresDialect } from 'kysely';
import { Pool, types, type PoolClient } from 'pg';
import type { IdentityConfig } from './identity.config';
import type { IdentityMailer } from './identity.mailer';
import type { ChannelSender } from '../integrations/channels/sender.types';
import { JwksStore } from './jwks-store';
import { mfaRequiredByPolicy } from './mfa-policy';
import { PhoneOtpStore } from './phone-otp-store';
import { isE164, isPhoneEmail, OTP_EXPIRES_IN_S, OTP_LENGTH, otpMessage, phoneEmail } from './phone';

/** Session (spec 9.7). */
const SESSION_EXPIRES_IN_S = 7 * 24 * 60 * 60;
const SESSION_UPDATE_AGE_S = 24 * 60 * 60;
/** Access token (spec 9.4): 15 minutes, `aud` authenticated, `role` authenticated. */
/** SP1-01h: wrong codes on the session path of verify-totp / verify-backup-code that lock them for the user (the plugin's sign-in lock is 10 / 15 min). */
const SESSION_VERIFY_MAX_FAILURES = 10;
const SESSION_VERIFY_LOCK_MINUTES = 15;
/** SP1-01i: how long a code attempt waits for the user's earlier attempt (a code check takes milliseconds), and the most a held lock can outlive its request. */
const VERIFY_QUEUE_MS = 3_000;
const VERIFY_LOCK_MAX_HOLD_MS = 30_000; // a request cannot outlive this: its queries time out after 5 s on the auth pool
/** Locks held at once; a verification beyond this many (other users in flight) is answered MFA_VERIFY_BUSY, never queued on the auth pool. */
const VERIFY_LOCK_POOL_MAX = 20;
const JWT_EXPIRATION = '15m';
const JWT_AUDIENCE = 'authenticated';
/** Password policy (spec 9.8). scrypt is Better Auth's default hasher. */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
/** Rate limit (spec 9.8): 10 per minute per IP and path, stored in `identity.rate_limits`. */
export const RATE_LIMIT = { window: 60, max: 10 } as const;
/** Magic link (also the invitation link, spec 9.5): valid for an hour. */
export const MAGIC_LINK_EXPIRES_IN_S = 60 * 60;
/** Read paths the server itself calls (from loopback, so they would share one bucket): not rate limited. */
const UNLIMITED_PATHS = ['/get-session', '/token', '/jwks'] as const;
const RATE_LIMITED_PATHS = ['/sign-in/*', '/sign-up/*', '/two-factor/*', '/request-password-reset', '/magic-link/*', '/send-verification-email', '/phone-number/*'] as const;

/**
 * Better Auth 1.7.7 for the platform (spec 9.1). Better Auth is ESM-only; it is loaded with a dynamic `import()` so a
 * server that does not enable identity never loads it.
 *
 * Mapping to migration 0021 (snake_case tables in schema `identity`, found through `wb_auth`'s search_path): Kysely's
 * `CamelCasePlugin` maps every field (`emailVerified` -> `email_verified`, `lastRequest` -> `last_request`, ...) and
 * `modelName` maps the tables (`users`, `sessions`, `accounts`, `verifications`, `rate_limits`, `jwks`). Auto-migrate
 * is not used. `identity.jwks` has no `alg`/`crv` columns, so the `jwt` plugin stores keys through `JwksStore`.
 */
/**
 * Without mail, a reset link is captured instead of sent: `IdentityService.passwordResetLink` runs the request inside
 * this store and hands the url to the admin (shown on screen). Outside it nothing is delivered and nothing is kept.
 */
/**
 * Set by IdentityController around an invite-token sign-up, and around a magic-link verify whose callback carries a pending
 * invitation's token: the invited address. For a sign-up the token proves the signer controls it; for a magic link the
 * emailed one-time token does (the hook below still compares it with the address the link proved).
 */
export const inviteSignUpEmail = new AsyncLocalStorage<string>();
/**
 * Trusted account creation (platform admin, workspace bootstrap): run the creation inside `allowUserCreate`. Anything
 * else that makes a user (a path variant of sign-up, a plugin, a provider) is refused by the create hook.
 */
const trustedUserCreate = new AsyncLocalStorage<true>();
export const allowUserCreate = <T>(fn: () => T): T => trustedUserCreate.run(true, fn);
export const resetLinkSink = new AsyncLocalStorage<(url: string) => void>();

export async function buildAuth(
  cfg: IdentityConfig,
  mailer: IdentityMailer | null,
  sender: ChannelSender | null = null,
  /** Called with the ids of sessions this module ended (so the live-session cache forgets them at once). */
  onSessionsEnded: (sids: string[]) => void = () => undefined,
) {
  const [{ betterAuth }, { APIError, createAuthMiddleware, getSessionFromCtx }, { jwt }, { magicLink }, { twoFactor }, { phoneNumber }] = await Promise.all([
    import('better-auth'),
    import('better-auth/api'),
    import('better-auth/plugins/jwt'),
    import('better-auth/plugins/magic-link'),
    import('better-auth/plugins/two-factor'),
    import('better-auth/plugins/phone-number'),
  ]);
  const log = new Logger('IdentityMailer');
  const mail = (what: string, send: () => Promise<void>, to = ''): void => {
    if (isPhoneEmail(to)) return; // a phone-only account's synthetic address is not a mailbox
    // never awaited by verification and reset (no timing signal on whether an account exists); the url is never logged
    send().catch((e: Error) => log.warn(`${what} mail not sent (${e.message})`));
  };

  const pool = new Pool({
    connectionString: cfg.dbUrl,
    application_name: 'wb-identity',
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // bigint (identity.rate_limits.last_request) as a number: Better Auth compares it with Date.now()
    types: { getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === 20 ? Number : types.getTypeParser(oid, format as 'text'))) as never },
  });
  pool.on('error', (e) => log.warn(`idle client error: ${e.message}`));
  // SP1-01i: the attempt locks live on their own small pool, so a burst of verifications cannot take the connections the auth queries need.
  const lockPool = new Pool({ connectionString: cfg.dbUrl, application_name: 'wb-identity-mfa-lock', max: VERIFY_LOCK_POOL_MAX, connectionTimeoutMillis: 500, idleTimeoutMillis: 30_000 });
  lockPool.on('error', (e) => log.warn(`idle lock client error: ${e.message}`));
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }), plugins: [new CamelCasePlugin()] });
  const jwks = new JwksStore(pool);
  const otps = new PhoneOtpStore(pool, cfg.secret, OTP_EXPIRES_IN_S, OTP_LENGTH);

  /** The user a second-factor request is for: the signed-in session's, else the one the sign-in challenge cookie names. */
  const secondFactorUser = async (ctx: Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]): Promise<string | undefined> => {
    const current = await getSessionFromCtx(ctx);
    if (current?.user.id) return current.user.id;
    const challenge = await ctx.getSignedCookie(ctx.context.createAuthCookie('two_factor').name, ctx.context.secret);
    return challenge ? (await ctx.context.internalAdapter.findVerificationValue(challenge))?.value : undefined;
  };
  /** One row of the caller's own security trail (`identity.security_events`); never throws into the auth flow, never holds a code. */
  const securityEvent = async (ctx: { headers?: Headers | null }, userId: string, kind: string, sessionId: string | null): Promise<void> => {
    try {
      await pool.query(
        'insert into identity.security_events (user_id, kind, session_id, ip_address, user_agent) values ($1, $2, $3, $4, $5)',
        [userId, kind, sessionId, (ctx.headers?.get('x-forwarded-for') ?? '').slice(0, 64) || null, (ctx.headers?.get('user-agent') ?? '').slice(0, 300) || null],
      );
    } catch (e) {
      log.warn(`security event not recorded (${(e as Error).message})`);
    }
  };

  // SP1-01i: both 10-failure locks read a count, check the code, and write the failure afterwards, so attempts in flight together all read
  // the same count and every one is checked. The attempts of one user at verify-totp / verify-backup-code are therefore serialised from the
  // `before` hook to the `after` hook by a session-level advisory lock on a dedicated connection. A waiter holds no connection while it waits.
  const verifyLocks = new WeakMap<object, () => Promise<void>>();
  const busy = (): Error => new APIError('TOO_MANY_REQUESTS', { code: 'MFA_VERIFY_BUSY', message: 'Another verification is in progress. Try again in a moment.' });
  const lockVerify = async (userId: string): Promise<() => Promise<void>> => {
    const key = `mfa-verify:${userId}`;
    const deadline = Date.now() + VERIFY_QUEUE_MS;
    for (;;) {
      let client: PoolClient;
      try {
        client = await lockPool.connect();
      } catch {
        throw busy(); // the lock pool is full (many users verifying at once) or the database is not answering
      }
      let got = false;
      try {
        got = (await client.query<{ ok: boolean }>('select pg_try_advisory_lock(hashtextextended($1, 0)) as ok', [key])).rows[0]?.ok === true;
      } catch (e) {
        client.release(true);
        throw e;
      }
      if (got) {
        let done = false;
        const release = async (): Promise<void> => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try {
            await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key]);
            client.release();
          } catch {
            client.release(true); // closing the connection drops the lock with it
          }
        };
        const timer = setTimeout(() => void release(), VERIFY_LOCK_MAX_HOLD_MS);
        timer.unref();
        return release;
      }
      client.release();
      if (Date.now() >= deadline) throw busy();
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  const auth = betterAuth({
    appName: 'Opsloom',
    basePath: '/v1/auth',
    baseURL: cfg.baseURL,
    secret: cfg.secret,
    trustedOrigins: cfg.trustedOrigins,
    database: { db, type: 'postgres' },
    user: { modelName: 'users' },
    session: {
      modelName: 'sessions',
      expiresIn: SESSION_EXPIRES_IN_S,
      updateAge: SESSION_UPDATE_AGE_S,
      // FF5: true only for a session created by a second-factor verification (see databaseHooks.session below); the access token's
      // `aal` claim is read from it, so a session made any other way (password, magic link) is aal1 even for a user with 2FA on.
      additionalFields: { aal2: { type: 'boolean', required: false, defaultValue: false, input: false } },
    },
    account: { modelName: 'accounts' },
    verification: { modelName: 'verifications' },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN,
      maxPasswordLength: PASSWORD_MAX,
      // No mail (SMTP_URL unset): nothing could deliver the link, so the address is trusted as typed
      requireEmailVerification: mailer !== null,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, url }) => {
        if (mailer) mail('Password reset', () => mailer.sendPasswordReset(user.email, url), user.email);
        else resetLinkSink.getStore()?.(url);
        return Promise.resolve();
      },
    },
    emailVerification: {
      sendOnSignUp: mailer !== null,
      sendOnSignIn: mailer !== null,
      autoSignInAfterVerification: true,
      sendVerificationEmail: ({ user, url }) => {
        if (mailer) mail('Verification', () => mailer.sendVerification(user.email, url), user.email);
        return Promise.resolve();
      },
    },
    rateLimit: {
      enabled: true,
      storage: 'database',
      modelName: 'rate_limits',
      window: RATE_LIMIT.window,
      max: RATE_LIMIT.max,
      customRules: rateLimitRules(),
    },
    advanced: {
      cookiePrefix: 'wb', // cookie `wb.session_token`
      useSecureCookies: cfg.secureCookies,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
      ...(cfg.cookieDomain ? { crossSubDomainCookies: { enabled: true, domain: cfg.cookieDomain } } : {}),
      // Better Auth skips origin/callbackURL validation when NODE_ENV=test unless this is explicit: always on
      disableOriginCheck: false,
      database: { generateId: 'uuid' },
      // x-forwarded-for is rewritten to one trusted value by IdentityController (from `req.ip`, Express trust proxy), so it is read as-is
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
    },
    hooks: {
      // Once a user has two-factor on, changing it needs an aal2 session. Without this, a password-only (aal1) session, which a
      // magic link or a password reset gives whoever controls the mailbox, could disable or re-enrol two-factor and then mint
      // its own aal2 token.
      before: createAuthMiddleware(async (ctx) => {
        // CE-A1. The plugin's other routes are not ours to offer: request-password-reset / reset-password / sign-in/phone-number
        // would let a password be set on a phone account with a code nobody was ever texted (silent guessing), and linking a number
        // to a signed-in account (updatePhoneNumber) is not a feature. All answer 404.
        // SP1-01: the session list and revokes are /v1/me/sessions* (no token in the answer, aal2 for an enrolled user, forgetSessions, a trail
        // entry). The core routes list tokens and skip all of that, so they answer 404.
        if (['/phone-number/request-password-reset', '/phone-number/reset-password', '/sign-in/phone-number', '/list-sessions', '/revoke-session', '/revoke-sessions', '/revoke-other-sessions'].includes(ctx.path)) {
          throw new APIError('NOT_FOUND', { message: 'not_found' });
        }
        if (ctx.path === '/phone-number/verify') {
          const b = ctx.body as { updatePhoneNumber?: unknown; disableSession?: unknown } | undefined;
          if (b?.updatePhoneNumber || b?.disableSession) throw new APIError('BAD_REQUEST', { message: 'invalid_request' });
          return;
        }
        // A code is texted only to a number that has an account or a pending phone invitation, never more than 3 per 15 minutes
        // per number and never to a locked one. Every other number gets the same answer as a texted one, so the route does not say
        // which numbers exist. The route answers before anything else happens (lookup, code and SMS run after the reply), so a known and
        // an unknown number take the same path to the reply. No SMS channel at all is the same 503 for everyone (a deployment fact).
        if (ctx.path === '/phone-number/send-otp') {
          if (!sender?.supports('sms')) throw new APIError('SERVICE_UNAVAILABLE', { message: 'sms_unavailable' });
          const phone = smsPhone(String((ctx.body as { phoneNumber?: unknown } | undefined)?.phoneNumber));
          if (phone === null) throw new APIError('BAD_REQUEST', { message: 'invalid_phone_number' });
          // everything after the format check runs after the reply, so the reply cannot tell a known number from an unknown one by time
          void (async () => {
            const known = await pool.query<{ ok: boolean }>('select identity.phone_invited($1) as ok', [phone]);
            const issued = known.rows[0]?.ok ? await otps.issue(phone) : null;
            if (!issued) return;
            // keyed by number + salt: a retry of this very send is the same message to the provider, never a second text
            const idempotencyKey = createHash('sha256').update(`otp\n${phone}\n${issued.salt}`).digest('hex');
            const r = await sender.send({ channel: 'sms', to: phone, body: otpMessage(issued.code), idempotencyKey });
            if (r.status !== 'sent') log.warn(`OTP sms not sent (${r.code})`);
          })().catch(() => log.warn('OTP send failed'));
          return ctx.json({ message: 'code sent' });
        }
        // A TOTP code is good for one use: the plugin accepts it for the whole window (about 90 s with its one step of
        // drift), so a code seen once (shoulder surfing, a proxy log) could be replayed for a second aal2 session. A recovery code
        // is good for one use too, but the plugin spends it in a read-then-write, so two submissions at the same moment could both
        // pass. The code is claimed here, before the plugin checks it, in one insert, so two concurrent submissions cannot both
        // pass. A wrong code is claimed too (harmless: it was never valid); a request with no resolvable user is left to the plugin.
        if (ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code') {
          const code = (ctx.body as { code?: unknown } | undefined)?.code;
          if (typeof code !== 'string') return; // the plugin's own body validation answers
          const userId = await secondFactorUser(ctx);
          if (!userId) return; // the plugin answers (invalid two-factor cookie)
          // SP1-01i: one attempt per user at a time, released by the `after` hook (or here, when this hook refuses the request).
          const release = await lockVerify(userId);
          verifyLocks.set(ctx.context, release);
          try {
            // SP1-01h: the plugin's own lock (10 wrong codes, 15 min) covers sign-in challenges only. With a session cookie (a stolen aal1 session of
            // an enrolled user) these routes were limited per IP alone, so a 6-digit code could be guessed across IPs. The same budget, counted from
            // this user's failures made WITH a session (the `after` hook stores the session id); sign-in failures (no session) are not counted, so
            // typos at sign-in cannot lock this path. Checked before the code is claimed, so a refused attempt neither spends a code nor adds a row.
            if (await getSessionFromCtx(ctx).catch(() => null)) {
              const recent = await pool.query(
                `select count(*)::int as n from identity.security_events
                 where user_id = $1 and kind = 'mfa_failed' and session_id is not null and created_at > now() - interval '${SESSION_VERIFY_LOCK_MINUTES} minutes'`,
                [userId],
              );
              if ((recent.rows[0]?.n ?? 0) >= SESSION_VERIFY_MAX_FAILURES) {
                throw new APIError('TOO_MANY_REQUESTS', { code: 'ACCOUNT_TEMPORARILY_LOCKED', message: 'Too many failed verification attempts. Your account is temporarily locked. Please try again later.' });
              }
            }
            const claimed = await pool.query(
              `with pruned as (delete from identity.two_factor_used_codes where used_at < now() - interval '5 minutes')
               insert into identity.two_factor_used_codes (user_id, code_hash) values ($1, $2) on conflict do nothing`,
              [userId, createHash('sha256').update(`${ctx.path}:${userId}:${code}`).digest('hex')],
            );
            if (claimed.rowCount === 0) throw new APIError('UNAUTHORIZED', { message: ctx.path === '/two-factor/verify-totp' ? 'totp_reused' : 'backup_code_reused' });
          } catch (e) {
            verifyLocks.delete(ctx.context);
            await release();
            throw e;
          }
          return;
        }
        if (!['/two-factor/disable', '/two-factor/enable', '/two-factor/generate-backup-codes', '/two-factor/get-totp-uri'].includes(ctx.path)) return;
        const current = await getSessionFromCtx(ctx);
        if (!current) return; // the endpoint's own session check answers
        const user = current.user as { twoFactorEnabled?: boolean | null };
        if (user.twoFactorEnabled && (current.session as { aal2?: boolean }).aal2 !== true) {
          throw new APIError('FORBIDDEN', { message: 'mfa_required' });
        }
        // SP1-01d: a workspace (or the platform) that requires a second factor of this user keeps it on; only `disable` is refused
        if (ctx.path === '/two-factor/disable' && (await mfaRequiredByPolicy(pool, cfg, current.user.id))) {
          throw new APIError('FORBIDDEN', { message: 'mfa_required_by_policy' });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const failed = ctx.context.returned instanceof Error;
        if (ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code') {
          // SP1-01i: the user's attempt lock (taken by the `before` hook) is held until the failure is written
          const release = verifyLocks.get(ctx.context);
          verifyLocks.delete(ctx.context);
          try {
            // a successful sign-in step has spent the challenge, so the user is read from the answer
            const userId = (failed ? undefined : (ctx.context.returned as { user?: { id?: string } } | undefined)?.user?.id) ?? (await secondFactorUser(ctx));
            if (!userId) return;
            const session = (await getSessionFromCtx(ctx).catch(() => null))?.session.id ?? null;
            // a lock refusal is not a new wrong code: recording it would keep the lock sliding
            // (nor is a refusal because the user's earlier attempt is still being checked)
            const refusedCode = failed ? (ctx.context.returned as { body?: { code?: string } }).body?.code : undefined;
            const locked = refusedCode === 'ACCOUNT_TEMPORARILY_LOCKED' || refusedCode === 'MFA_VERIFY_BUSY';
            if (failed) {
              if (!locked) await securityEvent(ctx, userId, 'mfa_failed', session);
            } else if (ctx.path === '/two-factor/verify-backup-code') await securityEvent(ctx, userId, 'recovery_code_used', session);
          } finally {
            await release?.();
          }
          return;
        }
        // Switching the second factor off ends every other session of the user: a session that was made with it, or that an attacker holds,
        // must not outlive the protection it relied on. The session that switched it off (aal2, required by the hook above) stays.
        if (!failed && ctx.path === '/two-factor/disable') {
          const current = await getSessionFromCtx(ctx);
          if (!current) return;
          // The plugin replaces the calling session with a new one (new cookie, old row deleted): that new session is kept, found by the
          // token in the cookie this response sets (`<token>.<signature>`).
          const cookies = (ctx.context.responseHeaders?.getSetCookie?.() ?? []).join('\n');
          const raw = new RegExp(`${ctx.context.authCookies.sessionToken.name}=([^;]+)`).exec(cookies)?.[1];
          const keptToken = raw ? decodeURIComponent(raw).split('.')[0] : null;
          const ended = await pool.query<{ id: string }>('delete from identity.sessions where user_id = $1 and id <> $2 and token is distinct from $3 returning id', [current.user.id, current.session.id, keptToken]);
          onSessionsEnded(ended.rows.map((r) => r.id));
          if (ended.rows.length > 0) await securityEvent(ctx, current.user.id, 'other_sessions_revoked', current.session.id);
          return;
        }
        if (failed || ctx.path !== '/two-factor/generate-backup-codes') return;
        const current = await getSessionFromCtx(ctx);
        if (current) await securityEvent(ctx, current.user.id, 'recovery_codes_regenerated', current.session.id);
      }),
    },
    databaseHooks: {
      session: {
        create: {
          // The two-factor plugin creates the session only after verify-totp / verify-backup-code / verify-otp succeeded. The
          // path is set by the server's router, not by the client.
          before: (session, context) =>
            Promise.resolve({ data: { ...session, aal2: typeof context?.path === 'string' && context.path.startsWith('/two-factor/verify-') } }),
        },
      },
      user: {
        create: {
          // Sign-up is by invitation only: a user is created only for the address an invite token proved
          // (inviteSignUpEmail, set by IdentityController) or inside a trusted context. The route check there is the friendly first
          // gate; this is the one that cannot be bypassed.
          before: (user, context) => {
            const invited = inviteSignUpEmail.getStore() === user.email.toLowerCase();
            // a synthetic phone address is made only by a verified phone number (never by e-mail sign-up with a guessed address)
            if (isPhoneEmail(user.email) && context?.path !== '/phone-number/verify') return Promise.resolve(false as const);
            if (!invited && !trustedUserCreate.getStore()) {
              // a magic link for an address with no matching pending invitation: the same refusal for every address (the plugin's own
              // code, no description), whoever asks and whether or not any invitation exists for another address
              if (context?.path === '/magic-link/verify') throw new APIError('FORBIDDEN', { code: 'new_user_signup_disabled', message: '' });
              return Promise.resolve(false as const);
            }
            return Promise.resolve({
              data: {
                ...user,
                name: user.name || nameFromEmail(user.email),
                // no mail: the invite token is the proof of the address
                ...((mailer === null || isPhoneEmail(user.email)) && invited ? { emailVerified: true } : {}),
              },
            });
          },
        },
      },
    },
    plugins: [
      jwt({
        jwks: { keyPairConfig: { alg: 'ES256' } },
        schema: { jwks: { modelName: 'jwks' } },
        jwt: {
          issuer: cfg.issuer,
          audience: JWT_AUDIENCE,
          expirationTime: JWT_EXPIRATION,
          // `sub` is the user id (UUID) by default; no is_anonymous, no other user fields
          definePayload: ({ user, session }) => ({ role: 'authenticated', email: user.email, sid: (session as { id?: string }).id, aal: (session as { aal2?: boolean }).aal2 === true ? 'aal2' : 'aal1' }),
        },
        adapter: {
          getJwks: () => jwks.getJwks(),
          createJwk: (data) => jwks.createJwk(data),
        },
      }),
      // FF5: TOTP second factor (authenticator app + backup codes). Sign-in by password for a user with it on returns
      // `twoFactorRedirect` and no session until a code is verified; that session is the only aal2 one.
      twoFactor({
        issuer: 'Opsloom',
        schema: { twoFactor: { modelName: 'two_factors' }, user: { modelName: 'users' } },
      }),
      // identity.jwks has no alg/crv columns (migration 0021): keys go through JwksStore, so Better Auth's startup
      // schema check skips that one table (every other table is still checked). `jwt({ schema })` cannot carry
      // `disableMigration`, a plugin's own schema can.
      { id: 'wb-jwks-store', schema: { jwks: { modelName: 'jwks', fields: {}, disableMigration: true } } },
      // CE-A1: phone + OTP. The code is texted through the channel sender port (CHANNEL_SENDER; the log mock in dev, fail-closed
      // otherwise), is 6 digits, lives 5 minutes, is deleted on use and dies after 3 wrong tries (the plugin's own verification
      // row). A new account is made only for a number with a pending invitation (the create hook; IdentityController sets the
      // store from the invite token). There is no fixed or test code anywhere.
      phoneNumber({
        otpLength: OTP_LENGTH,
        expiresIn: OTP_EXPIRES_IN_S,
        phoneNumberValidator: (p) => isE164(p),
        signUpOnVerification: { getTempEmail: phoneEmail, getTempName: (p) => p },
        schema: { user: { modelName: 'users' } },
        // our own store (PhoneOtpStore): HMAC at rest, constant-time, spent in the transaction that checks it. A wrong, expired,
        // spent or unknown code is one and the same answer (the plugin's INVALID_OTP).
        verifyOTP: ({ phoneNumber: to, code }) => otps.consume(to, code),
        // never reached: the before-hook answers /phone-number/send-otp itself (the plugin would store the code in clear text)
        sendOTP: () => {
          throw new APIError('NOT_FOUND', { message: 'not_found' });
        },
      }),
      // magic-link sign-in exists only with mail: without SMTP the route is not mounted (404)
      ...(mailer
        ? [
            magicLink({
              // The plugin may create the account; the create hook above refuses it unless a pending invitation for exactly this address
              // was found by IdentityController (inviteSignUpEmail), so an unknown address still ends in new_user_signup_disabled.
              disableSignUp: false,
              rateLimit: RATE_LIMIT,
              expiresIn: MAGIC_LINK_EXPIRES_IN_S,
              storeToken: 'hashed',
              sendMagicLink: async ({ email, url }) => {
                if (isPhoneEmail(email)) return;
                await mailer.sendMagicLink(email, url);
              },
            }),
          ]
        : []),
    ],
  });

  return { auth, jwks, pool, close: async () => {
    await db.destroy();
    await lockPool.end();
  } };
}

/** Per-path rules: 10/min on the credential routes, none on the token reads (`false` skips the limiter). */
export function rateLimitRules(): Record<string, { window: number; max: number } | false> {
  return {
    ...Object.fromEntries(RATE_LIMITED_PATHS.map((p) => [p, { window: RATE_LIMIT.window, max: RATE_LIMIT.max }])),
    ...Object.fromEntries(UNLIMITED_PATHS.map((p) => [p, false as const])),
  };
}

/** A new account made without a name (magic link) is named after the local part of its address. */
export const nameFromEmail = (email: string): string => email.split('@')[0] || email;

export type IdentityRuntime = Awaited<ReturnType<typeof buildAuth>>;
export type IdentityAuth = IdentityRuntime['auth'];
