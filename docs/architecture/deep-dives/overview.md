Code is the source of truth; details per feature are in `docs/reference/features/platform.md`, `docs/reference/features/data-model.md`, `docs/reference/features/tenancy.md`.

# System overview

The product is a **workflow builder and an ops panel over modules of real Postgres tables**. Designers define tables,
columns, workflows, forms, functions and connectors in the **builder**. Operators work rows in the **ops panel**. Both
apps talk to one **platform service** (`apps/server`, NestJS) over a versioned `/v1` HTTP API with the user's Better Auth
JWT. The service owns behaviour; Postgres owns schema, constraints and the tenant wall.

## System context

```mermaid
flowchart LR
  subgraph Browser
    B["Builder app (apps/builder)<br/>designers, admins"]
    O["Ops app (apps/ops)<br/>operators"]
  end

  subgraph Server["Platform service (apps/server, NestJS)"]
    G["Guards: Jwt, Tenant, RateLimit<br/>Interceptors: Idempotency, Lsn"]
    SVC["Feature modules: workspace, access, tables, rows/query,<br/>engine, forms, functions, integrations, inflow, collab"]
    W["Workers (WORKER_MODE): jobs runner,<br/>depth sampler, reapers"]
    DB["DbService: withTenant / withTenantRead /<br/>withWorker / withDdl / withQueue"]
    IDN["Identity (Better Auth, /v1/auth/*)<br/>ES256 JWT, JWKS"]
    RT["Socket.io gateway (/v1/realtime)"]
    ST["Storage service<br/>(local disk or GCS)"]
    SEC["SecretBox (envelope encryption)"]
  end

  subgraph PG["Postgres 17"]
    RLS["RLS tenant wall<br/>private.is_member"]
    TBL["public.* tenant tables<br/>data_&lt;ws&gt;.t_* user tables"]
    Q["queue_outbox, private.secrets,<br/>schema identity"]
  end
  REDIS["Redis (BullMQ, socket.io adapter)"]

  EXT["Third-party APIs / external systems"]
  MOCK["Mock APIs (scripts/mocks)<br/>dev and tests only"]

  B & O -- "sign-in, session cookie" --> IDN
  B & O -- "/v1 + Bearer JWT" --> G
  B & O -. "subscribe (ids only)" .-> RT
  B & O -. "signed upload and download URLs" .-> ST
  G --> SVC --> DB --> PG
  IDN --> PG
  SVC --> SEC
  W --> DB
  W --> REDIS
  SVC -- "SSRF-guarded HTTP, outside transactions" --> EXT
  SVC -. "dev: connector base URL" .-> MOCK
  SVC -- "id-only pushes after commit" --> RT
  EXT -- "inbound webhooks" --> G
```

| Piece | Role |
| --- | --- |
| `apps/builder` | Workspace-scoped design surface: tables and columns, workflows, forms, functions, connectors, Inflow, access, members, audit. Admits anyone holding at least one permission. |
| `apps/ops` | Row grids, row pages, Take Action, comments, attachments, notifications, invitations. |
| `apps/server` | All business logic, the `/v1` API, job workers, inbound webhooks, the integrations executor. Runs API and workers in one process (`WORKER_MODE=all`) or split (`api`, `worker`). |
| `packages/types` | The contract: DTO zod schemas, error catalog, filter ops, column-type registry, type system (`validate`, `isAssignable`, `toTypeScript`, `fromColumns`). Used by server, apps and the function sandbox. |
| `packages/core` | Better Auth client and session helpers, the platform client (`@wb/core/platform/*`), query keys, the socket.io realtime client, app shell, the shared table grid. |
| `packages/forms`, `packages/functions`, `packages/ui` | Form logic and renderer; the QuickJS function sandbox; shadcn components and blocks. See [repository.md](repository.md). |
| Postgres 17 and Redis | Plain Postgres 17 (roles `wb_owner`, `wb_app`, `wb_ddl`, `wb_service`, `wb_auth`; schema from `db/migrations/0001_baseline.sql`, roles from `db/bootstrap.sql`) reached only through the server. Better Auth keeps its tables in schema `identity` (`/v1/auth/*`, JWT verified through JWKS). Queues are `queue_outbox` + BullMQ on Redis and schedules run app-side. Realtime is the server's socket.io gateway at `/v1/realtime`. Files live on local disk or GCS behind the server. Connector and Inflow secrets are sealed by the server's `SecretBox` (envelope encryption, local or Cloud KMS key) into `private.secrets`. One database for all three apps. |
| Mock APIs | `scripts/mocks/server.mjs`: fake third parties for dev and tests ([dev-environment.md](../../guides/run-the-stack-locally.md#mock-apis)). |

Platform administration (roles above workspaces, break-glass, workspace lifecycle, a console app) is specified in
`02-interfaces.md` section 12 and `docs/testing/catalog/platform-admin.md` exists, but the merged code has no platform module in
`apps/server/src/app.module.ts` and no admin console app. Treat it as specified, not built.

## Request path

```mermaid
sequenceDiagram
  autonumber
  actor U as Browser
  participant S as /v1 (Express + Nest)
  participant D as DbService
  participant P as Postgres
  U->>S: HTTPS, Authorization: Bearer user JWT
  S->>S: JwtGuard: ES256 via identity.jwks, iss, aud=authenticated, no anonymous
  S->>S: TenantGuard: workspace from path, membership, roles, attributes
  S->>S: RateLimitGuard, IdempotencyInterceptor
  S->>D: service calls withTenant(ctx, fn)
  D->>P: begin; set local role wb_app; set local request.jwt.claims
  P->>P: RLS: private.is_member(workspace_id) on every statement
  D-->>S: commit, record commit LSN
  S->>S: after commit: RealtimeService.notify* (id-only)
  S-->>U: JSON, x-wb-lsn, x-request-id
```

1. **Authenticate.** `JwtGuard` verifies the Better Auth access token against the key set in `identity.jwks`. Only ES256 tokens with the
   configured issuer are accepted and anonymous sign-ins are rejected. `@Public()` opts a route out; `@Internal()`
   routes accept only the service-to-service `x-wb-internal` token.
2. **Resolve the tenant.** `TenantGuard` maps the path segment (workspace slug or uuid, or an entity id such as a
   table id) to a workspace through security-definer helpers, then loads the caller's membership. Unknown, foreign or
   unreadable targets are `404 not_found`, never `403`, so existence is not leaked. A suspended member gets
   `403 suspended`.
3. **Run in a tenant transaction.** Services never touch a connection directly. `DbService.withTenant` opens a
   transaction, switches to the `wb_app` role and sets the caller's claims with `set local`, so RLS filters every
   statement to workspaces the caller belongs to. Code that forgets a `where workspace_id` still cannot cross
   tenants.
4. **Check behaviour in the service.** Roles, table actions, row scope, column levels and workflow rules are decided
   by `AccessService.effectiveAccess` in TypeScript, once, for every path (see
   [tenancy-and-access.md](tenancy-and-access.md)). RLS is the floor, not the policy.
5. **Reads may use a replica.** `withTenantRead` picks a read replica that has reached the `x-wb-min-lsn` the client
   echoed, else the primary; writes always use the primary (read-your-writes; see
   [platform-service.md](platform-service.md)).
6. **Side effects after commit.** Realtime pushes, notifications and job pickup happen after the transaction
   commits. A push carries ids only; clients refetch through `/v1`.

The browser never talks to the database: every read and write goes through `/v1`. File bytes go to the storage backend
through signed URLs the server issues after an access check (`packages/core/src/files.ts`). The Next apps hold no database
credentials or server secrets and never open Postgres connections.

## Why thin database, thick service

v2 ran the workflow engine, the form validator and access checks in plpgsql behind Supabase PostgREST RPCs (removed 2026-10-04). v3 reverses that
([architecture decisions](../decisions/README.md), decision D15):

- **Calls out cannot live in a transaction.** Connectors, Inflow page fetches and webhooks do network I/O. The service
  runs them as three-phase jobs (`prepare`, `perform`, `finish`) so no HTTP call happens while a transaction is open.
  Postgres-side HTTP could not give retries, circuit breakers, SSRF checks or secret scrubbing.
- **One language, one type system.** Contracts in `packages/types` are shared by server, browser and the function
  sandbox. `validate`, `isAssignable` and filter serialization are written once, not mirrored against SQL.
- **Connections carry no session state.** The service's `wb_service` pool uses only `set local`; claims set for one
  transaction cannot leak into the next on a reused connection (pinned by `db.claims.int-spec.ts`). DDL runs on its own
  session-mode pool (`DdlPool`).
- **User tables are generated.** Each table the designer creates is a real Postgres table. DDL, row writes and the
  filter compiler need dynamic SQL with quoted generated identifiers and parameterized values, which is easier to
  review and test in one TypeScript module than in plpgsql.
- **Shardability.** Every tenant key starts with `workspace_id`, so a workspace could move to its own database later
  without rewriting logic.
- **Deploy without migrations.** Behaviour changes ship as server releases; migrations stay small and append-only.

What stays in the database: schema, composite keys and foreign keys, `workspace_id` immutability, the RLS tenant wall,
small invariant triggers, and the sealed secrets table. The trade-off is that the service is now the only enforcement point
for rules the database cannot express, which is why every endpoint gets a cross-tenant test (`isolation.int-spec.ts`)
and a contract test.

## Data model at a glance

Full column lists are in `docs/reference/features/data-model.md` (and frozen in `02-interfaces.md` section 2). The schema is
`db/migrations/0001_baseline.sql` plus later numbered migrations. Several files have more than one owner (see the table in [repository.md](repository.md#migrations)).

```mermaid
erDiagram
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ workspace_roles : defines
  workspaces ||--o{ modules : groups
  modules ||--o{ data_tables : shows
  data_tables ||--o{ data_columns : has
  data_tables ||--o{ table_views : "saved views"
  data_tables ||--o{ table_workflows : binds
  workflows ||--o{ workflow_versions : "versioned as"
  workflow_versions ||--o{ states : contains
  workflow_versions ||--o{ transitions : contains
  workflows ||--o{ workflow_runs : "runs"
  workflow_runs ||--o{ run_history : timeline
  data_tables ||--o{ row_history : "row audit"
  data_tables ||--o{ row_comments : ""
  modules ||--o{ module_access : "grants per role"
  data_tables ||--o{ table_access : "row scope"
  data_tables ||--o{ column_access : "column levels"
  workflows ||--o{ workflow_access : "start and transition rules"
  workspaces ||--o{ forms : ""
  workspaces ||--o{ functions : ""
  workspaces ||--o{ connectors : ""
  workspaces ||--o{ inflow_connections : ""
  inflow_connections ||--o{ inflow_syncs : ""
  inflow_syncs ||--o{ inflow_runs : ""
  workspaces ||--o{ jobs : "ledger"
```

Key ideas:

- **A row is a row of a real table.** `data_tables` and `data_columns` are the catalog. The data lives in
  `data_<workspace key>.<table key>` with one column per column key, owned by the `wb_ddl` role and created only by the DDL
  module (see [tables-and-query.md](tables-and-query.md)). v2 modelled a record as a workflow run; v3 does not.
- **A workflow is bound to a table through a status column.** A `status` column holds the current state; the
  pipeline is the only writer of it ([engine.md](engine.md)). Runs exist per row and per workflow.
- **Tenant rules.** Every tenant table has a non-null immutable `workspace_id`, a primary key and unique constraints
  that start with it, composite foreign keys on both sides, RLS enabled, and the `tenant_wall` policy. Ids are
  UUIDv7. Global tables are only `profiles`, `workspaces`, and `permission_catalog`. A pgTAP
  lint suite fails a migration that breaks these rules.
- **Roles.** `wb_service` is the only login of the service; per transaction it switches to `wb_app` (tenant DML under
  RLS) or `wb_ddl` (user-table schema). It holds neither privilege until it switches.
- **Jobs.** One `jobs` ledger plus `queue_outbox`/BullMQ queues carry engine, Inflow and maintenance work; producers back off when a
  workspace's queue is deep (`QUEUE_DEPTH_PAUSE`).

## The rules engine

Built (spec the internal design notes, reference `docs/reference/features/rules.md`). One expression
language, `@wb/logic` (`packages/logic`: exact decimals, legacy and strict modes, same result in browser and server, and an
evaluator-only entry `@wb/logic/eval`), plus `RulesModule` (`apps/server/src/modules/rules`): named versioned rules,
publishing (optionally four-eyes), retire checks, usages, compare reports and sign-off, the rules test console in the
builder, calculated columns and table checks. Conditions in `@wb/forms/logic` and the workflow engine run on `@wb/logic`
legacy mode (Task 66); Inflow filters still use `json-logic-js` until the D4 `--db` check. Functions remain for code that
is not a rule. [extending.md](extending.md#a-rule) says where a rule kind plugs in.

## Where to read next

- [repository.md](repository.md) for the code layout and scripts.
- [platform-service.md](platform-service.md) for the service internals.
- [tenancy-and-access.md](tenancy-and-access.md) for who can see and do what.
- [dev-environment.md](../../guides/run-the-stack-locally.md) to run it.
