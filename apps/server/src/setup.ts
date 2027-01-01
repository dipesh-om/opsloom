import type { INestApplication } from '@nestjs/common';
import { json, raw, type NextFunction, type Request, type Response } from 'express';
import { Logger } from 'nestjs-pino';
import { ApiKeyAuthService } from './modules/api-keys/api-key-auth.service';
import { AccessTokenVerifier } from './modules/auth/access-token.verifier';
import { isApiKeyAuthorization } from './modules/api-keys/api-key.format';
import { ENV, type Env } from './config/env';
import { render } from './common/error.filter';
import { cspEnforced, securityHeadersMiddleware } from './common/security-headers';
import { requestContextMiddleware } from './common/request-context';
import { trustProxySetting } from './modules/identity/trusted-proxies';
import { RealtimeIoAdapter } from './modules/realtime/realtime.adapter';

export const BODY_LIMIT = '1mb';
/** Inbound webhooks (Inflow Task 13) are read as raw bytes: the HMAC covers exactly what was sent and is checked before any parsing. */
export const WEBHOOK_PATH = '/v1/inflow/webhooks';
/** Payment webhooks (Track H Task 7): raw bytes too, the provider signature covers exactly what was sent. */
const PAYMENT_WEBHOOK_PATH = '/v1/integrations/webhooks';
/** (MIG1-T1, T2) The bulk import routes (rows, runs) take up to 5000 entries in one body: a larger limit there, for a live migration key only (the routes take nothing else). */
export const MIGRATION_BULK_BODY_LIMIT = '16mb';
/** The config plan and apply routes take the whole workspace config in one body (a full plan is about 3.5 MB): a larger limit there, for a signed-in caller only (a verified access token or a live key). A bearer access token that fails to verify is answered with the verifier's error before any body is read; no credential or an unknown key is read at the ordinary limit. */
export const CONFIG_PLAN_BODY_LIMIT = '16mb';
const CONFIG_PLAN_PATH = /^\/v1\/workspaces\/[^/]+\/config\/(?:plans|diff|push|deployments)\/?$/;
/** The scopes the four routes ask of a key (`@ApiKeyScope` in the config controller): a key holding none of them is read at the ordinary limit. */
const CONFIG_PLAN_KEY_SCOPES = ['config:plan', 'config:apply'];
const MIGRATION_BULK_PATH = /^\/v1\/workspaces\/[^/]+\/migration\/batches\/[^/]+\/(?:rows|runs)\/bulk\/?$/;

/**
 * The one client-IP source: Express `trust proxy` (proxy-addr) fills `req.ip` from `x-forwarded-for` only when the TCP
 * peer is in `IDENTITY_TRUSTED_PROXIES` (default loopback), walking the chain from the right. Everything that needs the
 * client address (Better Auth's rate limit, both webhook limiters) reads `req.ip`.
 */
export function applyTrustProxy(app: { set(k: string, v: unknown): unknown }, list: string | undefined): void {
  app.set('trust proxy', trustProxySetting(list));
}

/**
 * Bootstrap shared by `main.ts` and `createTestApp` (the app must be created with `bodyParser: false`).
 * Order matters: request id + context first (so even a 413 echoes `x-request-id`), then the JSON body parser, then an
 * error handler that renders body-parser failures (413 `payload_too_large`, 400 `bad_request`) with the same envelope
 * as `PlatformErrorFilter` — these happen before routing, so they are answered even for routes that do not exist.
 */
export function configureApp(app: INestApplication): void {
  const env = app.get<Env>(ENV);
  app.useLogger(app.get(Logger));
  const http = app.getHttpAdapter().getInstance();
  http.disable('x-powered-by');
  applyTrustProxy(http, env.IDENTITY_TRUSTED_PROXIES);
  http.use(securityHeadersMiddleware(cspEnforced(env.CSP_ENFORCE))); // first, so CORS preflights, 4xx and 5xx carry them too
  // allowedHeaders is left to reflect the preflight, so `Idempotency-Key` (Rev 7 H6) and `x-wb-min-lsn` (Rev 6, Task
  // 12a) are accepted; the replay marker `idempotent-replayed` and the read LSN `x-wb-lsn` are exposed to the apps
  app.enableCors({ origin: [env.BUILDER_URL, env.OPS_URL, env.ADMIN_URL], credentials: true, exposedHeaders: ['x-request-id', 'idempotent-replayed', 'x-wb-lsn', 'x-wb-workspace', 'content-disposition'] });
  app.useWebSocketAdapter(new RealtimeIoAdapter(app, env)); // /v1/realtime (supabase reduction R1, §10)
  app.use(requestContextMiddleware);
  app.use(WEBHOOK_PATH, raw({ type: () => true, limit: BODY_LIMIT })); // sets req.body (a Buffer) and _body, so `json` below skips it
  app.use(PAYMENT_WEBHOOK_PATH, raw({ type: () => true, limit: BODY_LIMIT }));
  // An API key request may be HMAC-signed over the exact bytes: keep them next to the parsed body (key requests only, so nothing else holds a second copy).
  const keepRaw = (req: Request, _res: Response, buf: Buffer): void => {
    if (isApiKeyAuthorization(req.headers.authorization)) (req as Request & { rawBody?: Buffer }).rawBody = buf;
  };
  const bulkJson = json({ limit: MIGRATION_BULK_BODY_LIMIT, verify: keepRaw });
  // sets `_body`, so the general parser below skips a body this one read
  // only a key that checks out gets the larger limit: an unauthenticated `Bearer wb_…` is read at the ordinary limit and refused later
  const keys = app.get(ApiKeyAuthService, { strict: false });
  app.use((req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
    if (!MIGRATION_BULK_PATH.test(req.path) || !raw || !isApiKeyAuthorization(req.headers.authorization)) return next();
    keys.isLiveKey(raw, req.ip).then((live) => (live ? bulkJson(req, res, next) : next()), next);
  });
  const configJson = json({ limit: CONFIG_PLAN_BODY_LIMIT, verify: keepRaw });
  const tokens = app.get(AccessTokenVerifier, { strict: false });
  // same shape: the larger limit is for a caller whose credential checks out, decided before any body is read; a missing credential or an unknown key falls through to the ordinary limit and the guard refuses it later, a bad access token is a 401 here
  app.use((req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const bearer = header && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : '';
    if (req.method !== 'POST' || !CONFIG_PLAN_PATH.test(req.path) || !bearer) return next();
    if (!isApiKeyAuthorization(header) && tokens) {
      // an access token that does not verify is answered with the verifier's own error now (401 for an expired or forged one, 503 not_ready while auth is down), before a body is read: at the ordinary limit a large plan would be answered 413, and the caller could not tell an expired session from an oversized package (#964)
      tokens.verifyAccessToken(bearer).then(() => configJson(req, res, next), next);
      return;
    }
    const signedIn = isApiKeyAuthorization(header) ? keys.isLiveKey(bearer, req.ip, CONFIG_PLAN_KEY_SCOPES) : Promise.resolve(false);
    signedIn.then((ok) => (ok ? configJson(req, res, next) : next()), next);
  });
  app.use(json({ limit: BODY_LIMIT, verify: keepRaw }));
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const { status, body } = render(err);
    res.status(status).json(body);
  });
  app.enableShutdownHooks();
}
