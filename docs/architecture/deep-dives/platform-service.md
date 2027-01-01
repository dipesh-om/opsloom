# Platform service

Code is the source of truth; details per feature are in `docs/reference/features/platform.md`.

`apps/server` is a NestJS service that owns the `/v1` API. The database is thin (tables, RLS, triggers for invariants); logic lives here ([the architecture decisions](../decisions/README.md)). Why: the service can be tested, versioned and scaled without migrations, and the security wall stays in the database where a service bug cannot bypass it.

## Layout

- `apps/server/src/modules/` (one folder each): access, auth, collab, engine, forms, functions, health, idempotency, inflow, integrations, jobs, ratelimit, realtime, rows, tables, tenant, transitions, workspace.
- `apps/server/src/common`: ports (`db`, `jobs`, `access`, `storage`), `error.filter.ts`, `lsn.interceptor.ts`, `request-context.ts`, `zod.pipe.ts`, `contract.ts`. Modules depend on ports, not on each other's tables (for example `modules/rows` never reads engine tables).
- `apps/server/src/db`: `db.service.ts`, `ddl-pool.ts`, `replica-router.ts`, `after-commit.ts`, `pre-commit.ts`, `lsn.ts`, `pg-errors.ts`.
- `apps/server/src/config/env.ts`: validated environment.

`main.ts` builds the app with `bodyParser: false`; `setup.ts` installs the request-context middleware, a raw body for `/v1/inflow/webhooks` (HMAC is over exact bytes), a 1 MB JSON limit, and CORS limited to the builder and ops origins. CORS exposes `x-request-id`, `idempotent-replayed`, `x-wb-lsn`, `x-wb-workspace` and `content-disposition`, which the browser client reads ([data-fetching.md](data-fetching.md)).

## Request pipeline

`apps/server/src/app.module.ts` registers, in order:

1. `JwtGuard`: verifies the ES256 bearer token against the JWKS (issuer and audience checked, UUID `sub`, anonymous users refused). A JWKS outage is 503 `not_ready`, not 401. `@Public()` skips it; `@Internal()` routes accept only the internal token and map to a system actor, and a user JWT is refused there.
2. `TenantGuard`: resolves the workspace from the route (id or slug) or from an entity id via `private.entity_workspace`, inside `withUser`. Unknown or foreign is 404 `not_found`, never 403, so existence is not leaked. Suspended is 403 `suspended`. It fills the request context with the workspace, the actor's roles and attributes. A system actor is confined to its token's workspace.
3. `RateLimitGuard`: after tenancy, a global `api` bucket then the route's `@RateLimit` bucket. Denied is 429 `rate_limited` with `Retry-After`.
4. Interceptors: `IdempotencyInterceptor` (checks and replays for `@Idempotent` routes) and `LsnInterceptor` (reads `x-wb-min-lsn` on GET, echoes `x-wb-lsn` and `x-wb-workspace`).
5. `PlatformErrorFilter` renders every failure as the `{code, message, details}` envelope from the catalog in `packages/types/src/errors.ts`.

Guards run in this order so an unauthenticated caller costs no database work, and a caller who is not a member learns nothing from rate-limit or validation errors.

Idempotency is bound inside the handler's own transaction: `IdempotencyService.bind` runs first, and a pre-commit hook stores the response. The key and response therefore commit or roll back together with the work. A different request hash under the same key is 422 `idempotency_mismatch`; an in-flight duplicate is 409; stored responses live 24 h.

## DbService: one transaction, one settings statement

`apps/server/src/db/db.service.ts` is the only way to reach the database. Each wrapper opens one transaction and applies a single `set_config(..., true)` statement (role, JWT claims, `wb.origin`, `wb.actor`, request id). Nothing is session-level, so a reused connection carries no state into the next transaction. The server talks to Postgres through `DbService` and its pools (`pg` with Kysely), connecting as `wb_service` and switching role per transaction; DDL uses its own session-mode `DdlPool`.

| Wrapper | Role | Use |
| --- | --- | --- |
| `withUser` | `wb_app`, no workspace | tenant resolution, account-level reads |
| `withTenant` | `wb_app` | all workspace work; RLS applies; records the commit LSN after a write |
| `withTenantRead` | `wb_app`, `read only` | routes marked replica-ok; picks a replica by min LSN |
| `withWorker` | `wb_app`, JWT claim role `wb_worker` and the workspace id | jobs and realtime sends for one workspace |
| `withDdl` | `wb_ddl` on a session-mode pool | schema changes; see [tables-and-query.md](tables-and-query.md) |
| `withQueue` | `wb_app`, empty claims, no actor | cross-workspace outbox helpers only (`private.queue_outbox_depths`) |

Why separate roles: RLS is the wall, so request code runs as a role that cannot bypass it. `wb_ddl` is used only for DDL because it needs a session-mode connection (advisory lock plus `CREATE INDEX CONCURRENTLY`).

Hooks: `beforeCommit` runs after the callback and before COMMIT (queue-ready flags, idempotency bind). `afterCommit(tx, fn)` runs once after COMMIT with the connection released, and is dropped on rollback or on a retried attempt that did not commit. It is not durable: a crash loses it, so guaranteed work goes through the jobs outbox (the internal decision log). A throwing callback is logged only.

## Read-your-writes and replicas

After a write, the response carries `x-wb-lsn`. The client echoes the highest LSN it has seen as `x-wb-min-lsn` on GETs. `ReplicaRouter` (`apps/server/src/db/replica-router.ts`) picks a replica only if it has replayed past that LSN and is healthy; otherwise the primary. The client value is never trusted: the router clamps it to the primary's. A request that already wrote always reads the primary. During a column-type swap, `data_tables.ddl_in_progress` forces primary reads for that workspace. A connection error on a replica retries once on the primary and marks the replica down.

## Jobs on the outbox and BullMQ

`apps/server/src/modules/jobs` is a transactional outbox (`public.queue_outbox`) relayed to BullMQ by `OutboxRelay`. `JobsService.enqueue(tx, msg)` inserts inside the caller's transaction, so a job exists if and only if the work committed.

| Queue | Carries |
| --- | --- |
| `wb_jobs` | invoke, webhook, notify, create_row, update_row, connector, fire_transition, timer |
| `wb_events` | `row.*`, `inflow.run.*`, `rows.upserted` |
| `inflow_jobs` | Inflow page, CSV chunk, finish, reap (DLQ `inflow_dlq`) |
| `wb_maintenance` | purge and index builds, type-change backfill |

Routing is in `apps/server/src/modules/jobs/queues.ts`; dead letters go to `wb_dlq`. `JobsRunner` discovers `@QueueConsumer` providers and `BullmqRunner` delivers to them (one BullMQ Worker per queue; the fence is the outbox row's `state` and `generation`). Handlers are either one transaction (`handle`) or three phases: `prepare`, `perform` with no transaction open (external calls, sandbox runs), and `finish`, fenced on phase and attempt. Why three phases: no transaction may be held open across an external call (Rev 7 H1). Backpressure: producers check sampled queue depth (`assertCapacity`, refreshed every 5 s) and get a retry-later result or 503 `queue_backpressure`.

`WORKER_MODE` (`all`, `api`, `worker`; default `all`) controls whether a process starts the relay, the BullMQ workers and the depth sampler, so the same build runs as one process or as split API and worker processes.

## Realtime

`RealtimeService` (`apps/server/src/modules/realtime/realtime.service.ts`) publishes private messages with ids and an `lsn`, never row data, after the relevant transaction commits. Each send is `io.to(topic).emit` on the socket.io gateway (Redis adapter), to a room whose members the gateway has already authorized; `notifyUser` also requires an active member. Failures are logged and swallowed: realtime is a hint to refetch, not a source of truth. The client side is in [data-fetching.md](data-fetching.md). Gap noted in code: the runs topic admits any active member; payloads are ids and reads are still access-checked.

## Platform admin (Track X)

`PlatformModule` (`apps/server/src/modules/platform/`, registered in `app.module.ts`) serves `/v1/platform/...` behind `PlatformGuard`: workspaces (suspend, resume, delete, restore, quotas), members, break-glass access grants, platform audit, jobs and dead letters, system health and metrics, and per-workspace database roles. The console is the `apps/admin` app (port 3005). The decisions are recorded in the internal decision log; the plan is the internal design notes.
