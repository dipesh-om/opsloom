Code is the source of truth; details per feature are in `docs/reference/features/integrations.md`.

# Integrations (third-party APIs)

A workspace defines **connectors** (base URL, auth type, sealed secret) with **operations** (one HTTP request template
each). One executor, `IntegrationsService` (`apps/server/src/modules/integrations/integrations.service.ts`), runs every call
server-side, records it in an append-only ledger and protects the upstream with a rate limit and a circuit breaker. This
page explains how the pieces fit and why; limits, columns and error codes are in `docs/reference/features/integrations.md`. Decision
log: [architecture decisions](../decisions/README.md).

## Who calls the executor

| Caller | Route | `context` in the ledger |
| --- | --- | --- |
| Form action, API options, verification (browser) | `POST /v1/integrations/execute` | `form_action`, `options`, `verification` |
| Connector Test in the builder | same route, `test: true`, needs `manage_integrations` | `test` |
| Workflow pre-call (before a move) | in-process `execute` | `pre_call` |
| Workflow post-action (job after a move) | in-process `prepareCall` / `performCall` / `finishCall` | `post_action` |

The browser never gets a secret, never chooses a URL and can only name an operation. Workflows reach the executor in
process, as the workflow service identity. Browser contexts are limited to three values so a client cannot claim to be a
`post_action` (which is breaker-gated and needs an idempotency key).

## Executor pipeline

`execute` is: admit and build in one transaction, perform with **no transaction held**, then write the ledger in a new
transaction. Holding a database transaction across a network call would pin a connection for up to 30 s and make the
tenant pool a denial-of-service target. The same split is exposed to the job runner as `prepareCall`, `performCall` and
`finishCall`, which map onto the three-phase job protocol described in [engine.md](engine.md).

Admit: context is valid; `post_action` carries an `idempotencyKey`; with `rowRef`, the actor can view the row; with `runId`,
the actor can read the run (so a call cannot attach itself to data the caller cannot see). Then operation lookup, input size
(32 KB) and schema check, rate limit, circuit breaker (`pre_call` and `post_action` only), secret read, request render,
send, interpret, ledger. A render error sends nothing and is logged as blocked.

## Transport and SSRF

All outbound HTTP, here and in Inflow and webhook jobs, goes through one guarded transport
(`apps/server/src/common/http/transport.ts`, guard in `apps/server/src/common/http/ssrf.ts`):

- https only; http only when `INTEGRATIONS_ALLOW_PRIVATE=true` (local dev, never production).
- No credentials in the URL; private, loopback, link-local, CGNAT, multicast and reserved ranges blocked, with IP literals
  parsed in every notation (`127.1`, `2130706433`, `0x7f.0.0.1`, IPv4-mapped IPv6).
- **The check runs on every address the DNS lookup returns, at connect time** (`guardedLookup`), and the connection uses the
  checked address. Checking the hostname beforehand would allow DNS rebinding between check and connect.
- Cloud metadata addresses stay blocked even when private is allowed. (Code note: the feature doc lists a residual gap in
  169.254/16 when private is allowed.)
- Redirects: same scheme and host only, at most 3, each re-checked; response capped at 1 MB; timeout per connector (100 ms
  to 30 s).
- The rendered URL must keep the base URL's origin and path prefix, and a path input that renders to `.` or `..` is refused,
  because URL parsing would collapse the dot segment out of the base path.

Production leaves `INTEGRATIONS_ALLOW_PRIVATE` and `ENABLE_MOCK_APIS` unset. Mock providers are reached on the live site
through a separate HTTPS name rather than by loosening the guard
(the human decision log (internal), 2026-10-01).

## Secrets

A connector's secret is sealed in the server by `SecretBox` (envelope encryption: AES-256-GCM, a data key per workspace wrapped by the local or Cloud KMS key) and only ciphertext is stored, in `private.secrets`. It replaced Supabase Vault (removed 2026-10-04). SQL functions `private.set_connector_secret`, `clear_connector_secret` and
`connector_secret_value` (`db/migrations/0001_baseline.sql`) are `security definer`, executable by `wb_app`
only and refuse unless the session is the service login and the caller is a member of the workspace. Only
`apps/server/src/modules/integrations/secrets.service.ts` is the connector entry point (Inflow has its own `InflowSecretStore`, used by `inflow/connections`, `inflow/syncs` and `inflow/webhook`; both go through `SecretBox`). The `connectors.secret_id` column is not
selectable by the app role; the API shows `has_secret` only. Reasons: no query, log line or compromised client path can read
a secret back, and a rename of the connector's origin cannot send an existing secret somewhere new, so changing the origin,
`authType` or `authConfig` clears the secret and is audited.

**Scrubbing.** An upstream may echo the request. `ledger-scrub.ts` builds every form the secret can take (plain,
URL-encoded, base64 for basic auth) and replaces it in output, error, raw response and the ledger row. Secrets shorter than
4 characters are not scrubbed because they would mangle ordinary text, so Inflow refuses them outright.

## Ledger, rate limit, breaker

- **Ledger** (`integration_calls`): append-only, scrubbed, survives deletion of its operation. Used for activity, for the
  verification re-check ([forms.md](forms.md)) and for pre-call reuse (`findRecentCall`: same actor, equal inputs, within the
  window, never truncated).
- **Rate limit**: 60 calls per user per operation per minute through an atomic upsert; service identities use the shared
  bucket service (600 per minute per operation). Per-operation so one noisy form cannot starve another operation.
- **Circuit breaker** per workspace and operation: 5 consecutive failures open it for 60 s, then one half-open probe is
  elected under `for update skip locked`. Only transport errors and `retryable` or `unknown` responses count; a 4xx counts
  as a healthy upstream. An open breaker gives pre-calls a 503 `circuit_open`; for a post-action it pauses the job without
  spending an attempt, so an outage does not burn the retry budget.

## The unknown-outcome rule

After a request is sent, "did it happen?" is sometimes unanswerable. `classify.ts` sorts every failure into a response class
and the job runner acts on it:

| Class | Meaning | Action |
| --- | --- | --- |
| `retryable` | upstream said come back (429, 502, 503, 504), or nothing was sent | retry |
| `unknown` | sent, outcome unknown (timeout, reset, 500) | retry only if the operation is `idempotent`; otherwise reconcile |
| `permanent` | 4xx, failed success condition, SSRF block, render error | fail the step |

`idempotent` is a flag on the operation (`read_only` implies it). A retried idempotent post-action re-sends the same
`Idempotency-Key`, so the provider can deduplicate. A non-idempotent `unknown` is never re-sent: the job goes to reconcile
for a person to resolve, because a blind retry of a payment-like call could double it.

Code and decision differ. The human decision of 2026-10-01 says a 502 or 504 on a non-idempotent operation is `unknown`
with no automatic retry. The merged `classify.ts` still treats 502 and 504 as `retryable` whatever the idempotency (listed
as known limit 1 in `docs/reference/features/integrations.md`). The decision is a pending change to this module.

## Payments connectors (planned, held)

Track H (Razorpay payment links, Cashfree Terminal-ID QR, and Google Sheets for Inflow) is held; no payments code exists
yet (`apps/`, `packages/` and `db/` contain none). The plan, in
the internal design notes, is that payments are connectors inside this module
(a payments submodule, planned), not Inflow syncs: they are outbound actions plus signed inbound webhooks on a new route,
`POST /v1/integrations/webhooks/:connectorId`, with the verified status written onto the linked row through `RowWriter`.
Reason (decisions of 2026-09-30): Inflow is a data pull, while payments are actions with callbacks, and they need the
executor's ledger, breaker and idempotency rules. Non-read-only payment operations will need `manage_integrations` on the
generic execute route.

## Mock providers

`npm run mocks` starts `scripts/mocks/server.mjs` (default port 3004) and answers only with `ENABLE_MOCK_APIS=true`. It has
pincode, driving-licence, PAN and vendor routes, Razorpay and Cashfree feeds (`scripts/mocks/routes/feeds.mjs`; the mocks exist although no payments code does) and echo routes for redirect, size and fault tests. Use them to demo
verification and actions without a real provider; walkthrough for a real provider (connector, secret, operation, test,
form) is in `docs/reference/features/integrations.md`.

## How to extend

- **New auth type**: extend the `auth_type` check in a migration and add a branch in `renderRequest` (`apps/server/src/common/http/render.ts`); keep secrets in the sealed store (`SecretBox`) and add a scrub needle for any derived form.
- **New context**: add it to the `context` check in a migration and to admit, and decide whether the breaker gates it.
- **New response-class rule**: change `classify.ts` and `countableOutcome` in `circuit-breaker.ts` together.
