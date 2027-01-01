Code is the source of truth; details per feature are in `docs/reference/features/security.md`.

# Security

How the pieces keep tenants apart and secrets in. Access rules are in [tenancy-and-access](tenancy-and-access.md); the reasons behind each choice are in decisions (internal decision log).

## Threat model

| Threat | Main control |
| --- | --- |
| A member reads or writes another workspace | RLS `tenant_wall` plus `TenantGuard`; both must fail |
| A member sees rows or columns their role hides | `AccessService`, one column contract, row scopes in SQL |
| Probing ids to learn what exists | 404 for unknown and foreign targets |
| A workflow author makes the server call internal addresses | SSRF guard on every outbound call |
| Stored secrets leak through API, logs, ledger or audit | Envelope-encrypted secrets (`SecretBox`), write-only secrets, scrubbers |
| Uploaded files read by the wrong person | No client storage policy; service-only signed URLs |
| User code (functions) escapes or exhausts the host | QuickJS sandbox with CPU, memory and output caps |
| Replay, floods, brute force | Idempotency keys, rate limits, webhook auth |
| Imports and exports used for injection | CSV formula guard, file allow-list, size caps |

Browsers and apps are untrusted. The UI only hides things; the server re-checks every request, and the apps never hold the service key.

## Layers, and why there are two walls

Postgres holds the tenant wall (RLS, small invariant triggers); the NestJS service holds all business logic. Either wall alone would be enough for a correct service, and each covers the other's bugs. The only login is `wb_service`, which switches role per transaction (`apps/server/src/db/db.service.ts`). Why this split: [decisions](../decisions/README.md).

## 404 no-leak

`TenantGuard` answers 404 for a target that does not exist and for one in another workspace, through security-definer resolvers, so the two cases are indistinguishable. A table the caller cannot view also answers 404 `not_found` (`apps/server/src/modules/rows/query/access-scope.ts`). 403 is used only when the caller is known to belong (a missing permission, or `suspended`). Why 404 over 403: a 403 confirms the id exists (human decision of 2026-09-29, decisions (internal decision log)). Where specs still show 403 for foreign ids, the code wins.

## Fail-closed hidden columns

One contract in `apps/server/src/common/access/column-guard.ts` (`visibleColumns`, `stripHidden`, `assertReadable`, `assertWritable`) with levels in `column-levels.ts`. Every path uses it: row reads, writes, export, search, facets, group by, filters, sort, Realtime.

- A column missing from the access map is hidden. The lookup uses `Object.hasOwn`, so `constructor` or `__proto__` as a column key cannot read through the prototype.
- A role with no `view` action sees no column at all.
- Errors: `hidden_column` (used in a query), `column_hidden` (write), `column_read_only`.
- Search never matches hidden text; export stays inside the view scope. A hidden column cannot be used as a filter or sort to infer its values.
- `assertRow` orders `not_found`, `forbidden`, `row_scope` so a hidden row does not leak through another action's error.

Why fail closed: a new column type or a code path that forgets the contract must produce less data, not more.

## Outbound calls (SSRF)

`apps/server/src/common/http/ssrf.ts` and `transport.ts` guard every integration and webhook call.

- https only. The URL host and every DNS-resolved address are both checked. Cloud metadata addresses are always blocked.
- Redirects: same host only, at most 3.
- Caps: 1 MiB response, 30 s timeout, `Accept-Encoding: identity` (so a compressed bomb cannot bypass the size cap).
- `INTEGRATIONS_ALLOW_PRIVATE` opens private ranges for local development only; it is never set in a deployment.
- `render.ts` refuses path traversal in templated URLs and paths.

## Secrets

- Connector and Inflow secrets are sealed by the server's `SecretBox` (AES-256-GCM, one data key per workspace wrapped by a local or Cloud KMS key; `apps/server/src/common/secrets/secret-box.ts`) and only ciphertext is stored, in `private.secrets`. They are write-only: the API returns `has_secret`, never the value.
- `apps/server/src/common/http/scrub.ts` removes secrets from ledger rows, errors and logs. Secrets shorter than 4 characters are not scrubbed (they would mangle ordinary text). `AuditService` scrubs audit data too.
- Invitation tokens are stored as sha256 and redacted from logs.
- Database credentials and the secrets key (`SECRETS_KEK`) are only in the server environment.

## Files and storage

Files live on the server's local disk or in Google Cloud Storage (`STORAGE_BACKEND`), in the logical buckets `table-files` and `inflow-imports`. Storage is service-only: clients never get a bucket policy or credentials. The form file field uses the same table-files routes as a file cell: upload through `POST /v1/tables/:id/files/upload-url` (`uploadFieldFile` in `packages/core/src/files.ts`), open through `GET /v1/tables/:id/rows/:rowId/files/download-url` (`openStoredFile`). Downloads go through the service, which checks the row and the column first, then returns a short-lived signed URL (`apps/server/src/common/storage/storage.service.ts`). Why: a client-side storage policy would have to re-implement row scopes and column levels outside the service. Pinned by `apps/server/test/integration/storage.int-spec.ts`. Uploads use the `FILE_LIMITS` allow-list (25 MB cap).

## Realtime

Channels are private and carry ids only, never row data. The socket.io gateway checks workspace membership (and table read for table rooms) at connect, on every subscribe, on permission changes and in a periodic sweep. A subscriber then refetches through the API, which applies access. So a leaked event reveals at most that an id changed.

## Webhooks, idempotency, rate limits

- Webhook auth stores a bcrypt hash. Only failed attempts count against the rate limit, and a dummy comparison runs for unknown endpoints so timing does not reveal existence.
- Idempotency keys (`apps/server/src/modules/idempotency`) make retried writes safe. Planned, not built: the approved decision of 2026-10-01 is that a 502/504 on a non-idempotent operation is recorded as `unknown` and never retried automatically; `classify.ts` still lists 502 and 504 in `RETRYABLE_STATUS` (see [integrations](integrations.md)).
- Rate-limit buckets: `apps/server/src/common/rate-limit.ts`. Request bodies are capped at 1 MB.
- The read-your-writes inputs (`wb_lsn` cookie, `x-wb-min-lsn` header) come from the client: the browser keeps the cookie `wb_lsn_<ws>` and sends the `x-wb-min-lsn` header. `lsn.interceptor.ts` only checks the header's format; the value is clamped by `ReplicaRouter#clamp` (`apps/server/src/db/replica-router.ts`) before it picks a replica.

## Function sandbox and CSV

User functions run in QuickJS, not in the server's V8: 100 ms CPU, 16 MiB memory, 1 MB output. Details: `docs/reference/features/functions.md`. CSV export prefixes cells that start with `=`, `+`, `-` or `@` to stop formula injection.

## Accepted risks

- Suspended-while-subscribed: a member suspended mid-session keeps their realtime subscription until the gateway's next access recheck or its 5-minute sweep revokes it (`realtime.access.ts`). Only ids flow, and the API refuses them.
- `INTEGRATIONS_ALLOW_PRIVATE` and `ENABLE_MOCK_APIS` are platform-wide switches, meant for local and test stacks only.
- The seed uses fixed local passwords. It must never run against a real deployment.
- Rule 7: an access manager can grant to roles they do not hold.
- Owner and admin bypass row scopes.
- The scrubber does not match lowercase-hex, base64url or JSON-escaped forms of a secret.
- Invitation and audit rate limits are declared but not enforced: the code comment in `apps/server/src/modules/workspace/invitations.controller.ts` still says they wait on the rate-limit track.
- Saving a shared view drops filters the viewer cannot see (a known gap in the views track).
- Global search has a 5 s budget and gives no signal that later tables were skipped.
- Platform admin (break-glass, platform audit) is planned and not built; see [tenancy-and-access](tenancy-and-access.md#platform-roles-and-break-glass).
