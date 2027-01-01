import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { DEV_LOCAL_KEK_HEX, KMS_KEK_URI, parseLocalKek } from '../common/secrets/local-key';
import { parseBrandTokens } from '../common/mail/relay-validation';
import { trustedProxyProblems } from '../modules/identity/trusted-proxies';
import { redisConnectionOptions } from '../common/redis/redis.config';
import { DEFAULT_JOBS_CONFIG, parseConcurrencyOverrides } from '../modules/jobs/jobs.config';

// 02-interfaces.md §8 (server). The environment schema, apart from env.ts so that a plain Node script (the reference
// generator) can import it: env.ts declares a Nest module, which type stripping cannot load. Later tracks add their own variables here (H: OAuth/API bases).

/** Each comma-separated part of `DATABASE_URL_READ` must itself be a URL. */
function isCommaSeparatedUrls(v: string): boolean {
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .every((s) => URL.canParse(s));
}
/** The test-only fallback of `OAUTH_STATE_SECRET`; refused whenever NODE_ENV is not `test`. */
export const DEV_OAUTH_STATE_SECRET = 'wb-dev-oauth-state-secret-not-for-production-0123456789';
/** The test-only fallback of `STORAGE_TOKEN_SECRET`; refused whenever NODE_ENV is not `test`. */
export const DEV_STORAGE_TOKEN_SECRET = 'wb-dev-storage-token-secret-not-for-production-0123456789';
const DEFAULT_STORAGE_LOCAL_DIR = '.data/storage';

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** (Rev 7b F8) a positive whole duration: `<n>` seconds or `<n>s|m|h|d`; parsed to seconds. */
const durationSeconds = (name: string) =>
  z.string().transform((v, ctx) => {
    const m = /^(\d+)([smhd]?)$/.exec(v.trim());
    const seconds = m ? Number(m[1]) * DURATION_UNITS[m[2] || 's'] : NaN;
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      ctx.addIssue({ code: 'custom', message: `${name} must be a positive duration: seconds or <n>s|m|h|d (e.g. 30m, 24h)` });
      return z.NEVER;
    }
    return seconds;
  });

/** (Track N review) The main pool must outlast `maxInFlight` handlers each holding a connection, plus HTTP. */
const DEFAULT_DB_POOL_MAX = 2 * DEFAULT_JOBS_CONFIG.maxInFlight + 10;

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3003),
    // The address the HTTP server binds (the API and the realtime socket share it). An IP address, never a name: `localhost` can
    // resolve to an address other than the one meant. Unset: `parseEnv` fills in 127.0.0.1 when NODE_ENV is set to development
    // or test, and leaves it unset otherwise, which binds every address (production, behind its proxy).
    LISTEN_HOST: z
      .string()
      .refine((v) => isIP(v) !== 0, { error: 'LISTEN_HOST must be an IP address: 127.0.0.1 for this machine only, 0.0.0.0 or :: for every address' })
      .optional()
      .describe('The IP address the HTTP server binds. Unset: 127.0.0.1 (this machine only) when NODE_ENV is set to development or test, every address otherwise (production, behind its proxy). 0.0.0.0 or :: opens a development server to the network.'),
    DATABASE_URL: z.url({ error: 'DATABASE_URL is required (the wb_service Postgres URL)' }),
    DATABASE_URL_DIRECT: z.url().optional(),
    // (Rev 6, N Task 12a) comma-separated read-replica URLs; unset/empty = none configured (`ReplicaRouter`, §8).
    DATABASE_URL_READ: z
      .string()
      .refine(isCommaSeparatedUrls, { error: 'DATABASE_URL_READ must be a comma-separated list of URLs' })
      .optional(),
    // (Rev 7b F3, N Task 13b) session-mode / direct connection used only by DdlPool (withDdl, autocommit DDL). Unset:
    // development and test fall back to DATABASE_URL_DIRECT; any other environment refuses to start. DdlPool refuses a
    // transaction-pooler port at startup.
    DATABASE_URL_DDL: z.url().optional(),
    // Storage: STORAGE_BACKEND picks where files live. `local` (default; live and every dev/test stack): the local disk
    // under STORAGE_LOCAL_DIR (absolute and required in production; dev/test default `.data/storage` under the cwd), with
    // signed upload/download tokens (STORAGE_TOKEN_SECRET, >= 32 chars, required outside dev/test) served from
    // STORAGE_PUBLIC_URL (default PLATFORM_PUBLIC_URL). `gcs`: Google Cloud Storage (spec 11.1): bucket names for the
    // logical `table-files` / `inflow-imports` buckets, Application Default Credentials (signing goes through IAM
    // signBlob); STORAGE_EMULATOR_HOST (gcs only, never in production) points at fake-gcs-server.
    STORAGE_BACKEND: z.enum(['local', 'gcs']).default('local'),
    STORAGE_LOCAL_DIR: z.string().min(1).optional(),
    STORAGE_TOKEN_SECRET: z.string().min(32, { error: 'STORAGE_TOKEN_SECRET must be at least 32 characters' }).optional(),
    STORAGE_PUBLIC_URL: z.url().optional(),
    GCS_BUCKET_TABLE_FILES: z.string().min(3).optional(),
    GCS_BUCKET_INFLOW_IMPORTS: z.string().min(3).optional(),
    STORAGE_EMULATOR_HOST: z.url().optional(),
    // Secrets (spec 12.4): `gcp-kms://projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>` (the KEK) or `local`.
    // Production requires gcp-kms; development and test default to `local` with the public dev key (.env.example).
    SECRETS_KEK: z
      .string()
      .refine((v) => v === 'local' || KMS_KEK_URI.test(v), { error: 'SECRETS_KEK must be "local" or gcp-kms://projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>' })
      .optional(),
    SECRETS_LOCAL_KEK: z.string().optional(),
    // (D16) Live on the VM may use a local KEK in production, only with this literal "true". The key is then required, must
    // parse, must not be the public dev key, and may come from SECRETS_LOCAL_KEK_FILE (an absolute path, mode 0400/0600,
    // read at boot) so it is not in the process environment.
    SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: z.string().optional().transform((v) => v === 'true'),
    SECRETS_LOCAL_KEK_FILE: z.string().min(1).optional(),
    INTERNAL_TOKEN_SECRET: z.string({ error: 'INTERNAL_TOKEN_SECRET is required' }).min(32, {
      error: 'INTERNAL_TOKEN_SECRET must be at least 32 characters',
    }),
    // (FF4) signs the Inflow OAuth `state` and launch tokens, a key of its own so rotating it does not touch internal tokens (and the
    // reverse). >= 32 chars, never equal to INTERNAL_TOKEN_SECRET. Unset: required in production; development gets a per-process
    // random key (a state in flight dies with a restart), test the checked-in constant.
    OAUTH_STATE_SECRET: z.string().min(32, { error: 'OAUTH_STATE_SECRET must be at least 32 characters' }).optional(),
    BUILDER_URL: z.url().default('http://127.0.0.1:3001'),
    OPS_URL: z.url().default('http://127.0.0.1:3002'),
    PLATFORM_PUBLIC_URL: z.url().default('http://127.0.0.1:3003'),
    WORKER_MODE: z.enum(['all', 'api', 'worker']).default('all'),
    // (MIG1-T8) What this deployment is, served at GET /v1/platform/deployment. Unset is `dev`. Any other value (a typo, another case) stops the
    // boot instead of falling back, so a misspelt `staging` can never be read as staging by migrate-kit, which writes only to `staging`.
    WB_DEPLOYMENT_ROLE: z.enum(['dev', 'staging', 'production']).default('dev').describe('What this deployment is, served at GET /v1/platform/deployment: dev (default), staging or production. Any other value stops the boot. A tool that writes bulk data (migrate-kit) must treat anything but staging as do-not-write.'),
    // (Supabase reduction S2, §7.2) kill-switch of `SystemSchedulers` (the app-side replacement of the pg_cron jobs): default
    // true; only the literal "false" turns it off in this process.
    SYSTEM_SCHEDULERS_ENABLED: z
      .string()
      .optional()
      .transform((v) => v !== 'false'),
    // (Rev 7b F8, N Task 13d) a paused, retrying or breaker-blocked job older than this goes dead (`max_age`); seconds
    MAX_JOB_AGE: durationSeconds('MAX_JOB_AGE').default(86_400),
    // (Rev 7 H8, N Task 13e) a workspace's sampled queue depth above this pauses its producers (assertCapacity)
    QUEUE_DEPTH_PAUSE: z
      .string()
      .regex(/^\d+$/, { error: 'QUEUE_DEPTH_PAUSE must be a positive integer' })
      .transform(Number)
      .pipe(z.number().int().positive({ error: 'QUEUE_DEPTH_PAUSE must be a positive integer' }))
      .default(100_000),
    // (FF1) cluster overrides of the per-workspace job concurrency: JSON object, keys `default` | <queue> | <queue>/<kind>
    JOBS_PER_WORKSPACE_CONCURRENCY: z
      .string()
      .optional()
      .transform((v, ctx) => {
        try {
          return parseConcurrencyOverrides(v);
        } catch (e) {
          ctx.addIssue({ code: 'custom', message: (e as Error).message });
          return z.NEVER;
        }
      }),
    // (Track N review) max connections of the main pg pool (DATABASE_URL); default 2 x jobs maxInFlight + 10 = 30
    DB_POOL_MAX: z
      .string()
      .regex(/^\d+$/, { error: 'DB_POOL_MAX must be a positive integer' })
      .transform(Number)
      .pipe(z.number().int().positive({ error: 'DB_POOL_MAX must be a positive integer' }))
      .default(DEFAULT_DB_POOL_MAX),
    // Per-process metadata cache (db/metadata-cache.ts): entry lifetime in ms, a safety net behind the commit-time and
    // NOTIFY invalidation. 0 disables the cache (the kill switch); default 30000.
    METADATA_CACHE_TTL_MS: z
      .string()
      .regex(/^\d+$/, { error: 'METADATA_CACHE_TTL_MS must be a non-negative integer (ms; 0 disables the cache)' })
      .transform(Number)
      .pipe(z.number().int().min(0).max(3_600_000))
      .default(30_000),
    // `idle_in_transaction_session_timeout` of the config PLAN, APPLY and EXPORT transactions only (db/idle-timeout.ts), in ms; unset: they keep the pool's 10 s.
    // Read from `apps/server/.env` too (the value is looked up at the first plan, apply or export)
    CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS: z
      .string()
      .regex(/^\d+$/, { error: 'CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS must be an integer from 1000 to 300000 (ms)' })
      .pipe(z.string().refine((v) => Number(v) >= 1_000 && Number(v) <= 300_000, { error: 'CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS must be an integer from 1000 to 300000 (ms)' }))
      .optional()
      .describe('How long the transaction of a config plan, a config apply or a config export may sit idle between two statements before the database kills it, in ms (1000 to 300000). Unset: 10000 (10 s), like every other transaction; this setting changes those three only (set local in the transaction), never the rest of the server. Raise it only for a server that plans, applies or exports a very large package on a slow machine; a long apply holds its locks for as long as it runs. May be set in apps/server/.env or as a real environment variable; a value outside the range stops the boot.'),
    // (SSRF guard, common/http/ssrf.ts) outbound integration calls may target private addresses; only the literal
    // "true" enables it (guardOptionsFromEnv agrees), anything else is false
    INTEGRATIONS_ALLOW_PRIVATE: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // (Track H) Google OAuth client for the `google_sheets` Inflow connector; both unset = OAuth start answers 422 invalid_config.
    // GOOGLE_OAUTH_BASE overrides the OAuth host for both the authorize and the token endpoint (tests: the mock on :3004);
    // unset = accounts.google.com (authorize) and oauth2.googleapis.com (token).
    GOOGLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
    GOOGLE_OAUTH_BASE: z.url().optional(),
    // Sheets API host for the `google_sheets` connector (default https://sheets.googleapis.com; tests: the mock on :3004).
    GOOGLE_API_BASE: z.url().optional(),
    // Track H (payments, Task 4): provider API bases are pinned here (a payment connector's base URL is never user-set);
    // no key or secret is an environment variable (they live in the encrypted secret store).
    RAZORPAY_API_BASE: z.url().default('https://api.razorpay.com/v1'),
    CASHFREE_API_BASE: z.url().default('https://api.cashfree.com/pg'),
    CASHFREE_SANDBOX_API_BASE: z.url().default('https://sandbox.cashfree.com/pg'),
    CASHFREE_API_VERSION: z.string().min(1).default('2026-01-01'),
    // refuses to save a live key or a `live` environment unless the literal "true"
    PAYMENTS_ALLOW_LIVE: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // widest accepted age of a signed Cashfree webhook timestamp (retries are delayed)
    PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: z.coerce.number().int().positive().default(86400),
    // (Track X, 02 §12.7) platform administration. PLATFORM_BOOTSTRAP_DATABASE_URL is deliberately absent: only
    // scripts/platform-bootstrap.mjs reads it, never the server.
    ADMIN_URL: z.url().default('http://127.0.0.1:3005'),
    // only the literal "true" enables it; must be true in production (PlatformModule warns at startup when it is not)
    PLATFORM_REQUIRE_AAL2: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // time between a workspace delete and its purge: seconds or <n>s|m|h|d
    WORKSPACE_PURGE_GRACE: durationSeconds('WORKSPACE_PURGE_GRACE').default(604_800),
    // (SP-CB-07) time between an OWNER's workspace delete and its purge: seconds or <n>s|m|h|d. Unset = the purge never starts by itself
    // (`purge_after` is infinity); a platform operator restores and re-deletes it to schedule one.
    // capped at 10 years: `make_interval(secs => …::int)` overflows above ~68 years and every owner delete would then fail
    WORKSPACE_OWNER_DELETE_RETENTION: durationSeconds('WORKSPACE_OWNER_DELETE_RETENTION')
      .refine((s) => s <= 315_360_000, { message: 'WORKSPACE_OWNER_DELETE_RETENTION must be at most 10 years (3650d)' })
      .optional(),
    // upper bound of a break-glass grant's durationMinutes (the SQL check caps it at 240 regardless)
    BREAK_GLASS_MAX_MINUTES: z.coerce.number().int().min(15).max(240).default(240),
    // (Supabase reduction A2, spec 9.1, 15.6) Better Auth inside NestJS. Dark: nothing below changes behaviour until
    // IDENTITY_KEY_INIT=true makes `main.ts` create the ES256 key and exit.
    IDENTITY_KEY_INIT: z.string().optional().transform((v) => v === 'true'),
    BETTER_AUTH_SECRET: z.string().min(32, { error: 'BETTER_AUTH_SECRET must be at least 32 characters' }).optional(),
    AUTH_JWT_ISSUER: z.url().optional(),
    // login role wb_auth (migration 0021): a direct (session-mode) connection, search_path = identity, extensions
    AUTH_DB_URL: z.url().optional(),
    SMTP_URL: z.string().refine((v) => /^smtps?:\/\//.test(v) && URL.canParse(v), { error: 'SMTP_URL must be an smtp:// or smtps:// URL' }).optional(),
    MAIL_FROM: z.string().min(3).optional(),
    // comma list of names only the platform may use in a workspace's From address or display name (e.g. the live brand); unset = none reserved
    MAIL_RESERVED_BRAND_TOKENS: z.string().optional().transform(parseBrandTokens),
    // (CE-I3) the Nest SMS/WhatsApp vendor, platform-wide like SMTP_URL. The key is a secret: never logged, never returned.
    NEST_API_BASE: z.string().refine((v) => /^https?:\/\//.test(v) && URL.canParse(v), { error: 'NEST_API_BASE must be an http:// or https:// URL' }).optional(),
    NEST_API_KEY: z.string().min(1).optional(),
    // CE-I4: the in-house odometer OCR service (`POST {base}/api/odometer/extract`); pinned here, never from stored data; unset = not configured (503 not_ready)
    OCR_API_BASE: z.string().refine((v) => /^https?:\/\//.test(v) && URL.canParse(v) && new URL(v).username === '' && new URL(v).password === '', { error: 'OCR_API_BASE must be an http:// or https:// URL without credentials' }).optional(),
    // CE-I3: the Uber Fleet API base (the pack's pinned URL, e.g. `https://host/uber`); never from stored data; unset = not configured (503 not_ready)
    UBER_API_BASE: z.string().refine((v) => /^https?:\/\//.test(v) && URL.canParse(v) && new URL(v).username === '' && new URL(v).password === '', { error: 'UBER_API_BASE must be an http:// or https:// URL without credentials' }).optional(),
    // the literal "true" also sends email through Nest (otherwise email stays on SMTP)
    NEST_EMAIL: z.string().optional().transform((v) => v === 'true'),
    // the literal "true" lets `smtp://` to a non-local host skip the STARTTLS requirement (a dev Mailpit on a container address)
    SMTP_ALLOW_PLAINTEXT: z.string().optional().transform((v) => v === 'true'),
    // cookie Domain of the session cookie (shared by the builder and ops hosts); unset = host-only
    NEXT_PUBLIC_COOKIE_DOMAIN: z.string().min(1).optional(),
    // comma-separated peers whose x-forwarded-for is trusted for the client address (Express `trust proxy`: identity rate limit, webhook limiters)
    IDENTITY_TRUSTED_PROXIES: z.string().optional(),
    /** 'true' sends the API's Content-Security-Policy enforced instead of Report-Only (docs/operations/security-headers.md). */
    CSP_ENFORCE: z.string().optional(),
    // (Supabase reduction Q0, §6.11) Redis for BullMQ and the socket.io adapter. The jobs module requires it (BullMQ is the
    // only queue transport). `rediss://` turns TLS on; REDIS_PASSWORD is used only when the URL carries no password;
    // REDIS_TLS_CA is the CA certificate as PEM text or base64 of the PEM (a Memorystore server CA), implies TLS.
    REDIS_URL: z
      .string()
      .refine((v) => /^rediss?:\/\//.test(v) && URL.canParse(v) && new URL(v).hostname !== '', { error: 'REDIS_URL must be a redis:// or rediss:// URL' })
      .refine((v) => !URL.canParse(v) || /^\/?(\d{1,2})?$/.test(new URL(v).pathname), { error: 'REDIS_URL path must be empty or a db index (e.g. /0)' })
      .optional(),
    REDIS_PASSWORD: z.string().min(1).optional(),
    REDIS_TLS_CA: z.string().min(1).optional(),
    // Dev-only: snapshot builders set it so the API seeder is not throttled. Refused in production (see the transform).
    RATE_LIMIT_SEED_EXEMPT: z.string().optional().transform((v) => v === '1' || v === 'true'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  })
  .transform((e, ctx) => {
    const local = e.NODE_ENV === 'development' || e.NODE_ENV === 'test';
    for (const k of ['GCS_BUCKET_TABLE_FILES', 'GCS_BUCKET_INFLOW_IMPORTS'] as const) {
      if (!e[k] && !local && e.STORAGE_BACKEND === 'gcs') ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required` });
    }
    // A worker-only or API-only process emits through the Redis adapter; without Redis its broadcasts reach nobody.
    if (e.WORKER_MODE !== 'all' && !e.REDIS_URL && e.NODE_ENV !== 'test') ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: "REDIS_URL is required when WORKER_MODE is 'api' or 'worker'" });
    const production = e.NODE_ENV === 'production';
    if (production && e.RATE_LIMIT_SEED_EXEMPT) ctx.addIssue({ code: 'custom', path: ['RATE_LIMIT_SEED_EXEMPT'], message: 'RATE_LIMIT_SEED_EXEMPT is not allowed in production' });
    // Links in emails, webhook and OAuth callback URLs, the CORS list and the Better Auth trusted origins come from these; their dev
    // defaults point at this machine. An explicit STORAGE_PUBLIC_URL goes into signed upload URLs that browsers receive.
    for (const k of ['BUILDER_URL', 'OPS_URL', 'PLATFORM_PUBLIC_URL', 'ADMIN_URL', 'STORAGE_PUBLIC_URL'] as const) {
      // z.url() already failed a malformed value, but this refine still runs: `new URL` must not throw here
      const v = e[k];
      const host = v && URL.canParse(v) ? new URL(v).hostname.toLowerCase().replace(/\.$/, '') : '';
      const loopback = host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '0.0.0.0' || host === '[::1]' || host.startsWith('[::ffff:7f');
      if (production && loopback) ctx.addIssue({ code: 'custom', path: [k], message: `${k} must be set to the public URL in production (it is ${v})` });
    }
    let storageLocalDir = e.STORAGE_LOCAL_DIR;
    let storageTokenSecret = e.STORAGE_TOKEN_SECRET;
    if (e.STORAGE_BACKEND === 'local') {
      if (production && !storageLocalDir) ctx.addIssue({ code: 'custom', path: ['STORAGE_LOCAL_DIR'], message: 'STORAGE_LOCAL_DIR is required' });
      else if (production && storageLocalDir && !isAbsolute(storageLocalDir)) ctx.addIssue({ code: 'custom', path: ['STORAGE_LOCAL_DIR'], message: 'STORAGE_LOCAL_DIR must be an absolute path' });
      storageLocalDir = storageLocalDir ?? (production ? undefined : resolve(DEFAULT_STORAGE_LOCAL_DIR));
      // unset: the checked-in constant only under NODE_ENV=test, a per-process random secret in development, an error elsewhere
      if (!storageTokenSecret && e.NODE_ENV !== 'test' && e.NODE_ENV !== 'development') ctx.addIssue({ code: 'custom', path: ['STORAGE_TOKEN_SECRET'], message: 'STORAGE_TOKEN_SECRET is required' });
      if (e.NODE_ENV !== 'test' && storageTokenSecret === DEV_STORAGE_TOKEN_SECRET)
        ctx.addIssue({ code: 'custom', path: ['STORAGE_TOKEN_SECRET'], message: 'STORAGE_TOKEN_SECRET must not be the development secret' });
      storageTokenSecret = storageTokenSecret ?? (e.NODE_ENV === 'test' ? DEV_STORAGE_TOKEN_SECRET : e.NODE_ENV === 'development' ? randomBytes(32).toString('hex') : undefined);
    }
    let oauthStateSecret = e.OAUTH_STATE_SECRET;
    if (!oauthStateSecret && e.NODE_ENV !== 'test' && e.NODE_ENV !== 'development') ctx.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET is required' });
    if (oauthStateSecret && e.NODE_ENV !== 'test' && oauthStateSecret === DEV_OAUTH_STATE_SECRET)
      ctx.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET must not be the development secret' });
    if (oauthStateSecret && oauthStateSecret === e.INTERNAL_TOKEN_SECRET)
      ctx.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET must differ from INTERNAL_TOKEN_SECRET' });
    if (oauthStateSecret && oauthStateSecret === e.BETTER_AUTH_SECRET)
      ctx.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET must differ from BETTER_AUTH_SECRET' });
    if (oauthStateSecret && oauthStateSecret === e.STORAGE_TOKEN_SECRET)
      ctx.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET must differ from STORAGE_TOKEN_SECRET' });
    oauthStateSecret = oauthStateSecret ?? (e.NODE_ENV === 'test' ? DEV_OAUTH_STATE_SECRET : e.NODE_ENV === 'development' ? randomBytes(32).toString('hex') : undefined);
    const kek = e.SECRETS_KEK ?? (local ? 'local' : undefined);
    const optIn = !local && e.SECRETS_LOCAL_KEK_ALLOW_PRODUCTION;
    let localKek = e.SECRETS_LOCAL_KEK;
    // the file is read only when the KEK is local (a gcp-kms KEK with a key file is refused below without reading it)
    if (e.SECRETS_LOCAL_KEK_FILE !== undefined && kek !== 'local') {
      ctx.addIssue({ code: 'custom', path: ['SECRETS_LOCAL_KEK_FILE'], message: 'SECRETS_LOCAL_KEK_FILE is only valid with SECRETS_KEK=local' });
    } else if (e.SECRETS_LOCAL_KEK_FILE !== undefined) {
      if (localKek !== undefined) ctx.addIssue({ code: 'custom', path: ['SECRETS_LOCAL_KEK_FILE'], message: 'set SECRETS_LOCAL_KEK or SECRETS_LOCAL_KEK_FILE, not both' });
      else {
        try {
          localKek = readLocalKekFile(e.SECRETS_LOCAL_KEK_FILE);
        } catch (err) {
          ctx.addIssue({ code: 'custom', path: ['SECRETS_LOCAL_KEK_FILE'], message: (err as Error).message });
        }
      }
    }
    if (!local) {
      if (kek === undefined || (kek === 'local' && !optIn)) {
        ctx.addIssue({ code: 'custom', path: ['SECRETS_KEK'], message: 'SECRETS_KEK must be a gcp-kms:// key in production' });
      }
      if (localKek !== undefined && !(optIn && kek === 'local')) {
        ctx.addIssue({ code: 'custom', path: ['SECRETS_LOCAL_KEK'], message: 'SECRETS_LOCAL_KEK must not be set in production' });
      }
    }
    if (kek === 'local') {
      localKek = localKek ?? (local ? DEV_LOCAL_KEK_HEX : undefined);
      try {
        if (localKek === undefined) throw new Error('SECRETS_LOCAL_KEK is required when SECRETS_KEK=local');
        parseLocalKek(localKek);
        if (optIn && parseLocalKek(localKek).equals(parseLocalKek(DEV_LOCAL_KEK_HEX))) throw new Error('SECRETS_LOCAL_KEK must not be the public development key');
      } catch (err) {
        // in production only the opt-in path reports here; without it the SECRETS_KEK issue above already refuses
        if (local || optIn) ctx.addIssue({ code: 'custom', path: ['SECRETS_LOCAL_KEK'], message: (err as Error).message });
      }
    }
    const ddl = e.DATABASE_URL_DDL ?? (local ? e.DATABASE_URL_DIRECT : undefined);
    if (!ddl && !local) {
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL_DDL'], message: 'DATABASE_URL_DDL is required' });
      return z.NEVER;
    }
    let missing = false;
    const need = (name: keyof typeof e, why: string): void => {
      if (e[name]) return;
      missing = true;
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} is required ${why}` });
    };
    for (const n of ['BETTER_AUTH_SECRET', 'AUTH_DB_URL'] as const) need(n, 'because Better Auth is the only auth');
    const badProxies = trustedProxyProblems(e.IDENTITY_TRUSTED_PROXIES);
    if (badProxies.length > 0) {
      missing = true;
      ctx.addIssue({ code: 'custom', path: ['IDENTITY_TRUSTED_PROXIES'], message: `IDENTITY_TRUSTED_PROXIES has invalid entries (IPs or CIDR ranges expected; /0 prefixes and zone ids (%) are not allowed): ${badProxies.join(', ')}` });
    }
    if (missing) return z.NEVER;
    if (!e.REDIS_URL) {
      for (const k of ['REDIS_PASSWORD', 'REDIS_TLS_CA'] as const) {
        if (e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is set but REDIS_URL is not` });
      }
    } else {
      try {
        redisConnectionOptions(e); // a bad CA or malformed %-escape fails at boot
      } catch (err) {
        const path = /REDIS_TLS_CA/.test(String(err)) ? 'REDIS_TLS_CA' : 'REDIS_URL';
        ctx.addIssue({ code: 'custom', path: [path], message: err instanceof Error ? err.message : String(err) });
        return z.NEVER;
      }
    }
    return {
      ...e,
      AUTH_JWT_ISSUER: e.AUTH_JWT_ISSUER ?? `${e.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/auth`,
      DATABASE_URL_DDL: ddl,
      OAUTH_STATE_SECRET: oauthStateSecret as string, // set in test/development; production without it already failed above
      SECRETS_KEK: kek ?? 'local',
      SECRETS_LOCAL_KEK: localKek,
      SECRETS_LOCAL_KEK_ALLOW_PRODUCTION: optIn,
      STORAGE_LOCAL_DIR: storageLocalDir,
      STORAGE_TOKEN_SECRET: storageTokenSecret,
      STORAGE_PUBLIC_URL: (e.STORAGE_PUBLIC_URL ?? e.PLATFORM_PUBLIC_URL).replace(/\/+$/, ''),
      GCS_BUCKET_TABLE_FILES: e.GCS_BUCKET_TABLE_FILES ?? 'wb-dev-table-files',
      GCS_BUCKET_INFLOW_IMPORTS: e.GCS_BUCKET_INFLOW_IMPORTS ?? 'wb-dev-inflow-imports',
    };
  });

const MAX_KEK_FILE_BYTES = 1024;

/** Reads the key file named by SECRETS_LOCAL_KEK_FILE: absolute, a regular file, no group/other access. Errors never include the content. */
function readLocalKekFile(path: string): string {
  if (!isAbsolute(path)) throw new Error('SECRETS_LOCAL_KEK_FILE must be an absolute path');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); // a symlink is refused; the checks below use the open fd (no check/read gap)
  } catch {
    throw new Error('SECRETS_LOCAL_KEK_FILE cannot be read (missing, unreadable or a symlink)');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('SECRETS_LOCAL_KEK_FILE must be a regular file');
    if (st.size > MAX_KEK_FILE_BYTES) throw new Error('SECRETS_LOCAL_KEK_FILE is too large (a key is 64 hex characters or base64)');
    if ((st.mode & 0o077) !== 0) throw new Error('SECRETS_LOCAL_KEK_FILE must not be accessible by group or others (use mode 0400)');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('SECRETS_LOCAL_KEK_FILE must be owned by the server user');
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}
