# Platform administration

Feature tag: `platform-admin`. Plan: the track plan; frozen
names: the v3 interfaces plan section 12. Track X.
The job and queue service that runs the background work these routes act on is in [platform.md](platform.md); tenancy and
break-glass from the workspace side are in [tenancy.md](tenancy.md) and [access.md](access.md).

## Purpose

The platform operators (the people who run the installation, not a workspace's members) need to see every workspace, suspend
or delete one, watch the queues, and repair per-workspace database roles, without any implicit access to workspace data.
This feature is the **platform console** (`apps/admin`) and the `v1/platform` API behind it. It has its own roles and
permission keys, separate from the workspace permission catalog, and every change is written to a platform audit log.

## Behaviour

### Platform roles and permissions

A user is a platform member through one row in `platform_members` with one of three roles. The permission keys
(`packages/types/src/platform.ts`) are disjoint from the workspace keys and never appear in `GET /v1/permissions`:

| Role | Holds |
|---|---|
| `platform_viewer` | `view_platform` |
| `platform_admin` | `view_platform`, `manage_platform_workspaces`, `manage_platform_jobs`, `request_break_glass`, `manage_db_roles` |
| `platform_owner` | all seven: the above plus `delete_workspaces` and `manage_platform_members` |

`PLATFORM_PERMISSION_MIN_ROLE` derives the lowest role per key; the SQL helpers re-assert the same rank
(`private.platform_assert`), so the rule holds even if a route is mis-declared.

### The guard

`PlatformGuard` (`modules/platform/platform.guard.ts`) is a global guard that acts only on routes marked
`@PlatformRoute(permission, { action })`. In order:

1. The caller must be a signed-in **user** and not an internal token (`forbidden`); no session is `unauthenticated`.
2. An `x-wb-break-glass` header is refused (`bad_request`): break-glass opens tenant routes, never platform ones.
3. The role is read from the database on **every request** (`private.platform_role()`, no cache), so a grant, demotion or
   removal applies on the next request.
4. No role is `not_platform_member`; a role without the route's key is `missing_permission` with the key named; with
   `PLATFORM_REQUIRE_AAL2` set the session must be `aal2` (`mfa_required`), except on `GET /v1/platform/me`.

Each refusal writes a `denied.platform.<action>` audit row (coalesced per actor and action per minute, per hour for
`not_platform_member`); a failure of that write never changes the refusal. The guard never sets a workspace on the request:
a platform member reaches workspace data only through break-glass.

### Workspace lifecycle

`LifecycleService` runs each change in one transaction: the SQL helper `private.platform_set_workspace_status` (which
enforces the allowed transitions), two audit rows (the platform log and the workspace's own log) and a notification to the
workspace's owner and admins commit or roll back together.

- **Suspend / resume** (`manage_platform_workspaces`). Members cannot use a suspended workspace; its jobs are held, not lost.
  Resume reports `details.heldJobsOverMaxAge`: pending jobs older than `MAX_JOB_AGE` that a later retry would kill, which the
  operator retries in bulk.
- **Quotas** (`manage_platform_workspaces`): `rowsPerDay`, `maxSyncs`, `runsPerHour`, at least one per call. The quota row is
  created on first use; the audit row holds `{before, after}`.
- **Delete** (`delete_workspaces`). The workspace must be suspended and the caller types its slug back. Status becomes
  `deleting` with `purge_after = now() + WORKSPACE_PURGE_GRACE` (default 7 days).
- **Restore** (`delete_workspaces`): `deleting` back to `suspended`, until the purge starts.

### Purge

A tick enqueues `platform.purge_workspace` on `wb_platform` for a `deleting` workspace past `purge_after`
(`modules/platform/purge.handler.ts`, three-phase). It is idempotent and safe to repeat after a crash:

- **prepare** locks the workspace row and does nothing unless it is still `deleting` and due, so a restored workspace is never purged;
- **perform** (no transaction open) empties the workspace's storage prefixes, drops its data schema on a session-mode DDL
  connection, then deletes the large per-workspace tables in batches of 5000 rows;
- **finish** drops its queued messages, writes the tombstone audit row (the platform audit log has no foreign key to
  workspaces, so it outlives the workspace), then deletes the workspace row.

### Members and user lookup

`PlatformMembersService` goes through `private.platform_*` helpers only (the tables have no application policy). The helpers
lock the owner rows first, re-check the caller's rank, and the audit row is written between lock and effect. Rules: the last
platform owner cannot be demoted or removed (`last_platform_owner`); demoting a user to `platform_viewer` or removing them
revokes their live break-glass grants, and the audit row lists the revoked grants; if the effect differs from what the audit
row says, the whole transaction rolls back. User lookup (`manage_platform_members`) is an exact, case-insensitive email match:
zero or one row, never a prefix; the audit row holds a short hash of the address, never the address.

### Break-glass grants

A holder of `request_break_glass` opens a time-limited, read-only grant on a workspace (`reason` 10 to 500 characters,
optional `ticket`, `durationMinutes` 15 to 240, capped by `BREAK_GLASS_MAX_MINUTES`). The grant is then sent as the
`x-wb-break-glass` header on tenant routes; any non-read method is refused with `break_glass_read_only`. Hidden columns stay
hidden unless the grant asked for them and the **workspace owner** approved (`includeHidden`: approve, refuse, withdraw).
The workspace sees its grants under `GET /v1/workspaces/:ws/platform-access` and its owner (or `manage_workspace`) can revoke
one. Creating and revoking notify the workspace's owner and admins. Revoking an ended grant is idempotent.

### Per-workspace database roles

Each workspace has a NOLOGIN role `wb_ws_<workspace id as 32 hex digits>`. It holds exactly the application role's privileges
on that workspace's data schema (usage on the schema; select, insert, update on tables; usage on sequences; select on report
views; nothing on materialized views) plus default privileges so a later table is covered at once, and nothing anywhere else.
`db-roles.logic.ts` is pure: `evaluate` turns the catalog facts into a status and a list of problems, `repairPlan` builds the
statements. `DbRolesService` reads the facts and runs the statements through the DDL pool, in one transaction per action under
a per-workspace advisory lock. Every identifier derives from the one workspace id in the route; nothing is taken from the body.

- Status: `unknown` (never checked), `healthy`, `drifted`, `missing_role`, `error`. Problem kinds: `role_missing`,
  `schema_owner`, `table_not_granted`, `stray_grant`, `foreign_grant`, `default_privileges`.
- **check** (`manage_db_roles`) reads the catalog now, stores the verdict and changes nothing.
- **resync** (`manage_db_roles`) re-grants the expected privileges and revokes stray ones. A missing role is `conflict`: use recreate.
- **recreate-role** (`manage_db_roles`) creates a missing role, then resyncs; the body must repeat the role name (`confirmRole`).
- An hourly `db_roles.check` message per live workspace (`DbRolesCheckHandler`) stores the verdict and writes an audit row
  only when the status changed, so a healthy fleet adds no audit rows. Role creation and removal are SECURITY DEFINER
  functions from migration `0031_db_roles.sql`, taking only a workspace uuid.

### Health signals

`computeSignals` (`modules/platform/signals.ts`) produces one signal per condition that holds, none on a healthy system:
`queue_paused`, `dead_jobs`, `replica_out`, `cron_failed`, `db_role_drift`, `break_glass_active`, `purge_pending`. Overall
status is `down` when the primary does not answer, `degraded` while a warning or critical signal holds, else `ok`. Counts
only: no workspace id, name or payload.

### The console

`apps/admin` is a separate Next.js app. It signs in through the auth callback routes, asks `GET /v1/platform/me`, and shows
`/no-access` to a user without `view_platform`. Every role sees every screen; the role decides the actions on a screen
(`lib/actions.ts`, `workspaceActions`): active offers suspend, quotas, break-glass; suspended offers resume, quotas,
break-glass, delete; `deleting` offers restore only. The console only decides visibility; the server re-checks each action.
Destructive actions use a reason dialog (`reason-confirm-dialog.tsx`); delete also asks for the slug. Screens: Overview,
Workspaces (list and detail), Jobs (with dead letters), System, Database roles, Limits, Access grants, Members, Audit log.

`/db-roles` (SP1-03) lists every workspace's role with its last stored verdict (healthy, drifted, role missing, check failed,
not checked) and a filter, including "unhealthy". Every viewer can open **Details**: the problems of the last check, the live
grants per table against the expected ones, and the last role actions. With `manage_db_roles` a row offers **Check**, plus
**Resync** for a drifted or failed role, or **Recreate role** for a missing one (the server refuses a resync of a missing role).
Each goes through the reason dialog; recreate also asks for the role name typed back (`confirmRole`). **Check all** runs the
check on the listed roles one after another with one reason, then reports how many are healthy and which calls failed. Every
action is written to the platform audit log by the server (`platform.db_roles.checked|resynced|recreated`) and shows in Details.
No new API: the page uses the routes under `GET/POST /v1/platform/db-roles`. Check all is a client loop over the check route
(one audit row per workspace), not a bulk endpoint.

`/audit` **Export** (SP1-05) downloads the entries of a required date range (default: the last 24 hours) that match the page's
filters, as CSV or JSON Lines, newest first, in the same order and with the same ids as the viewer. The same dialog
(`@wb/core/audit-export-dialog`) is on the workspace audit page for users who hold `export_data` and `view_audit`.
`GET /v1/platform/audit/export?from&to[&action&actor&workspace&format=csv|jsonl]` is gated by `view_platform` (no new
platform permission, so a viewer can export what they can already read). Notes:

- It streams: pages of 200 are read with the viewer's keyset query and written as they arrive, so memory stays flat. The browser
  holds the finished file as a blob before saving it. Synchronous exports are capped at 50,000 rows (SP1-05a). Both routes
  answer 422 `validation_failed` (`details.max`, "narrow the date range") before any byte is sent: the workspace route counts
  first; the platform route pre-scans the same pages up to the cap plus one row (up to twice the reads near the cap). The
  refusal is audited (`audit.export_refused` / `platform.audit.export_refused`: reason, cap, range, format, number of filters,
  no values). The 1,000,000 generator ceiling remains for the background job.
- The platform export reads `private.platform_audit_list` with its `p_after` lower bound (the start of the range; added to the
  function in `0001_baseline.sql`, no migration), so the scan is bounded by the range via the `created_at` index. A selective
  filter (workspace, actor) is not index-served, so it still reads every row of the range.
- The **background job above 50,000 rows** exists for workspace audit (SP1-05b, see `tenancy.md`) and for platform audit (below).
- **Background platform export (SP1-05b, platform half).** `POST /v1/platform/audit/export-jobs` (body = the export query: range
  required, `format`, the viewer's filters) answers 202 with the job, for any range up to the 1,000,000-row ceiling (a longer one
  fails the job as `too_many_rows`; unlike the workspace route it is not counted at request time, because counting would read the
  whole range). Also `GET .../export-jobs` (own, newest 20), `GET .../export-jobs/:id`, `GET .../export-jobs/:id/download`
  (attachment, `no-store`) and `DELETE .../export-jobs/:id` (cancels, or discards a finished file). All need `view_platform`.
  - **No queue.** The job queue is workspace-scoped and the platform trail has no workspace, so the job is a row of
    `platform_audit_export_jobs` and its parts rows of `platform_audit_export_files` (global tables, like `platform_audit_log`; no
    workspace column, no tenant wall). `PlatformAuditExportRunner` takes it step by step: one step is one transaction, as the requester,
    that reads up to 20 pages of 200 rows after the stored cursor, stores them as parts and commits cursor, counts and parts
    together (and resets `attempts`). A request starts a driver in the API process; nothing a crash loses lives in memory.
  - **Restart safety.** A sweep (every 30 s in the API process, and after a refused step) calls
    `private.platform_audit_export_resumable`, which accepts only a transaction with no claims. It fails unfinished jobs whose
    requester left the platform team (`forbidden`), that nobody touched for 30 minutes (`abandoned`) or that were resumed 5 times
    without progress (`internal`), deleting their parts; every other unfinished job untouched for 60 s is leased to a driver
    (the new `updated_at` is the lease; `for update skip locked` keeps two API instances off the same job) and counted as an attempt;
    jobs this process is driving right now are passed as `p_skip` and never leased, so a healthy job does not run out of attempts.
    A job resumes exactly where its last committed step ended and produces the same file as an uninterrupted run.
  - **Private to the requester, and only while on the team.** The `own_rows` policy of both tables is `requested_by = auth.uid()` and
    `private.platform_rank('platform_viewer')`: no other staff member (owners included) can list, read, cancel or download it (404),
    and a person who leaves the team loses sight of their files at once (the route guard answers 403; the sweep fails the job).
    Removing a member (`private.platform_remove_member`) fails their unfinished exports at once (`forbidden`, parts freed, on the trail; the row lock also makes a finishing step wait, so it cannot leave a fresh expiry behind), deletes their finished files and marks those exports expired. A file part
    must carry its job's own requester (composite key `(job_id, requested_by)`), and the app role can update only the progress columns
    of a job (never `requested_by`, the range, the format or the filters).
    Each step runs as the requester, so `private.platform_audit_list` re-checks the role on every step.
  - Same limits as the workspace side: one unfinished job per person (409 `conflict`, `details.exportId`), 200 MB per file
    (`file_too_large`), 7 days to download, then `expired` (404). The 1 GiB cap of unexpired bytes is **across all staff** (429
    `quota_exceeded` at request, `quota_exceeded` for a step that would pass it), read and extended under one advisory lock. The
    parts of expired, failed and cancelled exports are deleted on the next request or step (`private.platform_audit_export_purge_expired`;
    the retention job is held).
  - Audited on the platform trail with counts, the range and the format only, never a filter value: `platform.audit.export_requested`,
    "export_completed", "export_failed" (`code`), "export_downloaded" (before the first byte), "export_discarded". A job failed by the
    sweep (no actor) or reaped at the requester's next request writes "export_failed" too (`code`, `rows`; the sweep's row has no actor
    and names the requester in `requested_by`). The workspace side writes `audit.export_failed` for a reaped job as well.
- Each export is audited: `platform.audit.exported` (platform) or `audit.exported` (workspace log) with the range, format,
  number of filters used, row count and `complete: false` when cut short. Filter values are never stored. A refused attempt is
  audited as a denial like any other platform action.
- Two platform exports at once per API instance; a third gets 429 `rate_limited` with `Retry-After: 30`. The workspace route
  has a per-caller bucket (6 per minute).
- Cells starting with `=`, `+`, `-` or `@` get a leading apostrophe in CSV (formula guard); JSONL is unmodified.

`/limits` (SP1-04) is read-only and shows what the API enforces: the token buckets (per workspace, per signed-in user, per API
key: capacity and refill per minute, read from the same config the limiter uses), the job settings (default concurrent
messages per workspace and queue, overrides, in-flight cap per worker, longest job age, queue depth above which producers
pause), the **Recent 429s**, and a **Workspace buckets** lookup (paste a workspace id, or press Show on a 429). Editing a
limit is out of scope. Notes:

- Recent 429s are recorded inside `RateLimitService.take` on denial, so they cover the global guard and the direct callers
  (execute, the two webhook limits, branding-host verification). They are kept in memory by each API instance (the newest 100,
  `rate-limit-events.ts`) and are lost on restart; with several instances the page shows the one that answered. Limiters that
  are not `RateLimitService` buckets (the per-IP flood limiters, the inflow bucket helper, the API-key auth lookup limiter) are
  not recorded. There is no storage for them (no migration). Entries name the bucket
  class (workspace, user, API key, or the route name), never a user or key id.
- Bucket fill is read per workspace, through the workspace's own claims (`withPlatformWorker`, role `platform_viewer`), because
  the bucket table's row-level security is by membership; there is no cross-workspace bucket list. Buckets touched in the last
  day, lowest fill first, top 100. Buckets whose capacity is set at the call site (routes, inflow, integrations, host verification) show n/a for fill and their token count as stored at the last update, not refilled since; the label names the kind (`Route export`, `Inflow connection …a1b2c3`, `Integration operation …a1b2c3`, `host verification`). User and API key ids
  are cut to their last six characters.
- Concurrency, in-flight and queue-depth-pause values are read from the environment of the API process the request reaches, not
  from the workers; if the workers run with other settings the page does not show it.
- Queue depth, per queue and per workspace, is already on the Jobs page (`/v1/platform/queues*`); Limits links to it.

`/jobs/outbox` (SP1-07, button on the Jobs page) lists, per workspace and queue, the **pending** and **dispatched** messages
in `queue_outbox` with the age of the oldest *due* pending message (the lag) and of the oldest dispatched one, busiest first
(top 100; a queue filter narrows it). Counts and ages only, never a message body. A message whose `available_at` is in the
future is waiting, not lagging, so it counts as pending but does not age the lag. Lag colours: under 1 minute fine, 1 minute
warning, 5 minutes problem. Read-only; replay and discard stay on the dead-letter page.

The workspace page has a **Usage** tab (SP1-07): rows per day (30 UTC days, `inflow_usage`) and runs per hour (720 hours,
`inflow_runs`, runs that never started are not counted) as line charts with the quota as a dashed line (a quota of 0 means
unlimited and draws none), a sentence under each chart naming the peak, its share of the quota and the total, and the
current sync count against `max_syncs`. Missing days and hours are zero-filled by the function. Notes:

- The backlog aggregate reads only live outbox rows (`pending`, `dispatched`), through the partial index `queue_outbox_depth_idx`;
  finished rows are not in it. Live rows are bounded by design: producers pause above the queue depth limit and the relay moves
  pending rows to dispatched, so even during an incident the scan is the live backlog, not the table's history. The result is
  capped at 200 workspace queues (the page asks for 100 and says when it is cut).
- The screen-reader data table behind a chart stops at 200 rows, so the 720-hour runs chart lists its first 200 hours there; the peak
  sentence under the chart covers the whole series.
- `inflow_runs_ws_created_idx (workspace_id, created_at)` was added to the baseline for the runs-per-hour read (no migration
  file); the EXPLAIN check requires it.
- Syncs show the current count only: no table keeps sync history, and this PR adds none.
- The two functions (`private.platform_outbox_backlog`, `private.platform_workspace_usage`) were added to
  `db/migrations/0001_baseline.sql` directly, with no new migration file (agreed with the coordinator).
- EXPLAIN check (`platform_outbox_usage.int-spec.ts`, with seq scans disabled so a tiny fixture table cannot hide a missing
  index): the usage days use the `inflow_usage` primary key `(workspace_id, day)`, the runs query the `inflow_runs` index led
  by `workspace_id` and `created_at`, and the backlog the `queue_outbox` partial indexes.

## Data model

All in `db/migrations/0001_baseline.sql` unless noted; none has an application read policy, access is through
`private.platform_*` functions.

| Table | Holds |
|---|---|
| `platform_members` | `user_id`, `role`, who granted it and when; a trigger (`keep_last_platform_owner`) keeps one owner |
| `platform_audit_log` | one row per platform action or denial: actor, action, target, workspace, reason, data, request id; no foreign key to workspaces |
| `platform_access_grants` | break-glass grants: workspace, user, reason, ticket, expiry, revocation, include-hidden decision |
| `platform_ticks` | deduplication of scheduled platform ticks (purge, db role checks) |
| `workspace_db_role_health` | last verdict per workspace: status, problems, `checked_at`, `repaired_at` |
| `workspace_quotas` | `rows_per_day`, `max_syncs`, `runs_per_hour` per workspace |

`workspaces.status` is `active`, `suspended` or `deleting`, with `status_reason` and `purge_after`. Migration
`db/migrations/0031_db_roles.sql` adds the role DDL functions, the hourly check fan-out, `private.platform_db_roles` and the
`db_role_drift` count. The data-model overview is in [data-model.md](data-model.md).

## API

All routes are under `v1/platform` and require a signed-in platform member; the permission column is the key the guard checks.

| Route | Permission | What it does |
|---|---|---|
| `GET /v1/platform/me` | signed in | role, permissions, `aal`; works with no role |
| `GET /v1/platform/workspaces`, `GET /v1/platform/workspaces/:id` | `view_platform` | list (`q`, `status`, keyset) and detail with counts, grants, db role, recent actions |
| `POST /v1/platform/workspaces/:id/suspend`, `/resume` | `manage_platform_workspaces` | lifecycle, reason required |
| `PUT /v1/platform/workspaces/:id/quotas` | `manage_platform_workspaces` | set quotas |
| `POST /v1/platform/workspaces/:id/delete`, `/restore` | `delete_workspaces` | schedule deletion (slug confirm), cancel it |
| `GET /v1/platform/audit` | `view_platform` | filters `action` (a prefix when it ends in a dot), `actor`, `workspace`, keyset |
| `GET /v1/platform/audit/export` | `view_platform` | required `from`, `to` (ISO with offset), the viewer filters, `format` csv or jsonl; streamed file, audited |
| `GET /v1/platform/members`, `PUT`/`DELETE /v1/platform/members/:userId` | `view_platform` / `manage_platform_members` | list, set role, remove |
| `GET /v1/platform/users?email=` | `manage_platform_members` | exact email lookup |
| `POST /v1/platform/workspaces/:id/access-grants` | `request_break_glass` | open a grant |
| `GET /v1/platform/access-grants` | `view_platform` | list by `state`, `workspace` |
| `POST /v1/platform/access-grants/:id/revoke`, `/request-hidden` | `request_break_glass` | end a grant; ask for hidden columns |
| `GET /v1/platform/db-roles`, `GET /v1/platform/db-roles/:id` | `view_platform` | health list (`status`, or `unhealthy`), detail with per-table grants |
| `POST /v1/platform/db-roles/:id/check`, `/resync`, `/recreate-role` | `manage_db_roles` | the three actions |
| `GET /v1/platform/outbox` | `view_platform` | outbox backlog per workspace and queue (`queue`, `limit` ≤ 200; 422 on a bad queue) |
| `GET /v1/platform/workspaces/:id/usage` | `view_platform` | quotas, sync count, 30 zero-filled days of rows and 720 hours of runs (404 unknown, 422 bad id) |
| `GET /v1/platform/limits`, `GET /v1/platform/limits/workspaces/:id` | `view_platform` | effective rate and job limits with the recent 429s of this instance; one workspace's buckets (422 bad id, 404 unknown) |
| `GET /v1/platform/system/health`, `/metrics` | `view_platform` | health with signals; short-window metrics |
| `GET /v1/platform/queues`, `/queues/:queue/workspaces`, `/jobs`, `/dlq/:queue` | `view_platform` | queue stats, per-workspace depth, jobs, dead letters |
| `POST /v1/platform/jobs/retry`, `/dlq/:queue/:msgId/replay`, `/discard` | `manage_platform_jobs` | retry up to 100 jobs; replay or discard a dead letter |

Job and dead-letter rows carry no payload, result or idempotency key; an error excerpt appears only under a live grant whose
hidden-columns decision is approved. Queue semantics are in [platform.md](platform.md).

Workspace side (`v1/workspaces/:ws/platform-access`): `GET` needs `view_audit`; `POST .../:id/revoke` is for the owner or
`manage_workspace`; `POST .../:id/hidden-columns` is the owner only (`not_pending` when nothing is waiting). These stay
available while the workspace is suspended.

### Further endpoints

Routes served but not tabled above (what each does; the OpenAPI document has the schemas):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/platform/jobs` | List platform jobs |
| GET | `/v1/platform/system/metrics` | System metrics |
| GET | `/v1/platform/queues/{queue}/workspaces` | Workspaces with work in a queue |
| GET | `/v1/platform/dlq/{queue}` | Dead-letter messages of a queue |
| POST | `/v1/platform/dlq/{queue}/{msgId}/replay` | Replay a dead-letter message |
| POST | `/v1/platform/dlq/{queue}/{msgId}/discard` | Discard a dead-letter message |
| POST | `/v1/platform/db-roles/{id}/resync` | Resync a workspace's database role |
| POST | `/v1/platform/db-roles/{id}/recreate-role` | Recreate a workspace's database role |
| POST | `/v1/platform/workspaces/{id}/resume` | Resume a suspended workspace |
| POST | `/v1/platform/access-grants/{id}/request-hidden` | Request hidden columns on an access grant |
| GET | `/v1/platform/audit/export-jobs/{id}` | Status of a platform audit export |
| DELETE | `/v1/platform/audit/export-jobs/{id}` | Cancel or delete a platform audit export |
| GET | `/v1/platform/audit/export-jobs/{id}/download` | Download a platform audit export |

## Modules and components

- `apps/server/src/modules/platform/`: `platform.module.ts`; `platform.guard.ts`, `platform-route.decorator.ts`,
  `platform-audit-denied.interceptor.ts`, `platform-audit.service.ts`; controllers `workspaces.controller.ts` (also the audit
  route), `members.controller.ts`, `access-grants.controller.ts`, `db-roles.controller.ts`, `jobs.controller.ts`,
  `limits.controller.ts`, `system.controller.ts`, `me.controller.ts`, `workspace-platform-access.controller.ts`; services `lifecycle.service.ts`,
  `members.service.ts`, `access-grants.service.ts`, `db-roles.service.ts`, `limits.service.ts`, `system.service.ts`; handlers `purge.handler.ts`,
  `db-roles.handler.ts`, `grant-expired.handler.ts`; pure logic `db-roles.logic.ts`, `limits.logic.ts`, `db-roles.facts.ts`, `signals.ts`,
  `break-glass.ts`.
- `apps/server/src/modules/platform/platform-routes.check.ts` lists the platform routes so a route without `@PlatformRoute` is caught.
- `packages/types/src/platform.ts`: roles, permission keys, every request and response schema.
- `apps/admin/src/app/`: console pages (the `(console)` route group), plus `login`, `auth`, `no-access`; `apps/admin/src/components/`
  (tables, dialogs, `workspace-actions.tsx`); `apps/admin/src/lib/` (`nav.ts`, `actions.ts`, `errors.ts`).
- `scripts/platform-bootstrap.mjs`: creates the first platform owner from outside the server.

## Limits

- Break-glass `durationMinutes` 15 to 240, further capped by `BREAK_GLASS_MAX_MINUTES`; grants are read-only.
- `reason` is 10 to 500 characters on lifecycle, member and database role actions; job retry takes 1 to 500 characters and up to 100 ids.
- Audit export: range required, at most 50,000 rows synchronously, two concurrent platform exports per instance.
- List `limit` is 1 to 200; database roles default to 50; the role detail shows the last 20 role audit entries.
- Quotas: `rowsPerDay` up to 100 million, `maxSyncs` up to 10 000, `runsPerHour` up to 1 million.
- `WORKSPACE_PURGE_GRACE` defaults to 7 days; purge deletes in batches of 5000 rows.
- A role facts read has a 20 second statement timeout.
- `PLATFORM_REQUIRE_AAL2` is off unless set to the literal `true`; the module warns at startup when it is off in production.

## Errors

Codes come from `packages/types/src/errors.ts`. Auth and gate: `unauthenticated`, `forbidden` (internal token or non-user),
`bad_request` (break-glass header on a platform route), `not_platform_member`, `missing_permission` (names the key),
`mfa_required`. Lifecycle: `confirmation_mismatch` (wrong slug or role name), `workspace_not_suspended`,
`invalid_workspace_transition`, `purge_started` (restore after the purge began), `workspace_deleting`. Members:
`last_platform_owner`. Database roles: `conflict` (missing role on resync), `ddl_lock_timeout`, `invalid_cursor`.
Break-glass and workspace side: `break_glass_read_only`, `not_pending`. Common: `not_found`, `validation_failed`.

## Extension points

- **A new platform route**: add the permission to `PLATFORM_PERMISSION_KEYS` only if no existing key fits, give it a minimum
  role in `PLATFORM_ROLE_PERMISSIONS`, mark the handler `@PlatformRoute(key, { action })`, have it write its audit row in the
  same transaction as the effect, and add it to the route check.
- **A new database role problem**: add the kind to `DbRoleProblemSchema`, detect it in `evaluate` and fix it in `repairPlan`
  (both pure, covered by `db-roles.logic.spec.ts`).
- **A new health signal**: add a count to `SignalInput` and a branch in `computeSignals`; keep it counts-only.
- **A new console screen**: add a page in the console route group, an entry in `lib/nav.ts` and gate its actions in `lib/actions.ts`.

## Tests

Integration (`apps/server/test/integration/`): `platform_gate.int-spec.ts`, `platform_workspaces.int-spec.ts`,
`platform_workspaces_read.int-spec.ts`, `platform_members.int-spec.ts`, `platform_audit.int-spec.ts`, `platform_audit_export.int-spec.ts`,
`platform_db_roles.int-spec.ts`, `platform_limits.int-spec.ts`, `platform_outbox_usage.int-spec.ts`, `platform_jobs.int-spec.ts`, `platform_system.int-spec.ts`, `platform_purge.int-spec.ts`.
Contract: `apps/server/test/contract/platform.contract-spec.ts`. Unit specs sit beside the sources
(`platform.guard.spec.ts`, `db-roles.logic.spec.ts`, `limits.logic.spec.ts`, `rate-limit-events.spec.ts`, `signals.spec.ts`, `break-glass.spec.ts`) and in `apps/admin/src/lib/`
(`actions.test.ts`, `gating.test.ts`, `nav.test.ts`, `db-roles.test.ts`, `limits.test.ts`, `usage.test.ts`). E2E: `scripts/e2e/tests/platform-admin/outbox-usage.e2e.ts` (seeded outbox rows and usage show on the page, queue filter, peak sentence, 30-row chart table, axe and no sideways scroll at 375/1024/1440); `scripts/e2e/tests/platform-admin/db-roles.e2e.ts`
(drift shown, resync fixes it and both actions are audited; recreate needs the typed role name; a viewer has no action buttons;
375/1024/1440 with axe), `limits.e2e.ts` (configured values shown, a forced 429 on the `api-keys` route appears with its workspace, Show opens the buckets, a viewer can read, 375/1024/1440 with axe). `audit-export.e2e.ts` (export with the page filter, the export shows in the next one, range required and ordered, a viewer can export, 375/1024/1440 with axe). Workspace side: `apps/server/test/integration/audit_export.int-spec.ts`, `apps/server/src/modules/workspace/audit-export.spec.ts`, `packages/core/src/audit-export.test.ts`.
