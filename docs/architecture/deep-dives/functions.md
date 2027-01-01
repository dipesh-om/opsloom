# Functions architecture

Code is the source of truth; details per feature are in `docs/reference/features/functions.md`.

Functions are the one place tenant-authored logic lives: small synchronous JavaScript, typed in and out, versioned, tested before publish. This page explains how the pieces fit and why. Limits, helper tables, routes and the data model are in the feature doc and are not repeated here.

## Shape

```
builder (Monaco, live preview) --> Web Worker host  --\
server  (invoke, /functions/run) --> worker_threads pool --> QuickJS/WASM sandbox (packages/functions)
tests                            --> in-process host  --/
```

- `packages/functions` holds the sandbox (`packages/functions/src/sandbox.ts`), the helper library, `executeFunction` and the three hosts under `packages/functions/src/hosts/`. It is browser-safe; the Node host is a separate entry (`@wb/functions/node`).
- `apps/server/src/modules/functions/` holds everything that needs a database: versions, publish, pinning, bindings, audit.
- Types shared by both sides (`FUNCTION_LIMITS`, `Binding`, `FunctionRef`) live in `packages/types`.

## Why a sandbox with no I/O

A function never touches the database, network or clock. Data enters only through declared bindings, resolved before the code runs; time enters as the call's own `now`. Reasons (see [the architecture decisions](../decisions/README.md)):

- Tenant code runs inside the server process. QuickJS/WASM gives a fresh runtime per call with hard CPU, memory and stack limits and no host objects to escape through (`packages/functions/src/escape.test.ts` covers escapes).
- No I/O makes the result a pure function of `(code, input, now)`. That is what makes browser/server parity testable and what lets a test fixture stand in for a binding.
- No wrapper holds a transaction across the call. `invoke` loads the version, resolves bindings in short transactions, runs the sandbox with no transaction open, then writes the audit row in a fresh one (the same three-phase rule as jobs, see [platform-service.md](platform-service.md)).

## Bindings: access as the acting user

`BindingResolver` (`apps/server/src/modules/functions/binding-resolver.ts`) turns declared bindings into values merged into `input`. `row`, `lookup`, `query` and `schema` bindings read through the same access layer as the REST routes, as the acting user. A function therefore cannot see more than its caller: hidden columns are absent, row scope is applied, and a `schema` binding's `linkTable` is `null` when the actor cannot view the target.

Why resolved server-side and up front rather than a callback from the sandbox: the sandbox stays synchronous and pure, binding cost is bounded before any code runs (10 lookup/query bindings, 5,000 rows, 2 s; `binding_limit`), and the limits count rows actually returned, not declared limits.

`read_as: workflow` switches named tables to the workflow actor. Only the engine sets it, from a published transition's own declaration; the HTTP routes never do. A non-user actor has full access inside its workspace under the general access rule (the internal decision log).

Link cells in bindings and function inputs are row ids, not `{id, title}`, matching the type schema. Row reads elsewhere return `LinkRef`; that difference is deliberate and decided (the internal decision log).

## Versions and pinning

A version is draft, published or archived; only drafts are editable, enforced in the service and by a database trigger. Publish needs at least one test and all tests passing. Why: a consumer must be able to rely on a published version never changing.

Consumers (transitions, emitters, forms, Inflow mappings) pin a `FunctionRef` to the function's current published version when they themselves publish (`apps/server/src/modules/functions/pinning.ts`). The pin is never re-resolved per call, so publishing a new function version cannot change the behaviour of an already-published workflow or form. A pinned version keeps running even after the function is archived; only a fresh, unpinned reference is refused. `checkRef` reports design-time problems (outdated pin, binding shape not assignable to the input schema, bad `check` output contract), and an unresolvable binding set fails closed.

## Browser/server parity

The same QuickJS build and the same helper source (`HELPERS_SOURCE`, evaluated inside the VM from the helper's own `toString()`) run in all three hosts. Parity is tested, not assumed:

- `packages/functions/src/cases.ts` (compiled to `cases.json`) is the shared case file.
- `packages/functions/src/parity.test.ts` runs it against the Node and in-process hosts.
- `scripts/e2e/tests/functions/parity.e2e.ts` runs the same cases through the browser host in Chromium.

Determinism choices that make this hold: `Math.random`, `Date.now()` and `new Date()` throw inside the VM; local time is UTC; there is no `Intl` (number formatting is a helper). Why it matters: the builder preview must show what the server will compute.

## Validation and errors

`executeFunction` (`packages/functions/src/execute.ts`) validates input against `inputSchema`, runs the host, then validates output against `outputSchema`. Boundary failures are `type_mismatch`; thrown errors are `function_error`; overruns are `function_timeout`. These are catalog codes (`packages/types/src/errors.ts`). The UI copy mapping is in [data-fetching.md](data-fetching.md).

## Audit

`invoke` writes one append-only `function_results` row per real call, after the sandbox returns. A failed audit write fails the call: an unrecorded result is judged worse than a lost one. Fixture runs (preview/test) are not audited.

## Where the code differs from the specs

- The HTTP routes are workspace-scoped (`/v1/workspaces/:ws/functions/bindings` and `/run`), not tenant-from-body as in the first interface draft; decided 2026-09-29 (the internal decision log).
