import { redactInviteTokens } from '../../modules/workspace/invite-token';

/** The inbound webhook routes (Inflow and payments) (also as an absolute-form request target): its query string is dropped from logs. */
const WEBHOOK_URL_RE = /^((?:https?:\/\/[^/]+)?\/v1\/(?:inflow|integrations)\/webhooks\/[^?#]*)[?#].*$/i;
const WEBHOOK_PATH_RE = /^(?:https?:\/\/[^/]+)?\/v1\/(?:inflow|integrations)\/webhooks\//i;

/** The OAuth redirect URI (`?code&state`) and the launch URL (`?t=`, which carries the browser-binding value): the code, signed state and token are credentials, so the query never reaches logs. */
const OAUTH_CALLBACK_URL_RE = /^((?:https?:\/\/[^/]+)?\/v1\/inflow\/oauth\/[^/?#]+\/(?:callback|launch))(?:\/[^?#]*)?[?#].*$/i;
const OAUTH_CALLBACK_PATH_RE = /^(?:https?:\/\/[^/]+)?\/v1\/inflow\/oauth\/[^/?#]+\/(?:callback|launch)(?:[/?#]|$)/i;

/** The local-storage download route: its `?t=` is a bearer capability token. */
const STORAGE_DOWNLOAD_URL_RE = /^((?:https?:\/\/[^/]+)?\/v1\/storage\/local\/download)[?#].*$/i;
const STORAGE_DOWNLOAD_PATH_RE = /^(?:https?:\/\/[^/]+)?\/v1\/storage\/local\/download(?:[?#]|$)/i;

/** Identity (Better Auth) credentials in the URL: the magic-link and verification tokens (query) and the reset token (path tail). */
const AUTH_QUERY_URL_RE = /^((?:https?:\/\/[^/]+)?\/v1\/auth\/(?:magic-link\/verify|verify-email))[/?#].*$/i;
const AUTH_RESET_URL_RE = /^((?:https?:\/\/[^/]+)?\/v1\/auth\/reset-password)[/?#].*$/i;
const AUTH_SECRET_PATH_RE = /^(?:https?:\/\/[^/]+)?\/v1\/auth\/(?:magic-link\/verify|verify-email|reset-password)(?:[/?#]|$)/i;

export const redactWebhookQuery = (url: string): string =>
  url
    .replace(WEBHOOK_URL_RE, '$1')
    .replace(OAUTH_CALLBACK_URL_RE, '$1')
    .replace(AUTH_QUERY_URL_RE, '$1')
    .replace(AUTH_RESET_URL_RE, '$1')
    .replace(STORAGE_DOWNLOAD_URL_RE, '$1');

/**
 * pino `req` serializer. pino-http runs it on the output of the standard serializer, which copies `req.query` (Express 5
 * fills it) and `req.params`: for a webhook or OAuth-callback URL `query` is emptied as well, since a sender may put a secret there by mistake.
 * Invitation tokens never reach the logs either. `params` are always dropped (they only duplicate the url, and nestjs-pino 5's
 * `{*splat}` wildcard puts the raw path segments in them).
 */
export function reqSerializer(req: { url?: string; query?: unknown; params?: Record<string, unknown> }): typeof req {
  if (typeof req.url === 'string') {
    const isWebhook =
      WEBHOOK_PATH_RE.test(req.url) ||
      OAUTH_CALLBACK_PATH_RE.test(req.url) ||
      AUTH_SECRET_PATH_RE.test(req.url) ||
      STORAGE_DOWNLOAD_PATH_RE.test(req.url);
    req.url = redactWebhookQuery(redactInviteTokens(req.url));
    if (isWebhook && req.query !== undefined) req.query = {};
  }
  // nestjs-pino 5 mounts its middleware on the `{*splat}` wildcard (Express 5), so `params.splat` is the raw path split into segments
  // (invitation token included). Params only duplicate `url` (redacted above), so none are logged.
  if (req.params) req.params = {};
  return req;
}
