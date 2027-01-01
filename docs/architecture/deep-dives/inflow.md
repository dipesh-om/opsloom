Code is the source of truth; details per feature are in `docs/reference/features/inflow.md`.

# Inflow

Inflow brings outside data into generated tables. A **connection** holds a connector's config and secret, a **sync** maps
one stream of a connection onto one table, and a **run** is one execution of a sync. Sources are a pulled REST API, an
uploaded CSV, an inbound webhook, and (planned, Track H) SaaS connectors such as Google Sheets. This page explains how the
pieces fit and why; limits, endpoints and error codes are in `docs/reference/features/inflow.md`. Code:
`apps/server/src/modules/inflow/`. Decision log: [architecture decisions](../decisions/README.md).

## Shape

```mermaid
flowchart LR
  S[source: REST page, CSV chunk, webhook body] --> F[filters JSONLogic]
  F --> M[mapping + Function transforms]
  M --> U[upserter]
  U --> RW[RowWriter, origin inflow]
  RW --> E[rows.upserted event]
```

Every write goes through `RowWriter` with origin `inflow`, so validation, history, unique keys, column levels and row
events behave as for any other writer. Inflow owns no row-writing logic of its own beyond deciding insert, update or
unchanged. Reason: one writer means one set of rules, and an import can never write something the grid would refuse.

## Connectors and the registry

A connector implements `InflowConnectorImpl` (`apps/server/src/modules/inflow/registry/connector.ts`): a manifest (auth
kinds, config schema, streams with record path and pagination), `fetchPage`, and `test`. `InflowRegistry` holds them; the
built-ins are `rest`, `csv` and `webhook`. `GET /v1/inflow/connector-types` serves the registered manifests (the registry is
code, not a table). Connectors fetch only through the injected `InflowHttp`, which uses the shared guarded transport
(SSRF guard on every resolved address; see [integrations.md](integrations.md)) and sends credentials only to the origin of
`config.baseUrl`, so a hostile `Link` header cannot redirect a secret elsewhere.

Secrets are write-only, sealed by `SecretBox` into `private.secrets` under `inflow:<ws>:conn:<id>`, read on demand in a short transaction and never while an
upstream call is open. Changing the origins a secret is sent to clears it, as for integrations.

## Sync definition and mapping

A sync carries trigger (`schedule`, `webhook`, `manual`), mode (`full` or `incremental`), mapping, filters, an upsert key and
a delete policy. Constraints are checked at save time, not run time: a webhook sync must be incremental with `keep`; only a
full sync may `mark` or `delete` (a partial view cannot say what is missing); the upsert key must be a `unique` column whose
index is finished (`409 upsert_key_not_ready`).

Mapping is `{source: "$.path", columnId, transform?}`. A transform is a Function pinned to a published version, so a later
Function edit cannot change an existing sync. The source record schema, transform output schemas and target column types
are type-checked at save time (`422 type_mismatch`). Filters are JSONLogic with an operator allow-list and are evaluated by
the `json-logic-js` library in `apps/server/src/modules/inflow/mapping/mapping.ts`, the one exception to "logic only
through `@wb/forms/logic`" (see below).

## Runs: a chain of pages

A run is a chain of `inflow.page` queue messages (`inflow.csv_chunk` for CSV), one page per message. A partial unique index
allows one active run per sync (`409 sync_running`). Each page uses the three-phase protocol (the same one engine jobs use,
see [engine.md](engine.md)):

1. **prepare** (transaction): capacity check, lock the run, skip a page already `committed`, take a rate token, read the
   page's stored cursor from `inflow_run_pages`.
2. **perform** (no transaction): fetch **by that stored cursor**, filter, map, run transforms.
3. **finish** (transaction): re-lock, upsert through `RowWriter` under a savepoint, write error rows and counters, mark the
   page `committed`, publish one `rows.upserted`, enqueue page `n+1` (its cursor row inserted in the same transaction).

Why this shape: a worker that dies between perform and finish leaves the page `pending` with the same cursor, so redelivery
re-fetches the same page and commits it once; a message delivered twice finds the page `committed`. The page ledger row is
the fence, and no transaction is open across the upstream call. Rows are written per row under a savepoint, so one bad row
becomes a stored error (at most 1,000 per run, scrubbed) and the rest commit.

**Incremental cursor.** `cursor_after` is the maximum value seen; the sync's `cursor_value` moves only when the run
`succeeded`. A partial run moves no cursor and deletes nothing, so a failed row is retried on the next run instead of being
skipped forever.

**Delete policy** (full mode, clean run only): rows the sync owns (`_source_id`) that the run did not see
(`_last_seen_sync_run`) are archived (`mark`), or archived then purged by a `purge_rows` job (`delete`). Archive first so
rows leave the UI at once and a source that brings a key back restores it. There is no guard for an empty source (an empty
full run under `mark` or `delete` archives everything the sync owns), and the purge has no archived-only guard; both are open
points in the feature doc.

**Backpressure and quotas.** `assertCapacity` pauses a run (re-send after 30 s, no attempt spent) when the workspace's queue
depth is high, so Inflow cannot starve the engine's queues. Quotas (`max_syncs`, `runs_per_hour`, `rows_per_day`) live in
`workspace_quotas`; no row means no limit.

**Reaper.** `private.reap_stale_inflow_runs()` runs from the 5-minute `wb_maintenance` cron and fails a run with no progress
for 15 minutes **and** no message left in the queue, so a run waiting on a long `Retry-After` is never reaped but a lost
one is seen within 15 minutes plus one tick.

## Schedule

`scheduleCron` is a five-field UTC cron (six fields, aliases and extensions refused). The `wb_due_syncs` cron (every minute)
calls `private.enqueue_due_syncs()`: for each enabled schedule sync whose `next_run_at` has passed and which has no active
run, it inserts a `queued` run (`for update skip locked`) and clears `next_run_at`. `next_run_at` is recomputed only when a
run ends, so a schedule never overlaps itself and never piles up runs.

## CSV

Upload goes straight to the private `inflow-imports` bucket through a signed URL (clients never read Storage); a second call
starts the run. Each chunk is a ranged download of up to 5,000 records and 16 MiB, so one chunk is in memory at a time. The
reader is a hand-written byte-level tokenizer; a malformed row is one failed row with a line number and no cell content.
CSV and webhook syncs cannot be scheduled or run manually (nothing to fetch), they run when data is pushed.

## Webhook receiver and its rate limits

`POST /v1/inflow/webhooks/:syncId` is public. `setup.ts` reads the path as raw bytes (1 MB) so the signature covers exactly
what was sent. The sync id selects the tenant (`private.inflow_webhook_target`); unknown, disabled or other-tenant ids are
all `404` before any secret work, so ids cannot be probed.

- **Auth**: `x-wb-signature: sha256=<hex>` (HMAC of the raw body, constant-time compare) or `x-wb-secret` (bcrypt hash). The
  plaintext is kept (sealed by `SecretBox`) only because HMAC needs it.
- **Idempotency**: a receipt row per `(sync, key)`. A signed call is keyed by the body hash and ignores `Idempotency-Key`,
  because the HMAC covers only the body; a replay returns 202 with zero counts. There is no signed timestamp, so an
  identical later body is treated as a replay.
- **Processing** is one worker transaction under a per-sync lock (`FOR NO KEY UPDATE NOWAIT`, retried for about 200 ms, then
  `429`), capped at 250 records per call.
- **Rate limits** (in order): per client IP (IPv6 by /64) and a global in-process bucket before any database access; a
  per-sync accepted-call bucket (600 per minute, refunded when refused for contention); a per-sync failed-credential bucket
  (600 per minute); a concurrency gate (4 per workspace, a pool-derived cap per process) and the queue capacity check, both
  `503 queue_backpressure`.

**Rate limit decision.** The human decision of 2026-10-01 (webhook limits count failed attempts only, so forged traffic
cannot lock out the real sender; see
the human decision log (internal)) was
written for Track D's invoker webhook and is built there (see [engine.md](engine.md)). Inflow matches it for signed calls:
the auth bucket is charged only when the signature check fails. It differs for the `x-wb-secret` mode: that bucket is
charged before the bcrypt comparison (so the CPU cost is bounded) and not refunded on success, so a sender using the secret
header counts toward it on every call. Accepted calls are separately limited per sync. Limiter and gate state are per
process; a deployment needs `IDENTITY_TRUSTED_PROXIES` (Express `trust proxy`) set to its proxy addresses and an edge rate limit.

## Preview and schema inference

`POST /v1/inflow/syncs/:id/preview` maps at most 20 rows and writes nothing (no rows, runs, pages, events or cursor). It strips
columns the caller cannot see (replacing a source field that feeds one with `[hidden]`) and is metered because it calls the
upstream with real credentials. `POST /v1/inflow/infer-schema` guesses a `TypeSchema` from up to 1,000 sample records.

## Alerts

A run ending `failed` or `partial` writes an `inflow.run.<status>` event and a notification to every active member holding
`manage_inflow`, in the ending transaction, so an alert exists if and only if the status does. The body carries the error
**code** only, never upstream text, which may echo secrets. Delivery goes through the `INFLOW_NOTIFIER` port.

## Rules engine and Inflow

The rules engine (spec the internal design notes, reference `docs/reference/features/rules.md`) is
built. A sync's mapping accepts a transform `{rule, pin?, inputs?}` or `{expression}` (strict mode, beside the function
transform), a filter may call `{rule: [...]}`, and `asOf` names the date that picks the rule version (migration
`0017_inflow_sync_as_of`). The filter itself still runs on `json-logic-js` behind the operator allowlist (the `inflow`
dialect), not on `@wb/logic` legacy mode: forms and workflow conditions switched in Task 66 but Inflow waits for the D4
`--db` compatibility check (its script has been retired) and a rewrite of any filter whose answer would change
(see [engine.md](engine.md#rules-engine-built-side-by-side-until-the-inflow-check)).

## Extending

New connector: implement `InflowConnectorImpl`, register it from a module's `onModuleInit`. `fetchPage` must be safe to repeat for the same page. New alert destination: provide
`INFLOW_NOTIFIER`. Full contract in `docs/reference/features/inflow.md`.
