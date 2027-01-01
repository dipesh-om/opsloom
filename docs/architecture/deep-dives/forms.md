Code is the source of truth; details per feature are in `docs/reference/features/forms.md`.

# Forms

A form is a versioned `schema_version: 3` definition that collects values for a table row (bound fields) and/or for a
workflow run (run-local fields). One TypeScript validator, `validateForm`, runs in the browser and in the service. This
page explains how the pieces fit; field types, limits and error codes are in `docs/reference/features/forms.md`. Decision log:
[architecture decisions](../decisions/README.md).

## Packages and where code runs

| Piece | Path | Role |
| --- | --- | --- |
| `@wb/forms/logic` | `packages/forms/src/logic/` | pure subpath (no React, no I/O): schema, `validateForm`, column binding, publish checks, JSONLogic and templates |
| `@wb/forms` | `packages/forms/src/components/` | React renderer, executor, hooks |
| `FormsModule` | `apps/server/src/modules/forms/` | form and version storage, publish, server checks, row submit |
| types | `packages/types/src/forms.ts` | `FormRoot`, `FormField`, `FormAction` shared with the service |

`@wb/forms/logic` is the one JSONLogic and template implementation used by forms and the engine, and it runs on `@wb/logic` legacy mode (Task 66; the old evaluator was retired). The one exception is Inflow filters, which still use `json-logic-js` (`apps/server/src/modules/inflow/mapping/mapping.ts`) until the D4 check. Keeping it
pure lets it run under plain `node --test` and in the browser without a bundler-specific build. See [engine.md](engine.md#rules-engine-built-side-by-side-until-the-inflow-check).

## Lifecycle and why versions are frozen

Versions are `draft`, `published` or `archived`, one draft per form. Publishing archives the previous published version and
moves `forms.published_version_id`. A published or archived version never changes (DB trigger `private.form_version_frozen`,
`PT409 not_draft`). Reason: a run or transition pins a form version, and a submission must be validated against exactly the
definition the person saw. Editing means cloning the latest version into a new draft.

## Column binding

A field with `column` is bound to a table column. `resolveDefinition(def, columns, access?)` merges the column into the
field: type (via `FIELD_TYPE_FOR_COLUMN`), label, `required`, `unique`, rules, currency, select choices and link table. The
field may only tighten the column's rules (publish check uses `isAssignable`), never loosen them. Reasons:

- **The table stays the authority.** A form cannot admit a value the column would refuse, so form writes and grid writes
  agree.
- **Access folds in at resolve time.** Per-column levels from the actor's role make a hidden column `visible_if: false` and a
  read-only one `read_only`; a column missing from the access map is hidden (fail closed, see
  the human decision log (internal)).
- **Drift degrades, not breaks.** A field bound to a column that was deleted, or is now a status or system column, becomes
  run-local (its `column` is dropped) at resolve time; publish checks reject it for a new version.

Fields without `column` are run-local; their values go to the run context, nested under `settings.store_at` when set.
`planFormWrites(def, values, {mode})` splits validated values into `{row, run}`; computed, read-only and statically hidden
bound fields are never written, so a form cannot overwrite what the user could not edit.

## Validator parity

v2 kept two validators (SQL and TypeScript) and a case file to force them to agree. v3 has one implementation, so parity is
between environments, not languages:

- `validateForm(definition, input, root, serverChecks?)` is deterministic over its arguments. The browser calls it with no
  hooks (shape, required, per-type rules); the service calls it with `ServerChecks` hooks (member, link, file, unique,
  Function, verification) built by `buildServerChecks` (`apps/server/src/modules/forms/form-server-checks.ts`).
- Shared cases live in `packages/forms/src/logic/cases.json` and are exercised by `packages/forms/src/logic/validate.test.ts`
  and by the server integration specs `apps/server/test/integration/forms_validate.int-spec.ts` and
  `forms_verification.int-spec.ts`, so one case list covers both sides.
- Hooks run only after the shape check passes, and their lookups are batched (`prefetch`) with budgets, so a large group
  field cannot turn one submit into thousands of queries.

The server never trusts the client's result. Every submit re-runs `validateForm` with `root.actor` rebuilt from the caller,
the stored row (never caller-supplied row values) and the workspace timezone.

## Condition root

`visible_if`, `read_only_if`, required logic, computed fields, action conditions and display text are JSONLogic over one root
built by `formScope`: `row`, `run`, `workflow`, `actor`, `form` and (inside group rows) `item`. One root for every logic field
means a condition written for visibility can be reused for a computed value. See `docs/reference/features/forms.md` for the keys.

## Verification

A `verification` field proves that a connector call succeeded for these exact values. The browser runs the call through the
integration executor (context `verification`), which writes a ledger row and returns `call_id`; the field stores
`{call_id, ok, at}`. The client is not trusted: on submit the service re-reads the ledger row and requires the same workspace,
the field's operation, the same actor, `ok = true`, an age within `max_age_minutes` (default 1440), and that the call's
recorded inputs equal the inputs re-rendered from the submitted values. The first four conditions are in the `WHERE` clause,
so a missing, foreign, other-user or failed call all read the same ("Verification failed. Verify again"); the answer leaks
nothing about other users' calls. The last check is what stops a person verifying one PAN and submitting another. The
executor side is in [integrations.md](integrations.md).

## Actions

An action calls a connector operation while someone fills the form and writes mapped output into fields. Trigger is exactly
one of `on_change` keys (debounced 400 ms), `on_load` or `button`; `when` gates it; `inputs` are templates; `map` is field
key to JSONPath; `on_error` is `message` or `ignore`. Actions run in the browser through `POST /v1/integrations/execute`
(context `form_action`); they are conveniences, and the server does not trust their output. Anything that must be trusted is a
verification field. Function-backed `on_change` actions are not wired (open question in the feature doc). API-sourced select
options (`options_source`) use the same executor (context `options`, read-only operations only, cached 5 minutes).

## Where forms are used

| Use | How |
| --- | --- |
| Table rows | `POST /v1/tables/:id/rows` and `PATCH /v1/tables/:id/rows/:rowId` with `formVersionId`, served by `FormsService.submitRowForm`; invalid input is `422 invalid_form` with per-path errors |
| Run start and transitions | the engine pins a form version on the workflow or transition; stage 2 of the pipeline calls `FormsService.validateSubmission`. Run-local `unique` is enforced with `lockRunLocalUnique` (advisory lock, then a scan of other runs' context) |
| Browser | `FormRenderer`, uncontrolled, with client validation from the same `validateForm` |

The row path also re-checks the form's share lock in the write transaction and maps row-writer `invalid_values` back to field
keys, so errors show on the field, not as a generic failure. Details in `docs/reference/features/forms.md`.

## Publish checks

`checkDefinition` (`packages/forms/src/logic/check.ts`) runs for `POST /v1/form-versions/:id/check` (report only) and for
publish (`422 invalid_definition` with `{problems}`). The server supplies the context (`loadCheckContext` in
`apps/server/src/modules/forms/form-check-context.ts`): columns, tables, operations with `readOnly`, Functions. Checks cover
column bindings, link targets, pattern safety, verification and action operations, and Function computed fields. Publish is
where a dangling reference is caught, because a published version is immutable and must never fail later for a reason the
author could have seen.

## How to add a field type

1. Add it to `FIELD_TYPE_LIST` in `packages/types/src/forms.ts`, and to the schema and rules in
   `packages/forms/src/logic/schema.ts`.
2. Add its branch to `validateForm` (coercion, per-type rules); add a `ServerChecks` hook and its implementation in
   `form-server-checks.ts` if it needs lookups.
3. Add cases to `packages/forms/src/logic/cases.json`.
4. Add a widget under `packages/forms/src/components/fields/` and map it in `dispatch.tsx`.
5. If it binds a column, extend `FIELD_TYPE_FOR_COLUMN` and `fieldTypeSchema` in `packages/forms/src/logic/columns.ts` and the
   publish check.
