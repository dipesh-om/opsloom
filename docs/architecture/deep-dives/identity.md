# Identity (Better Auth)

`apps/server/src/modules/identity/` embeds Better Auth 1.7.7 (pinned, ESM-only, loaded with dynamic `import()`). It is the only sign-in and is always on:
`/v1/auth/*` is served by one Nest controller (`@Public()`, `@All('*path')`,
`toNodeHandler`). `JwtGuard` is unchanged (A3 consumes `IdentityService.getVerificationJwks()`).

## Config gate

The server requires `BETTER_AUTH_SECRET` (32+), `AUTH_DB_URL`. `SMTP_URL` + `MAIL_FROM` are optional: without them sign-in is email + password only (no verification, no magic link; invites and admin-issued password resets are shown as on-screen links). Set `NEXT_PUBLIC_AUTH_EMAIL=true` in the web apps to show the mail-based UI. `AUTH_JWT_ISSUER` defaults to
`PLATFORM_PUBLIC_URL/v1/auth`. `IDENTITY_KEY_INIT=true` needs only the secret and `AUTH_DB_URL`: it creates one ES256 key if the
`identity.jwks` table is empty, logs, and exits (idempotent). It exits 0 on every start while the flag is set, so the process logs a loud
`WARNING: IDENTITY_KEY_INIT=true is a one-shot bootstrap...` line first: remove the flag from the environment once the key exists, or
the unit never serves.

## Pinned routes (under `/v1/auth`)

- `POST /sign-up/email`, `POST /sign-in/email`, `POST /sign-out`, `GET /get-session`
- `POST /send-verification-email`, `GET /verify-email`
- `POST /request-password-reset`, `POST /reset-password`, `GET /reset-password/:token`
- `POST /sign-in/magic-link`, `GET /magic-link/verify`
- `GET /token` (session required, returns the ES256 JWT), `GET /jwks` (`Cache-Control: public, max-age=600`)

## Pinned options

- Database: Kysely over `pg` as `wb_auth`, `CamelCasePlugin`, models users, sessions, accounts, verifications, rate_limits, jwks;
  `advanced.database.generateId: 'uuid'`; bigint parser for `rate_limits.last_request`.
- Session: 7d, update age 1d, cookie `wb.session_token`, HttpOnly, SameSite=Lax, Secure when the base URL is https.
  Over https Better Auth prefixes Secure cookies, so the cookie is `__Secure-wb.session_token`: the A4 middleware must accept both names.
- Email and password: min 10, max 128, verification required; verification sent on sign-up and sign-in, auto sign-in after verify.
- JWT: `jwks.keyPairConfig.alg='ES256'`, `expirationTime='15m'`, `issuer`, `audience`, payload `{sub, role:'authenticated', email}`.
- Magic link (also the invitation link): valid 3600 s, token stored hashed (`storeToken: 'hashed'`); a client-supplied `name` is dropped by
  the controller and a new account is named after the address local part (`databaseHooks.user.create.before`).
- Password reset revokes the user's other sessions (`revokeSessionsOnPasswordReset`).
- Rate limit: enabled explicitly, key is ip plus exact path; custom rules for `/sign-in/*`, `/sign-up/*`, `/request-password-reset`,
  `/magic-link/*`, `/send-verification-email`; magic link 10/min. `/get-session`, `/token` and `/jwks` are exempt (`false`): the server
  fetches them from loopback, so they would share one bucket. 429 carries `X-Retry-After`.
- Client IP: Express `trust proxy` (`setup.ts`) trusts `x-forwarded-for` only from a trusted TCP peer (`IDENTITY_TRUSTED_PROXIES`: comma-separated IPs or
  CIDR ranges, default loopback; anything else fails env validation) and fills `req.ip`; Better Auth and both webhook limiters read that one value.
- SMTP: `smtp://` to a host other than loopback/Mailpit requires STARTTLS (`requireTLS`); `smtps://` is TLS already. `SMTP_ALLOW_PLAINTEXT=true` opts out (dev Mailpit on a container address; never set live).
- Logs: `set-cookie`, `set-auth-jwt` and `location` response headers are redacted; the query of `/magic-link/verify` and
  `/verify-email`, and the token of `/reset-password/:token`, never reach the request log.

## Differences from the spec

- No route before the JSON parser: better-call's Node adapter reads the already parsed `req.body`.
- `identity.jwks` has no `alg`/`crv` columns, so keys go through a custom `JwksStore` (advisory lock, insert only when empty) and
  the startup schema check skips that table. A1 could add the columns later.
- Extra rate-limited path `/send-verification-email`.
- Extra env vars: `IDENTITY_KEY_INIT`, `IDENTITY_TRUSTED_PROXIES`, `NEXT_PUBLIC_COOKIE_DOMAIN`.
- Magic link host is `PLATFORM_PUBLIC_URL` (`/v1/auth/magic-link/verify`); the "app rewrite" is a decision for A4.
- Key rotation is not implemented.
- `jest.config.ts` transform widened so the ESM Better Auth packages load under Jest.
- Key rotation caveat (runbook): rotation is not implemented. `JwksStore.createJwk` inserts only into an empty table, so a rotation
  needs a runbook step (insert the new key by SQL, keep the old public key in the JWKS until its last token has expired: 15 min plus
  the 10 min JWKS cache) and must be rehearsed before first use.
- Password sign-up pre-takeover (someone registers an address before its owner) is informational (the same as under the former Supabase Auth): the account
  stays unverified and cannot sign in until the mail link is used; a magic link or reset for that address verifies it.

## Token verification (A3)

`AccessTokenVerifier.verifyAccessToken(token)` (`modules/auth/access-token.verifier.ts`) is the single verifier behind `JwtGuard` and the
realtime gateway. Contract unchanged: resolves `{sub, exp}`, or throws `unauthenticated` (bad token; "Session expired" for an expired one)
or `not_ready` (503, key set unavailable).

- Better Auth tokens only (no other issuer is accepted). Key set = `createLocalJWKSet(IdentityService.getVerificationJwks())`, read from `identity.jwks` in
  process (no HTTP), cached 10 min. An unknown `kid` rebuilds the set, at most once a minute (rotation is picked up without a restart;
  forged kids cannot hammer the database). Inside that window an unknown `kid` gets 503 `not_ready` (not 401), so a legitimately
  rotated-in key is retried by the client rather than signing the user out. A failed read backs off 5 s (no read per request during
  a DB outage). Tokens must carry `exp` and `sub`. `issuer` is the effective `AUTH_JWT_ISSUER` (default `${PLATFORM_PUBLIC_URL}/v1/auth`),
  `audience: 'authenticated'`, `algorithms: ['ES256']`, UUID `sub`. Better Auth tokens carry no `is_anonymous`; a token that has
  `is_anonymous: true` is still rejected. A token from any other issuer is not accepted (different issuer and keys).
- The verifier reads keys through `IdentityService.getVerificationJwks()` (read-only, `JwksStore`); it never creates the signing key
  (unlike `api.getJwks`, which does). The key is made at provisioning (`IDENTITY_KEY_INIT`); with none, tokens get 503 `not_ready`.
- Without a configured `IdentityService` the verifier fails at construction: there is no fallback verifier.
- A key-set failure (DB error, no keys in `identity.jwks`) is `not_ready`, not 401, so clients retry instead of signing out.

Test helpers (`apps/server/test/support/tokens.ts`): `signInForToken(email, password, {baseUrl})` (sign-in, keep the cookie, `GET /token`),
`betterAuthTokenFor(user)`, `testKey()` + `mintBetterAuthToken(key, claims, {issuer})` for unit tests against a local JWKS, and
`forgedEs256Token` (rejected by the verifier). Scripts and tests sign in through Better Auth (`scripts/lib/better-auth-token.mjs`, `signInForToken`).

## Web and ops clients (A4)

The apps' sign-in, sign-up, magic link, reset and sign-out now talk to `/v1/auth/*`, so they need the API to run
with Better Auth configured (`BETTER_AUTH_SECRET`, `AUTH_DB_URL`, and an ES256 key from `IDENTITY_KEY_INIT`).

- `packages/core/src/auth/auth-client.ts`: Better Auth client, `baseURL: '/api/auth'`, `jwtClient()` + `magicLinkClient()`.
- Both apps rewrite `/api/auth/:path*` to `${NEXT_PUBLIC_PLATFORM_URL}/v1/auth/:path*`, so the cookie is first-party. The rewrite
  does not touch `x-forwarded-for` (see "Client address and the rate limiter" below).
  `BUILDER_URL`/`OPS_URL` are the API's trusted origins (the browser's `Origin` on a rewritten POST is the app's).
- `getAccessToken()` (`auth/access-token.ts`): `GET /api/auth/token`, cached until 60 s before `exp`, concurrent calls share one request,
  any failure is signed-out (null). Server side (`auth/server.ts`): `getServerAccessToken()` and `getUser()` call the platform's
  `/v1/auth/token` and `/v1/auth/get-session` with only the session cookie, once per request (React `cache()`).
- Middleware (`auth/proxy.ts`): redirects to `/login?next=` when neither `wb.session_token` nor `__Secure-wb.session_token` is present.
  No network call; a stale cookie passes and the page's `getUser()` / `JwtGuard` reject it (`/login` is never redirected, so no loop).
- Links: magic link and verification mail end at `/auth/callback?next=` (a redirect hop through `safeRedirectUrl`; Better Auth's
  `?error=` goes to `/login`). Reset mail ends at `/auth/update-password?token=` (`resetPassword`); a signed-in user without a token
  uses `changePassword` (current password required).
- Sign-out: `POST /auth/signout` calls `/v1/auth/sign-out` with the cookie and `Origin`, then expires both cookie names.
- The session cookie is set by the platform host on magic-link verify; for builder, ops and the API to share it in production set the
  cookie domain (`NEXT_PUBLIC_COOKIE_DOMAIN`, server side).
- The apps hold no Supabase client: data goes through `/v1`, realtime through the socket.io gateway (the same Better Auth token is
  its handshake token) and files through signed URLs the server issues.

### Client address and the rate limiter

Next 16.3.6 proxies the `/api/auth` rewrite without `xfwd`: it neither adds nor appends the client address to `x-forwarded-for`, and a
client-sent header passes through verbatim. The API takes the client address (`req.ip`, Express `trust proxy`) from `x-forwarded-for` by a right-to-left walk, trusting
hops only from `IDENTITY_TRUSTED_PROXIES`. So the deploy (A8) must:

- put a front proxy (load balancer / nginx) in front of each Next app that APPENDS the real client address to `x-forwarded-for`;
- make the Next apps reachable only through it (never directly from the internet);
- list the Next app's address in the API's `IDENTITY_TRUSTED_PROXIES`;
- make every proxy on a trusted address (loopback included) APPEND to or OVERWRITE `x-forwarded-for` and never pass a client-supplied
  value through unchanged, otherwise clients can spoof their IP (the API trusts whatever a trusted peer sends). `/0` ranges and
  zone ids (`%`) are refused at boot.

Live command list (existing `wb` site: nginx already sets `X-Forwarded-For $proxy_add_x_forwarded_for` on `/` and `/v1/`, and the apps
listen on 127.0.0.1 behind it):

```nginx
# every location that reaches the builder, ops or API upstream
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

```
# API env (apps/server)
IDENTITY_TRUSTED_PROXIES=127.0.0.1,::1
```

Then the walk finds the real client. If an app is exposed directly, a client can spoof `x-forwarded-for` and bypass the 10/min limiter;
if no hop supplies one, every user shares the app's bucket. The app does not fix this itself (not verified that a middleware request
header reaches an external rewrite); it is an A8 requirement, and nothing in A4 asserts otherwise.

### Magic link creates accounts

`signIn.magicLink` has no `shouldCreateUser: false` equivalent in the client: the magic link now creates an account for an unknown email
(named after the address local part). Sign-up is open anyway, so this adds no new exposure, but the old semantics are gone.

### Reset token in the URL

`/auth/update-password` is served with `Referrer-Policy: no-referrer`, and the form removes `?token=` from the address bar on mount
(`history.replaceState`).

## First admin (operator tool)

Sign-up is invite-only, so the first account is made by an operator on the database host:

```
BETTER_AUTH_SECRET=… AUTH_DB_URL=postgresql://wb_auth:…@127.0.0.1:5432/postgres \
  node apps/server/dist/cli/create-user.js --email admin@example.com --name "Admin" [--if-missing] < password.txt
```

The password is the first line of stdin (a pipe or file, so `systemd-run --pipe < file` works) or, on a terminal, a no-echo
prompt. It is never an argument or an env var, and never printed. It refuses a non-local `AUTH_DB_URL` (loopback or unix
socket; an empty host counts only when `PGHOST` is local), a connection that is not `wb_auth` or is a superuser, a password
outside 10-128 characters, and an address that already has an account. Exit codes: 0 created, 1 refused or failed, 2 usage,
3 the address already has an account; with `--if-missing`, an already-existing *verified* account is a no-op exit 0 (so a
provisioning rerun is safe). It makes a verified account inside `allowUserCreate` (the only way past the invite-only create
hook); then `scripts/platform-bootstrap.mjs --email …` makes it platform owner.
