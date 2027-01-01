Code is the source of truth; details per feature are in `docs/reference/features/testing.md`.

# Testing

Every test carries one feature tag. Every runner writes a result file into `.test-results/` (gitignored). The test catalog (`scripts/test-catalog.mjs`) scans test sources, merges the result files and writes `docs/testing/catalog/`. Why tags plus a catalog: one place answers "what proves feature X" and an untagged test is a build error, so coverage cannot silently rot. Conventions: the internal design notes §9-§10.

## Layers

| Layer | Location | Tag syntax | Command | Result file |
| --- | --- | --- | --- | --- |
| pgTAP | `db/tests/<suite>.test.sql` | first lines `-- @feature <tag>`, `-- @description <text>` | `npm run test:db` | `.test-results/pgtap.tap` |
| Package and app unit | `packages/*/src/**/*.test.ts`, `apps/builder/src/**/*.test.ts` (`node:test`) | `describe('[<tag>] ...')` | `npm test` | `.test-results/<pkg>.xml` |
| Server unit | `apps/server/src/**/*.spec.ts` (Jest) | `describe('[<tag>] ...')` | `npm -w @wb/server test` | `.test-results/server-unit.xml` |
| Server integration and contract | `apps/server/test/integration/*.int-spec.ts`, `apps/server/test/contract/*.contract-spec.ts` (Jest, runInBand) | `describe('[<tag>] ...')` | `npm run test:int` | `.test-results/server-int.xml` |
| Perf | `apps/server/test/perf/*.perf-spec.ts` | same | `WB_PERF=1 npm -w @wb/server run test:perf` | (reports in `docs/operations/perf/`) |
| End-to-end | `scripts/e2e/tests/<tag>/*.e2e.ts` (Playwright) | `test.describe('[<tag>] ...')` | `npm run test:e2e` | `.test-results/e2e.xml` |
| Script | `scripts/**/*.test.{mjs,ts}` (`node:test`) | same | `npm run test:scripts` | `.test-results/scripts.xml` |

What goes where, and why:
- pgTAP pins what only Postgres can break: the RLS tenant wall, grants, invariant triggers, queues and rate buckets (`rls_tenant_wall.test.sql`, `queue_outbox.test.sql`, `schema_lint.test.sql`).
- Integration tests boot the real `AppModule` through `createTestApp()`, so they see the production guard and interceptor pipeline. Contract tests pin the HTTP shape per module and the OpenAPI document.
- Integration tests create their own workspace through `apps/server/test/support` instead of relying on a reset, because the database is shared by everything on the box.
- E2E covers flows across the apps; most rules are proven below the browser.

## Feature tags

The 22 tags live in `scripts/lib/catalog/tags.mjs`: `data-model`, `tables`, `rows`, `query`, `workflows`, `engine`, `functions`, `types`, `inflow`, `forms`, `integrations`, `collab`, `tenancy`, `access`, `platform`, `ops-ui`, `builder-ui`, `security`, `testing`, `reports`, `rules`, `platform-admin`. Each has a feature doc in `docs/reference/features/`.

## Commands

```bash
npm run db:reset:local     # wipe app schemas, apply migrations, seed (local hosts only)
npm run db:types           # regenerate the committed database types; then git diff --exit-code
npm run typecheck && npm run lint
npm test                   # turbo unit tests, then script tests
npm run test:int           # needs the database stack
npm run test:db            # pgTAP
npm run test:e2e           # Playwright; needs the apps running
npm run catalog:check      # scan only; fails on an untagged test or an unknown tag
npm run catalog            # scan + merge results + write docs/testing/catalog/ (gitignored: never commit it)
npm run catalog:build      # the same with no results; what the docs job and the docs prebuild run
npm run test:report        # test, test:int, test:db, test:e2e, then the catalog
```

`scripts/db.mjs` runs migrations, resets and pgTAP over plain Postgres, no Docker needed (`node scripts/db.mjs test [suite]`). `reset` refuses non-local hosts. Integration runs read `apps/server/.env.test.local` then `apps/server/.env.test` (gitignored). In it, `DATABASE_URL_DDL` must use the `wb_service` login, never `postgres`: `private.is_member` admits the worker only when `session_user = 'wb_service'`, so as `postgres` the report swap sees no `reports` row, reports `deleted`, and the refresh stays `running`. `REDIS_URL` is required too (BullMQ is the only queue transport; use a scratch Redis container). Run jest with `--forceExit`, or it can hang after the summary. `node scripts/stack.mjs up` writes the int-test variables into `.env.stack` (source it before `npm run test:int`). The inflow, integrations and engine-connector suites also need the mock APIs running: `npm run mocks` (it reads `MOCKS_PORT` from `.env.stack`). Mail-sending suites (`identity*`, `invitations`) need a Mailpit sink at `SMTP_URL`/`MAILPIT_URL`. E2E sign-in uses the seed users with the local seed password `password123`; the seed is for local stacks only. Chromium without root needs extra libraries: see [dev-environment](../guides/run-the-stack-locally.md#headless-browser-playwright-without-root).

## Heavy runs, testq and per-track stacks

- Each track runs its own database stack and its own app ports (human decision of 2026-09-30, decisions (internal decision log)). Ports 3001-3003 belong to the live site; tests must never use them. Setup: [dev-environment](../guides/run-the-stack-locally.md#per-track-stacks). Why: a track's tests must not touch the live site or another track's data.
- `testq` is a dev-box helper installed at `~/.local/bin/testq`, outside this repository. It queues heavy runs (integration, e2e, perf) onto a fixed number of box-wide slots so parallel tracks do not starve each other. It is not part of the repo.
- E2E tests that probe for a feature and get 404 skip by default. Set `WB_E2E_FORBID_SKIP=1` (or `true`) at a gate to make that probe fail the test instead (`scripts/e2e/support/probe.ts`, `scripts/e2e/support/requires.ts`).

## Test catalog

`scripts/lib/catalog/scan.mjs` reads test sources, `results.mjs` merges `.test-results/`, `render-md.mjs` and `render-html.mjs` write the test catalog. It never runs tests.
- A test without a tag, or with a tag outside the list, is an error: both commands print `file:line reason test` and exit 1, and `catalog` writes nothing.
- A test with no result is shown as not run, never as passed. Orphan result cases are listed and not counted.
- Output is deterministic for the same inputs. Fixtures that look like tests use a `.fixture` suffix so the `node --test` glob skips them.
- Flags and matching rules: `docs/reference/features/testing.md`.

## Measured performance (1M rows)

Only what the reports in `docs/operations/perf/` say; both are generated and both currently fail.
- DDL under load (`docs/operations/perf/ddl-online-1m.md`, from `apps/server/test/perf/ddl_online.perf-spec.ts`): 1,000,000 rows, 4 clients at one op per 20 ms. The bar of 500 ms outside the swap was missed on the 8-vCPU test box: 9 of 13,342 requests slower, max 765 ms. The swap bar (at most 3,500 ms, max 878 ms) and the error bar (zero) were met.
- Query plans (`docs/operations/perf/explain-1m.md`, `npm run perf:explain`, script `scripts/perf-explain.mjs`): check FAIL. `amount_between`, `facet_stage_amount` and `facet_owner` seq-scan the data table; five text scenarios hit the 1500 ms statement timeout. The report owner is the index and query tracks; the scenarios were not loosened.

Run them with `npm run seed:1m -- --fresh` then `npm run perf:explain`. Both refuse non-local hosts.

## Before you push

| Change | Run |
| --- | --- |
| A migration | `npm run db:reset:local && npm run test:db`, then `npm run db:types` and commit the generated files |
| A package | `npm -w @wb/<pkg> test`, `npm run typecheck` |
| Server code | `npm -w @wb/server test`, `npm run test:int` |
| UI | `npm run typecheck`, `npm run build`, the relevant e2e suite |
| Any test | `npm run catalog:check` |
