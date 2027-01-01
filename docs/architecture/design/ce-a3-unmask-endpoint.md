# CE-A3 A3.3b: the audited unmask endpoint (build design)

Status: proposed, for design review. Refines `ce-a3-masking.md` §6 against the code as it stands after A3.3a (#79). Nothing is built.

## 1. Contract

`POST /v1/tables/:tableId/rows/:rowId/columns/:key/unmask`, body `{reason: string}` (strict), answer `200 {value}` with
`Cache-Control: no-store`. One cell per call. `value` is the stored cell value in its normal JSON form (a number stays a
number); the mask format never applies to the answer.

Who can call: a signed-in **user** actor (session) that can view the row, sees the column as `masked` on that row, holds
`unmask_data` (nobody holds it implicitly, owner and admin included, SP-CB-09: it comes only from a role that lists it) and is inside the rate limit. Nobody else: no API key, no engine actor
(workflow, rule, sync), no break-glass reader. The refusals fall out of the checks below and each has a test.

## 2. Checks, in order (fail closed)

| # | Check | Refusal | Audit |
|---|---|---|---|
| 0 | actor is `kind: 'user'` with a `userId`, no `apiKeyId` | `403 forbidden` | none |
| 1 | table readable and caller can `view` the row (table action + `rowPredicate.view`) | `404 not_found` | none |
| 2 | column exists and the effective level **on this row** is exactly `masked`: `maskedColumnsAfterLocks`, so a state lock that hides it per row counts as hidden | hidden or unknown → `404 not_found`; read/edit → `400 not_masked` | none |
| 3 | caller holds `unmask_data` | `403 missing_permission {permission: 'unmask_data'}` | `data.unmask_denied {reason: 'missing_permission'}` |
| 4 | rate limit | `429` + `Retry-After` | `data.unmask_denied {reason: 'rate_limited'}` |
| 5 | `reason` trimmed, 10–500 chars, and does not contain the masked value (or, for values of 6+ chars, its last 4+ chars), case-insensitive | `422 invalid_reason` | `data.unmask_denied {reason: 'invalid_reason'}` (the text itself is **not** stored) |
| 6 | success | `200 {value}` | `data.unmask` |

Why the actor check is a step of its own and why the others fall out anyway: an API-key actor and a break-glass reader
resolve a masked column to `hidden` (`apiKeyAccess`, `breakGlassAccess`), so step 2 already answers `not_found`; step 0 makes
that explicit and cheap, and guards against a future change to those resolvers. The engine actor never reaches a controller.

**Change from the §6 order:** the rate limit moves before the reason check (§6 had reason first). Otherwise an authorised
caller can send unlimited malformed reasons, each writing a denial row, and probe the leak check for free. Every attempt that
reaches step 3 therefore costs a token.

The denial audit for a refusal at 3–5 is written in its own transaction after the refusal rolled back (the pattern of
`member.attributes_denied`), and a failing audit write never replaces the error owed to the caller. Denials at steps 0–2 write
nothing: they carry no information the caller did not already hold and would let a prober fill the log.

## 3. Rate limit

Existing `RateLimitService.take(ws, key, {capacity, refillPerMinute})`, two buckets per user: `unmask:h:<userId>` (capacity
30, refill 0.5/min) and `unmask:d:<userId>` (capacity 200, refill 200/1440 per min). Take the hour bucket, then the day
bucket; if the day bucket denies, `refund` the hour token. `Retry-After` is the larger wait. The caps are constants in v1. A
per-workspace lowering (§6 "a workspace can lower") is **deferred**: it needs a settings field and UI, and the fixed caps are
already the safe ceiling. Registered as a follow-up.

A denied or failed attempt keeps its token (the cost of probing); only the cross-bucket refund above gives one back.

## 4. Success path

One `withTenant` transaction:
1. re-read the row and the stored cell value for the one column under the caller's access (same path as `rows.service.get`,
   but fetching the raw cell instead of rendering the mask) so a row deleted or hidden since step 1 fails `not_found`;
2. write `data.unmask` (`targetType: 'row'`, `targetId: rowId`, data `{tableId, rowId, columnKey, reason, actorKind}`) **before
   returning the value**; if the audit write throws, the transaction rolls back and no value leaves;
3. commit, then answer. The value is never in the audit data, logs, metrics or the error body.

`reason` is stored as typed (trimmed) in the audit row: it is the accountability record. The leak check in step 5 is what stops
the value reaching it.

## 5. What the endpoint must not leave behind

- **Idempotency:** replay is opt-in (`@Idempotent`); the route is not decorated, and a test sends an `Idempotency-Key` and
  asserts nothing is stored/replayed. A replay store would keep the value.
- **Logging:** request logging serialises url/method only (no body); the response is never logged. A test pins that the value
  and reason do not appear in the captured log lines for the route.
- **Caches:** `Cache-Control: no-store`, `Pragma: no-cache`; the access cache is per request and holds no values.
- **Events/jobs/search/ledger:** nothing is emitted; no `row.updated` or realtime message.
- **Metric:** §6 named `wb_unmask_total{workspace}`, but `MetricsService` states that no label carries a workspace id or slug.
  Use `wb_unmask_total{outcome}` with `outcome` in `ok | denied | rate_limited | invalid_reason`; per-workspace spikes are
  read from the audit log (`data.unmask`, `data.unmask_denied`), which the console audit page already lists and exports.

## 6. Types, errors, docs

- `packages/types`: `UnmaskRequestSchema` (`z.strictObject({reason})`), `UnmaskResponseSchema` (`{value: CellValue}`);
  new error codes `not_masked` (PT400) and `invalid_reason` (PT422) in `errors.ts`, the frozen list in `contracts.test.ts` and
  `ERROR_TITLES`. `missing_permission` and `not_found` exist. Exports sorted into `FROZEN_EXPORTS`.
- API-key scope enum: **unchanged** (decided in #79). A key is refused by step 0, not by a scope.
- `docs/reference/features/access.md` (endpoint, order, limits, audit shapes), OpenAPI via the existing controller decorators.
- Lane: the controller and service live in `modules/rows` or a new `modules/access/unmask.*` (preferred, inside L4); only the
  controller registration touches `rows.module` / `access.module`, flagged in the PR.

## 7. Tests (failing first, `[security] [access]`)

New `access_unmask.int-spec.ts`:
- success: masked reader with `unmask_data` gets the stored value; exactly one `data.unmask` row with the reason and without the
  value; headers `no-store`.
- each refusal in §2 with its status/code and its audit (or none), including: unmask_data without the masked level
  (`not_masked`, `not_found` for hidden), a state-locked cell, a row the caller cannot view, a row of another table.
- the actor matrix: API key, break-glass reader, workflow/engine actor are refused with no audit row for steps 0–2.
- reason rules: too short, too long, contains the value, contains the last 4 of a 6+ char value, value under 6 chars not
  checked, whitespace-only; the stored denial row has no reason text.
- rate limit: 31st call in an hour → 429 and a denial row; day bucket refunds the hour token; limits are per user.
- audit failure: force the audit insert to fail (revoke/throw) → no value in the response, no partial state.
- no leakage: idempotency key not replayed, value absent from captured logs, from `audit_log.data` and from the metrics text.
- numeric and email-masked columns return the typed value.

## 8. Slicing

- **A3.3b-1** (this design + review).
- **A3.3b-2** types, errors, service, controller, tests, docs (one PR; the service is small once the checks are written).
- A3.4 (UI: reveal button, reason dialog, a11y at 375/1280) and A3.5 (console audit rendering) stay in other lanes.

## 9. Questions for review

1. Rate limit before reason (changed from §6): agreed?
2. `wb_unmask_total{outcome}` instead of `{workspace}`: agreed?
3. Deferring the per-workspace lowering of the caps: agreed?
4. Should a successful unmask by an admin/owner on a row they themselves created or own be exempt from the reason? Proposed **no**: the reason is the accountability record for everyone.

## 10. Review decisions (Opus review of this note)

Build requirements, in addition to §1–§9 (Q1–Q4 defaults accepted):

1. **Denial rows are bounded.** Before writing `data.unmask_denied` take a small per-user denial bucket (`unmaskdeny:<userId>`, capacity 20, refill 20/hour); past it the refusal is still returned but no row is written, and the metric still counts it.
2. **Workspace ceiling now.** A fixed bucket `unmask:ws` of 1000 reveals a day per workspace, taken with the user buckets (429 when empty). Only the per-workspace *lowering* stays deferred.
3. **Step-up.** The audit row records `aal`. A user with 2FA enrolled must be at `aal2` (else the existing `mfa_required`); a user without 2FA is allowed and the docs say so.
4. **Check-then-use closed inside the transaction.** In the §4 transaction the column level on the row and the `unmask_data` permission are re-resolved, the row is re-read `for share`, and the leak check runs against that re-read value.
5. **Tests added to §7:** 40 parallel calls → exactly 30 `200`, the rest `429`; unmask racing a row delete, a level change to read/hidden, or a cell update (the value returned is the value read in the audit transaction); `wb_app` cannot UPDATE or DELETE `data.unmask` rows; `422`/`429`/`403` bodies never echo the reason or value; the route carries no `@RequirePermission` and no `@AuditDenied` (pinned by a test).
6. **Leak check** also compares digit-only and alphanumeric-only forms and canonical numbers. The docs say a reason may carry other masked values.
7. **Audit properties stated in docs:** no hash chain (not tamper-evident beyond DB roles), retention follows `audit_log` (cascade on workspace delete).
8. **Metric** also counts refusals at steps 0–2 (`outcome: 'refused'`).
9. **A3.4 UI requirements (other lane):** auto-hide after 30 s, on blur and on route change; the value is never in the React Query cache, persisted state, URLs, analytics or Sentry; no copy button (or an audited one); the reason dialog shows the 10–500 bounds.
