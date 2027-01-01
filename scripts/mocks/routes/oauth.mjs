// Mock OAuth 2.0 authorization servers for Track H (Inflow SaaS connectors). One provider per entry of `PROVIDERS`;
// every route lives under /oauth/<provider>. State is in memory and cleared by POST /oauth/<provider>/_admin/reset.
//
//   GET  /oauth/google/o/oauth2/v2/auth?redirect_uri&state[&client_id&response_type]
//        → 302 to `redirect_uri?code=<one-time code>&state=<state>` (the consent screen is skipped)
//   POST /oauth/google/token (form or JSON)
//        grant_type=authorization_code: a code from `auth`, once → {access_token, refresh_token, expires_in, token_type, scope}
//        grant_type=refresh_token: a refresh token this server issued → {access_token, expires_in, token_type, scope}
//        (no new refresh_token, like Google); after `_admin/revoke` → 400 {error: 'invalid_grant'}
//        `expires_in` is 3600 unless `_admin/expires?seconds=` says otherwise.
//   GET  /oauth/google/resource     200 {data: [{id, name, amount}]} with `Authorization: Bearer <an access token issued here>`, else 401
//
// Admin (POST unless noted):
//   GET  /oauth/google/_admin/stats           → {authorizeCalls, codeCalls, refreshCalls, issued}
//   POST /oauth/google/_admin/revoke          the next refresh (and every later one) answers 400 invalid_grant
//   POST /oauth/google/_admin/delay?ms=       every token call is held for `ms` (0 clears)
//   POST /oauth/google/_admin/expires?seconds= `expires_in` of tokens issued from now on
//   POST /oauth/google/_admin/fail?status=    every token call answers that HTTP status (e.g. 503) with no OAuth body (0 clears)
//   POST /oauth/google/_admin/scope?value=    the `scope` granted in token responses (empty: the provider's own scope)
//   POST /oauth/google/_admin/omit?field=     leave `field` (access_token, scope, ...) out of token responses (empty clears)
//   POST /oauth/google/_admin/echo?on=1       a 400 error_description echoes the received code, refresh token and client_secret
//   POST /oauth/google/_admin/reset           forget everything

const PROVIDERS = {
  google: { authorizePath: '/o/oauth2/v2/auth', tokenPath: '/token', scope: 'https://www.googleapis.com/auth/spreadsheets.readonly' },
};

const freshState = () => ({
  codes: new Set(),
  refreshTokens: new Set(),
  accessTokens: new Set(),
  revoked: false,
  delayMs: 0,
  expiresIn: 3600,
  failStatus: 0,
  scope: '',
  omit: '',
  echo: false,
  seq: 0,
  authorizeCalls: 0,
  codeCalls: 0,
  refreshCalls: 0,
});
const state = Object.fromEntries(Object.keys(PROVIDERS).map((k) => [k, freshState()]));

const form = (req) => {
  if (req.body && typeof req.body === 'object') return req.body;
  return Object.fromEntries(new URLSearchParams(req.rawBody ?? ''));
};
const oauthError = (status, error, detail) => ({ status, json: { error, error_description: detail ? `${error}: ${detail}` : error } });

const providerRoutes = (key, p) => {
  const s = state[key];
  const base = `/oauth/${key}`;
  return [
    {
      method: 'GET',
      path: `${base}${p.authorizePath}`,
      handle(req) {
        s.authorizeCalls += 1;
        const redirect = req.query.get('redirect_uri');
        if (!redirect) return oauthError(400, 'invalid_request');
        const code = `code-${key}-${++s.seq}`;
        s.codes.add(code);
        const url = new URL(redirect);
        url.searchParams.set('code', code);
        const st = req.query.get('state');
        if (st !== null) url.searchParams.set('state', st);
        return { status: 302, headers: { Location: url.toString() } };
      },
    },
    {
      method: 'POST',
      path: `${base}${p.tokenPath}`,
      async handle(req) {
        const b = form(req);
        if (s.delayMs > 0) await new Promise((r) => setTimeout(r, s.delayMs));
        if (b.grant_type === 'authorization_code') s.codeCalls += 1;
        if (b.grant_type === 'refresh_token') s.refreshCalls += 1;
        if (s.failStatus > 0) return { status: s.failStatus, text: 'upstream unavailable' };
        const echoed = s.echo ? `code=${b.code} refresh_token=${b.refresh_token} client_secret=${b.client_secret}` : undefined;
        const issue = (withRefresh, refreshToken) => {
          const access = `at-${key}-${++s.seq}`;
          s.accessTokens.add(access);
          const json = { access_token: access, expires_in: s.expiresIn, token_type: 'Bearer', scope: s.scope || p.scope };
          if (withRefresh) json.refresh_token = refreshToken;
          if (s.omit) delete json[s.omit];
          return { json };
        };
        if (b.grant_type === 'authorization_code') {
          if (!s.codes.delete(b.code)) return oauthError(400, 'invalid_grant', echoed);
          const refresh = `rt-${key}-${++s.seq}`;
          s.refreshTokens.add(refresh);
          return issue(true, refresh);
        }
        if (b.grant_type === 'refresh_token') {
          if (s.revoked || !s.refreshTokens.has(b.refresh_token)) return oauthError(400, 'invalid_grant', echoed);
          return issue(false);
        }
        return oauthError(400, 'unsupported_grant_type');
      },
    },
    {
      method: 'GET',
      path: `${base}/resource`,
      handle(req) {
        const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
        if (!m || !s.accessTokens.has(m[1])) return { status: 401, json: { error: 'unauthorized', received: req.headers.authorization ?? null } };
        return { json: { data: [{ id: 1, name: 'item 1', amount: 1 }, { id: 2, name: 'item 2', amount: 2 }] } };
      },
    },
    { method: 'GET', path: `${base}/_admin/stats`, handle: () => ({ json: { authorizeCalls: s.authorizeCalls, codeCalls: s.codeCalls, refreshCalls: s.refreshCalls, issued: s.accessTokens.size } }) },
    { method: 'POST', path: `${base}/_admin/revoke`, handle: () => ((s.revoked = true), { json: { ok: true } }) },
    { method: 'POST', path: `${base}/_admin/delay`, handle: (req) => ((s.delayMs = Math.max(0, Number(req.query.get('ms')) || 0)), { json: { delayMs: s.delayMs } }) },
    {
      method: 'POST',
      path: `${base}/_admin/expires`,
      handle: (req) => ((s.expiresIn = Math.max(1, Number(req.query.get('seconds')) || 3600)), { json: { expiresIn: s.expiresIn } }),
    },
    { method: 'POST', path: `${base}/_admin/fail`, handle: (req) => ((s.failStatus = Number(req.query.get('status')) || 0), { json: { failStatus: s.failStatus } }) },
    { method: 'POST', path: `${base}/_admin/scope`, handle: (req) => ((s.scope = req.query.get('value') ?? ''), { json: { scope: s.scope } }) },
    { method: 'POST', path: `${base}/_admin/omit`, handle: (req) => ((s.omit = req.query.get('field') ?? ''), { json: { omit: s.omit } }) },
    { method: 'POST', path: `${base}/_admin/echo`, handle: (req) => ((s.echo = req.query.get('on') === '1'), { json: { echo: s.echo } }) },
    { method: 'POST', path: `${base}/_admin/reset`, handle: () => ((state[key] = Object.assign(s, freshState())), { json: { ok: true } }) },
  ];
};

export default Object.entries(PROVIDERS).flatMap(([key, p]) => providerRoutes(key, p));
