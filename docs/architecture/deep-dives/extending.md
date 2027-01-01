Code is the source of truth; details per feature are in `docs/reference/features/<tag>.md` (each section below names the file).

# Extension points

Each section gives the exact files to touch, in order, and why the seams sit where they do. The rules that apply to all
of them:

- Contracts first. A new name (error code, enum value, DTO field) goes into `packages/types` before the server or the
  apps use it. See [architecture decisions](../decisions/README.md) for why the contract package is the single source.
- Applied migrations are never edited. A schema change is a new `0008`+ file; a migration that redefines a helper starts
  from that helper's latest body (the drift rule) and pgTAP pins the new behaviour.
- Every new endpoint gets a contract test and a cross-tenant case; every new test carries a feature tag.
- Update `docs/reference/features/<tag>.md` and run `npm run catalog`.

## A column type

Why this is one registration: every consumer (DDL, row validation, filters, facets, sort, CSV, forms, function types)
reads the same `ColumnTypeDescriptor`, and `no-type-switch.spec.ts` fails if query code branches on a type name.
Feature docs: `docs/reference/features/types.md`, `docs/reference/features/tables.md`, `docs/reference/features/query.md`.

1. Write a descriptor in `packages/types/src/column-types/builtins.ts` (or register one from your own module with
   `COLUMN_TYPES.register`, see `registry.ts`): `storage` (Postgres type, shape, compare family, index kinds, unique
   mode, sortable, searchable), `schema` (the type-system mapping), `filterOps`, `validate`, `format`, `csv.encode` and
   `decode`, `facet`. Descriptors are pure: they also run in the browser and in the function sandbox.
2. The type must join an existing compare family (`text_ci`, `numeric`, `date`, `timestamptz`, `boolean`, `uuid`,
   `text_array`). The family decides the SQL cast and the operator compiler. A new family needs a compiler branch in
   `apps/server/src/modules/rows/query/filter-compiler.ts` and entries in `column-behaviour.ts` and `keyset.ts`
   (`FAMILY_OPS`, `CURSOR_CHECKS`, `CAST_EXPR` in `rows/query/row-reader.ts` and `VALUE_EXPR` in `compile.ts`).
3. DDL needs nothing else: `apps/server/src/modules/tables/ddl/column-types.ts` derives `physicalOf` and the unique
   mode from the registry. A `data_columns.type` check allows any key shaped `^[a-z][a-z0-9_]{1,31}$`.
4. Impure checks (existence of a member, link or file, `NO_DEFAULT_TYPES`, a link's foreign key) stay per type in
   `apps/server/src/modules/rows/row-values.ts`; a registered type gets none of them.
5. Editors: register a cell editor and column-editor entry in the shared grid (`packages/core/src/table-grid/`,
   `cells.tsx` and `editors/`). To make it bindable in forms add it to `FIELD_TYPE_FOR_COLUMN` in
   `packages/forms/src/logic/columns.ts`.
6. Tests: add the type to `packages/types/src/column-types/test-fixtures.ts`; `columns_registry.int-spec.ts` and
   `query_column_types.int-spec.ts` show the pattern (a fake type registered in the test, proven to add, index, filter,
   sort, facet and export).

## A filter operator

Why it is not a one-liner: an operator has a name in the contract, a meaning per compare family, a SQL form, and a
place in the UI. Feature doc: `docs/reference/features/query.md` ("Operators by column type").

1. Add the name to `FILTER_OP_LIST` in `packages/types/src/query/filter-ops.ts` and decide its operand shape in
   `packages/types/src/query/filters.ts` (clause schema, `FILTER_OPS` is derived from the registry).
2. Put it in the `filterOps` list of the descriptors that should offer it (built-ins in
   `packages/types/src/column-types/builtins.ts`, with the shared op lists in `filter-ops.ts`).
3. Implement it per compare family in `apps/server/src/modules/rows/query/filter-compiler.ts`: values stay bound
   parameters, identifiers come only from the catalog. An op a family cannot compile must stay `invalid_filter`.
4. Define its empty-value semantics next to the others and add serialization cases (`serialize.ts`, `filters.test.ts`).
5. UI: the operator picker and value editor in `packages/core/src/table-grid/` (`filter-builder.tsx`,
   `filter-value-editor.tsx`, `clauses.ts`).
6. Prove it on real generated tables in `query_filters.int-spec.ts` and check the plan with `npm run perf:explain` if it
   claims to be indexed.

## An Inflow connector

Why connectors implement a small interface: the runtime owns paging, retries, cursors, rate limits, quotas, the
dead-letter queue and secret handling; a connector only knows how to fetch one page. Feature doc:
`docs/reference/features/inflow.md`; the server side is [inflow.md](inflow.md).

1. Implement `InflowConnectorImpl` (`apps/server/src/modules/inflow/registry/connector.ts`): a `manifest`
   (`key`, `name`, `version`, `auth`, `configSchema`, `streams` with `recordPath` and `pagination`, optional
   `recordSchema`, `rateLimit`, `secretPattern`), `fetchPage(ctx)` returning `{records, next}` and safe to repeat for the
   same page, and `test(ctx)`. `apps/server/src/modules/inflow/connectors/rest.connector.ts` is the reference.
2. Fetch only through `ctx.http` (SSRF guard, 5 MB and 30 s limits, token bucket, scrubbing). Throw `InflowFetchError`
   with `retryable` and `retryAfterSec`. Read secrets with `connection.getSecret()`; never log or return them.
3. Register it from a module's `onModuleInit` with `InflowRegistry.register` (as `InflowModule` does for the REST
   connector).
4. Add the manifest to `apps/server/src/modules/inflow/registry/manifests.ts`; the
   connector-types endpoint serves it from the registry, so no migration is needed.
5. OAuth connectors register one access-token provider with `InflowConnectionsService.useAccessTokenProvider`.
6. Add a mock route under `scripts/mocks/routes/` so tests and the seed can pull from it, and tests under
   `apps/server/test/integration/inflow_*.int-spec.ts`.

## An emitter target

Why emitters write jobs instead of acting: the commit must stay free of network calls, so an emitter only records an
event or a job in the same transaction, and a three-phase handler does the work afterwards (retries, idempotency,
breaker). Feature doc: `docs/reference/features/engine.md` ("Extension points"); server side [engine.md](engine.md).

Targets today: `event`, `invoker`, `webhook`, `notify`, `create_row`, `update_row`, `connector`.

1. Add the name to `EmitterTargetEnum` in `packages/types/src/runs.ts` and to the config validation in
   `apps/server/src/modules/engine/automation/emitters.ts` (publish-time codes such as `emitter_config` come from
   there and from `engine/validate.ts`).
2. Map the target to a job kind and an idempotency key in `automation/outbox.ts`.
3. If it needs a new job kind, write a handler under `automation/handlers/`: single-phase for a short transactional
   write, three-phase (`prepare`, `perform`, `finish`) for anything that calls out, and declare whether it is idempotent
   (that decides redelivery versus reconcile). Register it with `registerEngineHandler(kind, handler)` and write jobs
   through `EngineJobsService` in the same transaction as the cause.
4. Decide `on_failure` behaviour through the handler's `onDead` and `ActionFailure`.
5. Builder: add the target to the emitter editor in `apps/builder/src/components/workflow/`.
6. Tests: a unit spec beside the handler and an integration spec in `apps/server/test/integration/engine_*.int-spec.ts`,
   both tagged `engine`.

## A field type (forms)

Why the logic sits in `@wb/forms/logic`: the browser gives instant feedback with the same `validateForm` the server
runs as the judge, and `cases.json` runs against both. Feature doc: `docs/reference/features/forms.md`.

1. Add the type to `FIELD_TYPE_LIST` in `packages/types/src/forms.ts` and to the schema and rules in
   `packages/forms/src/logic/schema.ts` and `types.ts`.
2. Add its branch to `validateForm` (`packages/forms/src/logic/validate.ts`): coercion and per-type rules. If it needs a
   server-only check (existence, uniqueness, verification), add a `ServerChecks` hook and its implementation in
   `apps/server/src/modules/forms/form-server-checks.ts`.
3. Add cases to `packages/forms/src/logic/cases.json`.
4. Add a widget under `packages/forms/src/components/fields/` and map it in `dispatch.tsx`.
5. Add it to the builder's field list in `apps/builder/src/components/formbuilder/`.
6. If it binds to a column, extend `FIELD_TYPE_FOR_COLUMN` (`packages/forms/src/logic/columns.ts`) and the column
   type's descriptor mapping.

## A permission

Why permissions are a closed list: they gate workspace-level operations (design, publish, members, exports) and are
shown in role editors; row and column access are not permissions but grants (see
[tenancy-and-access.md](tenancy-and-access.md)). Feature doc: `docs/reference/features/tenancy.md`.

1. Add the key to `PERMISSION_KEYS` in `packages/types/src/permissions.ts`.
2. Add its label, description and group to `PERMISSION_INFO` in `packages/core/src/permissions.ts`.
3. Insert it into `permission_catalog` in the same position. Applied migrations are never edited, so use a new
   migration; `docs/reference/features/tenancy.md` still says to extend the `0005_access.sql` seed, which holds only while that
   file is unapplied.
4. Enforce it on the route with `@RequirePermission('<key>')` (`apps/server/src/modules/workspace/require-permission.ts`)
   and, for a privileged write, `@AuditDenied('<action>')` plus `AuditService.write`.
5. Check anti-escalation: roles and members may only be changed within the caller's own permissions
   (`apps/server/src/modules/workspace/rbac.ts`).
6. Gate the UI with `can()` from `@wb/core/permissions`; the builder admits anyone holding at least one permission.
7. Tests: `access_rbac.int-spec.ts` (catalog route), the new route's contract and cross-tenant cases.

Table actions, access levels and module actions are separate lists (`TableActionEnum` and `AccessLevel` in
`packages/types/src/access.ts`; `LEVEL_ORDER` is private to `apps/server/src/modules/access/levels.ts`) and change together with the `0005` check constraints and the effective-access
function (`docs/reference/features/access.md`, "Extension points").

## A rule

The rules engine (the internal design notes, reference `docs/reference/features/rules.md`) is built.
This section says where a rule plugs in, so nobody invents a second path.

- **Where rules are stored.** Migrations `0012_rules`, `0014_rules_hardening`, `0015_rules_calc` and
  `0016_calc_override_readset` add `rules`, `rule_versions`, `rule_usages` and `rule_compare_reports` (tenant tables, the
  usual tenant rules), and `apps/server/src/modules/rules` holds `RulesService`, `RuleResolver`, `RuleImpactService`,
  `RuleRecomputeService`, `RuleCompareService` and `RuleExplainService`. Everything resolves a rule through `RuleResolver`
  (by key, effective date or pin). Versions are drafted, tested, published and retired; publishing may need a second person
  (four-eyes, `settings.rules.publisherMustDiffer`); retiring re-checks the callers and answers 422 `rule_callers_break`
  when it would break one; a usages route lists callers; compare reports check a calculated column against stored values
  and are signed off.
- **Four rule kinds**: expression, decision table, term list, code (JavaScript in the existing function sandbox, a
  leaf that expressions cannot call). Rules are pure: inputs, params and an evaluation date, no database, clock or
  network. A new kind is one evaluator in `packages/logic` plus a publish check.
- **Calculated columns** hook into `RowWriter.write` after dropping no-op cells and before the write, so the input
  and its computed values commit together with one version bump. A write naming a calculated column fails
  `column_calculated`. The column's `calc` config is checked where columns are saved (`apps/server/src/modules/tables/`).
  Table **checks** (`block` or `warn`, a rule or a formula) run in the same write.
- **Other consumers**: Inflow filters may call rules and mappings accept `{rule, inputs}` or `{expression}` (strict mode);
  workflow checks, conditions, transforms, effects and timers resolve through the pipeline stages in
  `apps/server/src/modules/engine/pipeline/stages/`; forms call rules from their logic fields.
- **The test console** is the builder app's Rules area (`apps/builder/src/components/rules`); the rule pickers there are
  the one picker every consumer reuses.
- **Permissions**: `manage_rules` and `publish_rules`, added as in "A permission".
- **Evaluators**: new conditions use `@wb/logic` through `@wb/forms/logic` (legacy mode) or the rules module; add no other
  expression library. The one remaining old evaluator is the Inflow filter's `json-logic-js` (see
  [inflow.md](inflow.md#rules-engine-and-inflow)).

## Other common extensions

| Want | Where |
| --- | --- |
| A new job kind or queue | `apps/server/src/modules/jobs/queues.ts` routing, one `@QueueConsumer`; [platform-service.md](platform-service.md) and `docs/reference/features/platform.md` ("Extension points") |
| A new endpoint on a tenant resource | `@TenantWorkspace()` or `@TenantFrom(kind, param)`, a `@Contract` DTO, a cross-tenant case; a new entity kind extends `ENTITY_TABLES` and `private.entity_workspace` together |
| A function binding kind | `docs/reference/features/functions.md` ("Extension points"): `BindingKindEnum`, `BindingResolver`, `bindings-schema.ts` |
| A function helper | `packages/functions/src/helpers/create-helpers.ts` and `helpers-dts.ts` |
| A new environment variable | `EnvSchema` in `apps/server/src/config/env.ts` and `apps/server/.env.example` |
| An integration operation or auth type | [integrations.md](integrations.md) |
| A new realtime event | `RealtimeService` `notify*` method after commit, id-only payload, type in `packages/types/src/events.ts` |
