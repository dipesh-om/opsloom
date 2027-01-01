# Second factor, recovery codes, sessions (SP1-01, server side)

Better Auth's `twoFactor` plugin runs under `/v1/auth/two-factor/*` and the sign-in under `/v1/auth/sign-in/*`. The UI (lane L5)
calls those routes and the `/v1/me/*` routes below. All of it is per user, never per workspace.

## What Better Auth already gives (routes under `/v1/auth`)
| Step | Route | Notes |
|---|---|---|
| Enrol | `POST /two-factor/enable {password}` → `{totpURI, backupCodes}` | shown once; the factor is on only after a code is verified |
| Confirm | `POST /two-factor/verify-totp {code}` | on a signed-in session this switches the factor on |
| Sign-in step | `POST /sign-in/email` → `{twoFactorRedirect: true}` and a challenge cookie, then `verify-totp` or `verify-backup-code` | the session made here is the only `aal2` one |
| Recovery codes | `POST /two-factor/generate-backup-codes {password}` (new set, old set gone), `POST /two-factor/verify-backup-code {code}` | 10 codes; each works once |
| Disable | `POST /two-factor/disable {password}` | |

Once a user has the factor on, `enable`, `disable`, `generate-backup-codes` and `get-totp-uri` need an `aal2` session (403 `mfa_required`).

## What SP1-01 adds
- **One-use codes.** A TOTP code and a recovery code are each claimed in `identity.two_factor_used_codes` before the plugin checks
  them (the plugin spends a recovery code in a read-then-write, so two submissions at once could both pass). Answers 401 `totp_reused` /
  `backup_code_reused`; a code submitted twice at the same moment gives exactly one session.
- **`sid` in the access token.** The token names the session it came from. `AccessTokenVerifier` checks that the session still exists,
  so a revoked session is **401 `Session ended` at its next request**, not when its 15 minute token expires, and its cookie mints no new
  token. The check is cached per session for 5 seconds (`SESSION_ALIVE_TTL_MS`); a revoke on the same instance clears it at once, another
  instance sees it within the TTL. A database error fails closed: 401, never a pass. A token minted before `sid` existed has none and lives out its expiry.
- **`GET /v1/me/security`** → `{twoFactorEnabled, aal, recoveryCodesLeft, sessionCount}`. `aal` is this session's level; the codes are never returned, only how many are left.
- **`GET /v1/me/sessions`** → live sessions, most recently used first: `{id, current, aal2, ipAddress, userAgent, createdAt, lastSeenAt, expiresAt}`.
  Better Auth's own `list-sessions` returns the session token, so the UI uses this one. `lastSeenAt` moves at most once a day (Better Auth's `updateAge`).
- **`DELETE /v1/me/sessions/:id`** → 204. **`POST /v1/me/sessions/revoke-others`** → `{revoked}`. Another user's id, an unknown id and a non-UUID are the same 404.
  Revoking the session you are on signs that device out. An enrolled user needs an `aal2` session (403 `mfa_required`), like for the factor itself.
- **`GET /v1/me/security-events`** → the last 50 of `mfa_enabled`, `mfa_disabled`, `recovery_codes_regenerated`, `recovery_code_used`, `mfa_failed`,
  `session_revoked`, `other_sessions_revoked`, `created_by_gate`, newest first, with the address and user agent where the request had them. Stored in `identity.security_events`
  (append only for `wb_auth`; `wb_app` cannot read it). `mfa_enabled` / `mfa_disabled` come from a trigger on `identity.users`, so no path skips them. No code or secret is ever stored.
  Scoping: `wb_auth` is a service login, so RLS cannot tell users apart; every read in `SecurityService` filters on the caller's own user id from the verified token, and nothing takes a user id from the request. **Retention:** the address and user agent are personal data and rows are kept indefinitely for now; a purge (e.g. 12 months) belongs to the held retention job.

- **Disabling the factor ends the other sessions.** After `POST /two-factor/disable` succeeds, every other session of the user is deleted (live-session cache cleared, one `other_sessions_revoked` trail entry), so a session made with the factor, or held by someone else, does not outlive it. The plugin replaces the calling session with a new one on disable; that new session (the cookie in the answer) is kept and the old cookie is dead, so the UI must store the cookie from the disable response. A refused disable (aal1 session) ends nothing.
- **Core session routes are closed.** Better Auth's own `GET /list-sessions` (returns tokens) and `POST /revoke-session`, `/revoke-sessions`, `/revoke-other-sessions` answer 404; they skip the aal2 rule, the trail and the cache clear. Use `/v1/me/sessions*`.
- **Known limits.** A revoke races an in-flight session check on the same instance: that check can cache "alive" again for up to 5 s after the revoke. The trail view is the last 50 rows, but shows at most the newest 10 `mfa_failed` rows, so a burst of failed codes cannot push older events out of it (the rows stay stored until the held retention job exists).
- **For the UI (ce-l5):** a second use of a code answers 401 with Better Auth's message `totp_reused` / `backup_code_reused`; show it as "that code was already used".

## Unmasking (CE-A3 A3.3b)
`POST …/columns/:key/unmask` needs an `aal2` session only when the caller has the second factor on. For an enrolled user on an `aal1` session
(a magic link, a password reset or a phone code gives one) the answer is 403 `mfa_required`. **A valid code posted on an existing `aal1` session does not raise it**
(pinned by the FF5 spec): the way up is a new sign-in whose second step is a TOTP or recovery code. The UI should send the user there on `mfa_required`.

## Workspace policy: require a second factor for roles (SP1-01c)
`workspaces.settings.mfaRequiredRoles: string[]` (role keys: `owner`, `admin`, `member` or a custom role; at most 20) makes the workspace hold every member
with a listed role (the base role or any custom key) to an `aal2` session. Off by default (`[]`); no grace period: it applies from the next request.

- **Enforcement** (TenantGuard, after the membership is read, so only on tenant routes). A covered member on an `aal1` session gets 403 `mfa_required` with
  `details {reason, workspaceId}`: `reason: 'enrol'` (no second factor yet: send them to set one up) or `'verify'` (enrolled: send them to sign in again with a code;
  a code posted on the existing session does not raise it, see above). The reason is read on the denial path only; allowed requests cost nothing extra.
- **Always reachable** under the policy: `/v1/auth/*`, `/v1/me/*` (including the security routes), `GET /v1/workspaces`, invitation acceptance, and
  `GET /v1/workspaces/:ws/me` (so the UI can show why the member is held). Not affected: API keys, internal tokens, break-glass reads and platform routes.
- **Changing it** (`PATCH /v1/workspaces/:ws` with `settings.mfaRequiredRoles`; `manage_workspace`): the caller must hold an `aal2` session (403 `mfa_required`
  with the same `reason`); unknown role keys are 422; it is refused (422 `validation_failed`, `details.reason` `would_lock_out_caller` or `would_lock_out_owner`)
  when a covered caller or the owner has no second factor yet, since they could not get back in to fix it. Sending the stored value back (a full-settings save) is
  not a change. Keys of roles that were deleted since are dropped on the next save. Audited `workspace.mfa_policy_changed {before, after}`.
- **Who has enrolled:** `GET /v1/workspaces/:ws/mfa-policy` (`manage_workspace` or `manage_members`) →
  `{requiredRoles, memberCount, enrolledCount, pending: [{userId, role}]}` (active members only; suspended ones are not pending). `GET …/members` carries
  `twoFactorEnabled` per member for those callers only (absent for everyone else). Both read one boolean per member through `private.workspace_members_mfa`,
  which returns nothing unless the caller manages the workspace; no secrets, counts of codes or last-used times.
- **Switching it off is refused while a policy needs it (SP1-01d).** `GET /v1/me/security` carries `mfaRequiredByPolicy: boolean`: true when an active
  membership of the caller (not a deleting workspace) has a role the workspace lists, or the caller is a platform member and `PLATFORM_REQUIRE_AAL2` is on. A boolean
  only; never which workspace or role. `POST /v1/auth/two-factor/disable` then answers 403 with the message `mfa_required_by_policy` (after the aal2 check; a
  caller who would be refused for aal2 still sees `mfa_required`). That is the only route that can return it: enrolling is never refused under a policy (it is what the policy asks for),
  and recovery-code and TOTP-URI routes are unchanged. Read through `identity.mfa_policy_covers` / `identity.is_platform_member` (definers granted to the auth role only).
  For the UI: warn before "Turn off" when the flag is true; map `mfa_required_by_policy` to "Your workspace requires a second factor".
- **Locked out after a change?** Recoverable: `/v1/auth/*` and `/v1/me/*` stay reachable, so a held member can enrol or sign in with a code and come back.
- **Realtime (accepted).** Live change events (ids only, no row data) are not held by the policy: the socket authenticates in its handshake and the room check
  is membership-based. Reading any data still goes through the routes above.
- **Other places that bind a tenant by hand** (`POST /v1/integrations/execute`) call the same `assertSecondFactor` helper as TenantGuard. Deleting a role takes its key
  out of the policy (audited with `reason: 'role_deleted'`); dropping stale keys on a save is audited too.
- **Edge cases.** An invitee can accept into a covered role and is then held at `enrol`. A phone-only account can enrol TOTP. A member who switches the second
  factor off keeps a valid `aal2` access token for up to its lifetime (15 minutes) and is held again at the next sign-in; accepted and documented.
- **For the UI (ce-l5):** on 403 `mfa_required` read `details.reason`; show the setup flow for `enrol`, the sign-in-with-a-code flow for `verify`. Settings screen: the
  policy DTO above, with the "pending" list; the toggle sends the whole `mfaRequiredRoles` array.

## Not here
The UI (L5), a grace period before the policy bites, and an explicit step-up route.

## UI: second step at sign-in (SP1-01 UI PR 1)
Shared `LoginForm` (`packages/core/src/auth`, used by ops and builder). When the password is right and the account has a second factor, Better Auth answers `twoFactorRedirect`; the form moves to an "Enter your code" step (no page change, nothing in the URL).

- Authenticator code (6 digits, `autoComplete="one-time-code"`, spaces ignored) or "Use a recovery code" (and back). "Back to password" returns to step one.
- The code lives only in component state: never in the URL, logs or storage. It is cleared after a failed try.
- Messages come from a fixed map (`secondFactorMessage`), never the raw server text: `totp_reused` "That code was already used. Wait for the next code and try again."; `backup_code_reused` "That recovery code was already used. Use another one."; wrong code, wrong recovery code, too many attempts (429), a lapsed challenge ("Your sign-in took too long") and the 6th wrong try ("Too many tries"), which both return to the password step with the message kept and the email filled in. The map matches Better Auth's error `code` first (text only as a fallback).
- **Wrong-code locks and concurrency (SP1-01i):** 10 wrong codes in 15 minutes lock the second factor (the plugin's lock at sign-in, a count of the user's session-path failures on a session). Both read a count, check the code, then write the failure, so the attempts of one user at `/two-factor/verify-totp` and `/verify-backup-code` are serialised by a per-user Postgres advisory lock held from the `before` to the `after` hook. A burst of simultaneous guesses is therefore checked at most 10 times, the rest are `429 ACCOUNT_TEMPORARILY_LOCKED`. An attempt waits up to 3 s for the user's earlier one, then gets `429 MFA_VERIFY_BUSY` (not counted as a failure). The locks live on their own small pool (20 connections), apart from the pool the auth queries use, so verifications cannot starve sign-in; when that pool is full the answer is `MFA_VERIFY_BUSY` too. A lock is released at the latest after 30 s (a request cannot outlive that: its queries time out after 5 s). Spec: `identity_mfa_concurrent_limit.int-spec.ts`.
- Each code works once (server side, see above); the UI only explains it.
- The error banner text colour was darkened to meet AA contrast (axe).

## UI: account security (SP1-01 UI PR 2)
`/account/security` in both apps (builder and ops), one shared component (`packages/core/src/auth/security-settings.tsx`); linked from the user menu ("Account security"). Per user, not per workspace, so it is a standalone page without the workspace shell. Status comes from `GET /v1/me/security`.

- **Turn on:** password (`/two-factor/enable`) → a QR code and the setup key → a code from the app (`/two-factor/verify-totp`) switches it on → the 10 recovery codes are shown **once** (copy, download, and an "I saved these codes" tick before "Done"). Cancelling before the code is confirmed drops everything; the factor is off until then.
- **QR:** drawn in the browser from the `otpauth://` URI with `qrcode` (pinned `1.5.4`, exact), as an inline SVG data URL: no network call, the secret never leaves the page. The setup key is always shown too (copy button), for phones that cannot scan.
- **New recovery codes:** password (`/two-factor/generate-backup-codes`); the old set stops working; the new one is shown once.
- **Turn off:** password (`/two-factor/disable`), after a note that other devices will be signed out. The server replaces this session and ends the others; the browser keeps the cookie of the answer, and the page drops its cached platform token so the next call uses the new session (e2e: reload still signed in, one session left).
- **Recovery codes live in memory only** (the flow's reducer state): never in a URL, storage, a query cache or a log; they are gone from the page once acknowledged.
- **`mfa_required`:** an enrolled account on a session made without a code (magic link, password reset) cannot change these settings. The page shows that up front (status `aal1`): "New recovery codes" and "Turn off" are disabled and a "Sign out" button is offered; a refused call (stale page) is answered with "sign out, then sign in again with your code".
- **Focus and fields:** focus follows the step (password field, then the code field, then the recovery codes heading, then the card heading on the main screen) and returns to the field after an error; fields carry `aria-invalid` / `aria-describedby` to their error. "Already on" / "already off" (a stale page) are explained and reload the status.
- Wrong password, a wrong or reused code, and rate limits use the fixed message map in `security.ts` (error `code` first); raw server text is never shown.
- Magic-link-only accounts have no password to confirm with, so they cannot turn it on yet (said on the page).
- **Required by a workspace (SP1-01d):** when `mfaRequiredByPolicy` is true the page says a workspace requires two-step verification and "Turn off" is disabled ("New recovery codes" stay available). A stale page that still gets `403 mfa_required_by_policy` from `/two-factor/disable` shows the same sentence (matched by message or code in `security.ts`) and reloads the status. The flag never says which workspace.

## UI: devices and security activity (SP1-01 UI PR 3)
Below the two-step card on `/account/security` (both apps; `packages/core/src/auth/sessions-panel.tsx`, helpers in `sessions.ts`).

- **Where you are signed in:** `GET /v1/me/sessions`, one card per device: a plain name parsed from the user agent ("Chrome on Windows", never the raw string), IP, when it signed in, last active (the server refreshes this at most once a day), a **This device** badge and a **Code verified** pill for `aal2` sessions.
- **Sign out** a device (`DELETE /v1/me/sessions/:id`) asks first; the text for this device's own session says you will be signed out here, and on success the page goes to `/login`. **Sign out other devices** (`POST /v1/me/sessions/revoke-others`) asks first, then says how many were signed out. Both buttons are off, with a note, for an enrolled user on a session made without a code (the server answers `mfa_required`). A 404 (already signed out) reloads the list; a 401 (this session ended) goes to `/login`. Rows and the confirm text carry the last-active time (and IP) so identical devices differ; focus moves to the status note after another device is signed out.
- **Recent security activity:** `GET /v1/me/security-events` (last 50, newest first): a plain label per kind, time, device, IP. An unknown kind reads "Security event".
- The aal1 explanation appears once, in the two-step card; the devices buttons are off and point at it (`aria-describedby`). A refused revoke (`403 mfa_required`) shows the same sentence and changes nothing.
- Turning two-step verification on or off reloads both lists. No token is ever shown or kept.
- **Evidence:** e2e (two browser contexts: revoking B signs it out at its next request; revoke-others count; revoking this device returns to sign-in; axe at 1440/1024/375) in `scripts/e2e/support/account-security-suite.ts`; unit `packages/core/src/auth/sessions.test.ts`.

## Tests
`apps/server/test/integration/identity_security.int-spec.ts` (sessions, revoke takes effect on the next request, aal2 needed to revoke, recovery code once and
concurrently, status, trail, unmask with a second factor), `identity_mfa_aal2.int-spec.ts` (FF5), `src/modules/auth/access-token.verifier.spec.ts`, `src/modules/identity/session-alive.spec.ts`, `db/tests/identity.test.sql`.
`apps/server/test/integration/identity_mfa_policy.int-spec.ts` and `src/modules/access/mfa-policy.spec.ts` (SP1-01c), `db/tests/identity.test.sql` (`workspace_members_mfa`).
