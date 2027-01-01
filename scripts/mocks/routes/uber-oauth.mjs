// Mock Uber Fleet OAuth (CE-I3; oauth2_client_credentials). Any non-empty client id and secret is accepted.
//   POST /uber/oauth/token  form: grant_type=client_credentials, client_id, client_secret (or Basic auth), scope?
//                           → {access_token, token_type: 'Bearer', expires_in: 3600, scope}; no refresh token
//   GET  /uber/v1/me        Bearer <issued token> → {client_id, scope}; unknown or expired → 401
//   POST /uber/_admin/oauth-expire | /uber/_admin/oauth-reset
import { randomBytes } from 'node:crypto';

const tokens = new Map();
/** True when `header` is `Bearer <a token this mock issued and has not expired>` (the other Uber routes share the check). */
export function bearerValid(header) {
  const m = /^Bearer\s+(\S+)$/.exec(header ?? '');
  const t = m && tokens.get(m[1]);
  return Boolean(t && !t.expired);
}
const parseForm = (raw) => Object.fromEntries(new URLSearchParams(raw));

const routes = [
  {
    method: 'POST',
    path: '/uber/oauth/token',
    handle(req) {
      const form = req.body && typeof req.body === 'object' ? req.body : parseForm(req.rawBody);
      if (form.grant_type !== 'client_credentials') return { status: 400, json: { error: 'unsupported_grant_type' } };
      let id = form.client_id;
      let secret = form.client_secret;
      const basic = /^Basic\s+(\S+)$/.exec(req.headers.authorization ?? '');
      if (basic) [id, secret] = Buffer.from(basic[1], 'base64').toString('utf8').split(/:(.*)/s);
      if (!id || !secret) return { status: 401, json: { error: 'invalid_client' } };
      const access_token = `ubt_${randomBytes(18).toString('hex')}`;
      const scope = form.scope || 'fleet.read fleet.write';
      tokens.set(access_token, { client_id: id, scope, expired: false });
      return { json: { access_token, token_type: 'Bearer', expires_in: 3600, scope } };
    },
  },
  {
    method: 'GET',
    path: '/uber/v1/me',
    handle(req) {
      const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '');
      const t = m && tokens.get(m[1]);
      return t && !t.expired ? { json: { client_id: t.client_id, scope: t.scope } } : { status: 401, json: { error: 'invalid_token' } };
    },
  },
  { method: 'POST', path: '/uber/_admin/oauth-expire', handle: () => (tokens.forEach((t) => (t.expired = true)), { json: { ok: true } }) },
  { method: 'POST', path: '/uber/_admin/oauth-reset', handle: () => (tokens.clear(), { json: { ok: true } }) },
];

// credentials never appear in the /__mock/requests log
export default routes.map((r) => ({ ...r, redact: true }));
