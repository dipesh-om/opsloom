Code is the source of truth; details per feature are in `docs/reference/features/platform.md` and `docs/reference/features/testing.md`.

# Repository

An npm-workspaces monorepo driven by turbo: two Next.js 16 apps, one NestJS service and five TypeScript packages over
one plain Postgres 17 database. The database lives in `db/` (the Supabase CLI stack was removed on 2026-10-04).

## Layout

```
package.json               workspaces ["apps/*", "packages/*"]; scripts proxy to turbo and scripts/
turbo.json                 build / dev / typecheck / lint / test tasks; NEXT_PUBLIC_* as globalEnv
tsconfig.base.json         strict TypeScript settings shared by every workspace
apps/
  server/                  @wb/server: NestJS platform API (/v1), job workers, webhooks, executor
    src/main.ts, setup.ts, app.module.ts   bootstrap, CORS and body parsing, module wiring and global guards
    src/config/env.ts      zod-validated environment
    src/db/                DbService wrappers, DdlPool, ReplicaRouter, afterCommit, generated Kysely schema
    src/common/            errors and filter, request context, access ports, http transport + SSRF, storage, rate-limit helpers
    src/modules/           one folder per feature (below)
    test/                  integration/ (*.int-spec.ts), contract/ (*.contract-spec.ts), perf/, support/
  builder/                 @wb/builder: Next.js, design surface (src/app/w/[ws]/...)
  ops/                     @wb/ops: Next.js, operator surface (src/app/[ws]/...)
packages/
  types/                   @wb/types: contracts, column-type registry, type system, filter ops, error catalog
  core/                    @wb/core: Better Auth client and session helpers, platform client, query keys, realtime (socket.io client), shell, shared table grid
  forms/                   @wb/forms: form definition logic, validator, FormRenderer and field widgets
  functions/               @wb/functions: QuickJS sandbox, hosts, helpers, shared test cases
  ui/                      @wb/ui: shadcn components, blocks, tokens
db/
  migrations/              0001_baseline.sql plus later numbered files, applied migrations are never edited
  seed.sql                 live-safe seed (empty)
  tests/                   pgTAP suites
  seed.dev.sql             local demo data: users, two workspaces, roles, attribute definitions
dev/
  replica/                 optional read-replica docker compose (see its README.md)
  stack/                   plain Postgres 17 and Redis dev stack (node scripts/stack.mjs)
scripts/                   db, mocks, seed, e2e, perf, catalog (below)
ops/prometheus/            alert rules (alerts.yml)
docs/                      architecture/, operations/, guides/, testing/, reference/, internal/ (removed on publish)
```

Server feature modules under `apps/server/src/modules/`:

| Module | Owns |
| --- | --- |
| `auth`, `identity`, `tenant` | `JwtGuard`, internal service token; Better Auth (`/v1/auth/*`, schema `identity`); `TenantGuard`, entity-to-workspace resolution |
| `workspace` | workspaces, members, invitations, roles, attributes, permissions, audit, profile |
| `access` | `AccessService.effectiveAccess`, grants, row-scope compiler, explain, workflow access |
| `tables` | modules, tables, columns, DDL executor, views |
| `rows` | `RowWriter`, row reads and details, `rows/query/` (filter compiler, facets, search, export) |
| `engine`, `transitions` | workflows, publish and validate, pipeline stages, runs, tasks, emitters, timers, engine jobs |
| `forms` | form store, versions, server-side checks |
| `functions` | function store, versions, bindings, sandbox pool, test runner |
| `integrations` | connectors, operations, executor, ledger, circuit breaker |
| `inflow` | connection store, connector registry, syncs, runs, CSV, webhook intake |
| `collab` | comments, attachments, assignees, followers, notifications, activity |
| `jobs`, `ratelimit`, `idempotency`, `realtime`, `health` | queue runner (BullMQ) and EventBus, token buckets, `Idempotency-Key`, the socket.io gateway and its id-only pushes, health, metrics and OpenAPI |

How they fit together is in [platform-service.md](platform-service.md).

## Packages

Packages ship TypeScript source; there is no build step for them. Each Next app lists them in `transpilePackages`
(`next.config.ts`) and Tailwind scans them with `@source` directives. The server loads `@wb/types`, `@wb/forms` and
`@wb/functions` source through Node's `require(esm)` and type stripping (Node 24).

### `@wb/types`

| Import | Contents |
| --- | --- |
| `@wb/types` | re-exported from `src/index.ts`: DTO zod schemas per area (`access`, `collab`, `columns`, `engine`, `events`, `forms`, `functions`, `inflow`, `integrations`, `links`, `permissions`, `pipeline`, `rows`, `tables`, `views`, `workspace`); the `runs` and `cells` areas are not re-exported as a whole, only a few names reach the index through `engine.ts` and `rows.ts`, the error catalog (`errors`), `uuidv7` (`ids`), cell values (`cells`) |
| `@wb/types` (query) | filter operators and clauses, filter serialization, keyset cursor (`src/query/`) |
| `@wb/types` (column types) | `COLUMN_TYPES` registry and `ColumnTypeDescriptor` (`src/column-types/`) |
| `@wb/types` (schema) | the one type system: `validate`, `validateCell`, `isAssignable`, `toTypeScript`, `fromColumns` (`src/schema/`) |
| `@wb/types/schema/cases.json` | shared type-system cases run by tests on both sides |
| `@wb/types/column-types/test-fixtures` | registry fixtures for tests |

### `@wb/core`

| Import | Contents |
| --- | --- |
| `@wb/core` | shared types, `qk` query keys, errors, permissions, URLs, hooks barrel |
| `@wb/core/server`, `/proxy`, `/auth/*` | `getUser` and `getServerAccessToken` (the platform's `/v1/auth/get-session` and `/token`, with the session cookie), `authProxy` for `proxy.ts`, the Better Auth client, token cache and login forms |
| `@wb/core/platform/client` | typed `/v1` client: bearer token, `Idempotency-Key`, `x-wb-min-lsn` / `x-wb-lsn` tracking |
| `@wb/core/platform/server` | the same for server components and route handlers |
| `@wb/core/platform/react` | provider and hooks over the client |
| `@wb/core/query/broadcast`, `/provider`, `/realtime/*` | topic subscription (`useBroadcast`), `QueryProvider`, the socket.io client for `/v1/realtime` (`realtime/socket.ts`) |
| `@wb/core/table-grid`, `/table-grid/*` | the shared table grid (query state, filter builder, cells, row form, Take Action dialog, bulk bar) used by both apps |
| `@wb/core/record/*`, `/runs/*` | row collaboration helpers; run timeline and task helpers |
| `@wb/core/server/*` | `workspace` (context loading), `auth-routes`, `sidebar` |
| `@wb/core/shell/*`, `/auth/*`, `/hooks/*` | app shell, sidebar, workspace switcher, login forms, tenancy hooks |
| `@wb/core/errors`, `/permissions`, `/urls`, `/files`, `/json`, `/types/*` | error mapping, permission catalog mirror, URL allow-list, file helpers |

### `@wb/forms`

| Import | Contents |
| --- | --- |
| `@wb/forms/logic` | pure logic, no React: definition schema, `evalLogic`, `validateForm`, checks, templates, `cases.json` |
| `@wb/forms` | the logic plus `FormRenderer`, form runtime and actions hooks, field widgets under `components/fields/` |

### `@wb/functions`

| Import | Contents |
| --- | --- |
| `@wb/functions` | `runFunction` (sandbox), `executeFunction`, host and protocol types, helpers |
| `@wb/functions/node`, `/browser` | the Node and browser hosts of the QuickJS worker |

### `@wb/ui`

| Import | Contents |
| --- | --- |
| `@wb/ui` | `cn`, shell blocks, theme provider |
| `@wb/ui/components/<name>` | shadcn components (owned source, edited in place) |
| `@wb/ui/blocks/*` | `data-grid`, `condition-editor`, `commit-input`, `field`, `json-editor`, `role-picker`, `confirm`, and more |
| `@wb/ui/blocks/code-editor`, `/typescript` | Monaco-based editor and its TypeScript setup (used for function source) |
| `@wb/ui/styles/globals.css` | design tokens for light and dark |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | builder, ops and server through turbo (`dev:builder`, `dev:ops`, `dev:server` for one) |
| `npm run build`, `typecheck`, `lint` | turbo across workspaces (the packages have no lint step) |
| `npm test` | unit tests in every workspace, then `test:scripts` |
| `npm run test:scripts` | `node --test` over `scripts/**/*.test.{mjs,ts}` (mocks, seed, catalog, perf helpers) |
| `npm run test:int` | server integration and contract specs (Jest, in band) |
| `npm run test:db` | pgTAP suites through `scripts/db.mjs test` |
| `npm run test:e2e` | Playwright suites under `scripts/e2e/tests/<tag>/` |
| `npm run catalog`, `catalog:check` | generate `docs/testing/catalog/`, or fail on untagged tests |
| `npm run db:migrate`, `db:reset:local`, `db:test:local` | Docker-free database commands (`scripts/db.mjs`) |
| `npm run db:start`, `db:stop`, `db:reset` | `node scripts/stack.mjs up`, `down`, `reset` for this worktree's plain Postgres 17 and Redis stack (need Docker and `STACK_BASE`); `db:test` is `scripts/db.mjs test` |
| `npm run db:types` | regenerate `apps/server/src/db/schema.generated.ts` (kysely-codegen, from `.env.stack`) |
| `npm run mocks` | mock third-party APIs |
| `npm run db:replica:up`, `db:replica:down` | optional local read replica |
| `npm run seed:1m`, `perf:explain` | 1M-row seeder and the EXPLAIN plan checker |

Per-app and per-package details: `apps/server/package.json` also has `test:perf`. `turbo.json` declares the public env vars as `globalEnv`, so a
change invalidates the build cache; `dev` is persistent and uncached. Test strategy: [testing.md](../../testing/platform-test-layers.md).

## Environment variables

The server's variables are validated in `apps/server/src/config/env.ts` and listed with local values in
`apps/server/.env.example`; the apps' in `apps/builder/.env.example` and `apps/ops/.env.example`. The table is in
[dev-environment.md](../../guides/run-the-stack-locally.md#env-files). Rules: only `NEXT_PUBLIC_*` values reach the browser; the apps
hold no database credentials or server secrets; `INTEGRATIONS_ALLOW_PRIVATE` is development only.

## Conventions

**Database**
- Never edit an applied migration. New migrations continue the numbering (`0008`, ...). A migration that redefines a
  helper starts from that helper's body in the latest migration that defines it (the drift rule); pgTAP pins the
  redefined behaviour. Owner-track additions go below the `-- ==== owner track additions below ====` marker.
- Every tenant table follows the tenant rules in [overview.md](overview.md#data-model-at-a-glance); a pgTAP lint
  fails otherwise. Grants go to `wb_app` (and `wb_service`); `anon` and `authenticated` hold none (a pgTAP catch-all
  fails on any grant to them in `public` or `private`).
- Migrations hold no passwords. Role passwords are psql variables of `db/bootstrap.sql` (local stacks use the `wb_*_local` values from `scripts/db.mjs`).
- No business logic in SQL: triggers enforce invariants only. Errors raised by triggers use SQLSTATE `PT4xx` with a
  named code as the message, which the server maps to the error envelope.

**Server**
- A route is a controller method with `@TenantWorkspace()` or `@TenantFrom(kind, param)` and a `@Contract` DTO; it
  calls a service, which calls `DbService.withTenant`. Never open a connection another way.
- Every error is a `PlatformError` with a code from `@wb/types`; the envelope is `{code, message, details?}`.
- Every endpoint adds a contract test and a row in `CROSS_TENANT_CASES`.

**Frontend**
- Server components do auth gating and the first shell render. Data comes from `/v1` through the platform client and
  TanStack Query. See [data-fetching.md](data-fetching.md).
- shadcn components live in `packages/ui` and are edited there.

**Tests and docs**
- Every test carries a feature tag (`describe('[tag] ...')` or `-- @feature tag`); the catalog fails on an untagged
  test. A change updates `docs/reference/features/<tag>.md`.

**Git**
- Conventional messages (`feat(server): ...`, `fix(ops): ...`, `docs: ...`). Track branches are `v3-<letter>-<slug>`.
  Commit only the paths you own.

## Migrations

| File | Owner | Adds |
| --- | --- | --- |
| `0001_baseline.sql` | squash | the whole schema, generated by `scripts/db-baseline.mjs` from a fully migrated database (do not edit by hand): `private` helpers, the `identity` schema (Better Auth tables), workspaces, members, roles, access, tables, engine, forms, functions, integrations, inflow, collab, outbox and job tables, secrets. Runs after `db/bootstrap.sql` (roles and schemas), as `wb_owner` |
| `0002_tracing.sql` | tracing | `trace_id` on the ledgers, `trace_links`, `trace_keys`, the unique record prefix per workspace, `jobs.payload_expired_at` |
| `0003_tracing_expiry.sql` | tracing | `payload_expired_at` on `events` and `integration_calls` (90-day payload expiry) |
| `0031_db_roles.sql` | platform admin (Track X2) | per-workspace database roles `wb_ws_<id hex>` (created and dropped by definer functions owned by `wb_role_admin`) |

Column lists and per-file detail: `docs/reference/features/data-model.md` and the header comment of each file. The earlier
migration set was squashed into `0001_baseline.sql`; its history is in git.
