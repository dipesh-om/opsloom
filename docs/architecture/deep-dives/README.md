Code is the source of truth; details per feature are in `docs/reference/features/<tag>.md`.

# Architecture guide

How platform v3 is put together: three apps over one plain Postgres 17 database, with all business behaviour in a NestJS
service and Postgres reduced to schema, constraints and the tenant wall. These pages explain how the pieces fit and
why. Field-level reference (endpoints, limits, error codes, table columns) lives in [`docs/reference/features/`](../../reference/features/),
one file per feature tag. Where a design spec and the code differ, these pages follow the code and say so.

## Reading order

1. [overview.md](overview.md) — system context, the request path browser → `/v1` → `withTenant` → RLS, why thin
   database and thick service, data model overview.
2. [repository.md](repository.md) — monorepo layout, packages and their exports, scripts, migrations, conventions.
3. [platform-service.md](platform-service.md) — the NestJS service: guards, `DbService` wrappers, jobs and workers,
   realtime, idempotency, replicas, error envelope.
4. [tenancy-and-access.md](tenancy-and-access.md) — workspaces, members, roles, the four access layers.
5. [tables-and-query.md](tables-and-query.md) — user tables as real Postgres tables, DDL, column types, rows, the
   filter compiler.
6. [engine.md](engine.md) — workflows on status columns, the seven-stage transition pipeline, timers, emitters.
7. [forms.md](forms.md) — form definitions, validation, server re-checks.
8. [integrations.md](integrations.md) — connectors, operations, the executor.
9. [inflow.md](inflow.md) — the data puller: connectors, syncs, runs, CSV, webhooks.
10. [functions.md](functions.md) — sandboxed JavaScript functions, bindings, pinning.
11. [builder-ui.md](builder-ui.md) and [ops-ui.md](ops-ui.md) — the two Next.js apps.
12. [data-fetching.md](data-fetching.md) — client data layer over `/v1`.
13. [security.md](security.md) — threat model and controls.
14. [platform-test-layers.md](../../testing/platform-test-layers.md) — test layers, feature tags, commands.
15. [extending.md](extending.md) — the documented extension points.
16. [architecture decisions](../decisions/README.md) — the decision log: what was decided and why.

Setting up a machine: [run the stack locally](../../guides/run-the-stack-locally.md) (ports, env files, database commands, mocks, seed).

Supabase was removed from the code on 2026-10-04; see the [architecture decisions](../decisions/README.md). The interactive 2026-10 architecture page and the 15 diagrams of 4 October are internal and are replaced by the architecture atlas.

## By question

| Question | Page |
| --- | --- |
| Where does X live in the repo? | [repository.md](repository.md) |
| What happens between a click and a database row? | [overview.md](overview.md#request-path) |
| Why is there almost no logic in SQL? | [overview.md](overview.md#why-thin-database-thick-service), [architecture decisions](../decisions/README.md) |
| How do I run the stack, seed it, start the mocks? | [run the stack locally](../../guides/run-the-stack-locally.md) |
| What does `withTenant` do, and which wrapper do I use? | [platform-service.md](platform-service.md) |
| Why can't Carol see a row or a column? | [tenancy-and-access.md](tenancy-and-access.md) |
| How is a 1M-row table filtered without a seq scan? | [tables-and-query.md](tables-and-query.md) |
| What happens when someone fires a transition? | [engine.md](engine.md) |
| How is a verification field protected? | [forms.md](forms.md) |
| How do I call a third-party API from a form or a transition? | [integrations.md](integrations.md) |
| How do I pull data from an external system into a table? | [inflow.md](inflow.md) |
| How do I run custom logic safely? | [functions.md](functions.md) |
| Which query keys does a mutation invalidate? | [data-fetching.md](data-fetching.md) |
| What are the threats and accepted risks? | [security.md](security.md) |
| Which tests cover this? | [platform-test-layers.md](../../testing/platform-test-layers.md) |
| How do I add a column type, a filter op, a connector, a permission? | [extending.md](extending.md) |
| Why was X decided? | [architecture decisions](../decisions/README.md) |

## Related documents

- Specs: platform v3 tables, Inflow and access (internal)
  (the v3 authority) and the rules engine design (internal) (built; reference in
  [`docs/reference/features/rules.md`](../../reference/features/rules.md)).
- Plans: the internal design notes. Frozen names, later changes and every human decision are tracked there.
- Per-feature reference: [`docs/reference/features/`](../../reference/features/); generated test lists: [`docs/testing/catalog/`](../../testing/catalog/).
- Migration header comments in `db/migrations/` describe each change in detail.
