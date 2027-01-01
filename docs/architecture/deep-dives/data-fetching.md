# Data fetching

Code is the source of truth; details per feature are in `docs/reference/features/platform.md`.

Browsers never talk to the database for data. Every read and write goes through the `/v1` API ([platform-service.md](platform-service.md)) via one platform client; TanStack Query caches the results; Realtime only tells the client when to refetch. Why: authorization, validation and audit live in one place (the service), and the client has no second path to keep consistent.

## Platform client

`createPlatformClient` (`packages/core/src/platform/client.ts`) is isomorphic: the same code runs in the browser and on the server.

- Methods: `get`, `post`, `put`, `patch`, `del`, `getBlob`, `lsnFor`, `raiseMinLsn`.
- Sends `Authorization: Bearer <token>` from `getAccessToken`, and `x-wb-client: ops|builder`, which the server records as row origin `ui`.
- Every non-2xx response throws `PlatformHttpError(status, code, message, details)` (`packages/types/src/errors.ts`). With no error envelope, the code comes from the status (`FALLBACK_CODE`).
- Idempotency: routes in `IDEMPOTENT_ROUTES` (create row, bulk patch rows, start run, fire transition) get an `Idempotency-Key` (uuidv7) generated once per call. A network failure on a keyed request is retried at 200 ms and 600 ms with the same key, so a retry cannot double-apply.
- Read-your-writes: each response's `x-wb-lsn` raises a per-workspace in-memory LSN, never lowering it. Every GET sends it back as `x-wb-min-lsn`, and the server routes to a replica only if it has caught up. Entity routes carry no workspace id, so the client learns a `/v1/<resource>/<id>` to workspace map from `x-wb-workspace` (capped at 500 entries).
- In the browser the LSN persists in a short-lived cookie `wb_lsn_<ws>` (`packages/core/src/platform/lsn-cookie.ts`, 300 s, not HttpOnly) so a full page load still reads its own writes. `platformServer()` (`packages/core/src/platform/server.ts`) seeds LSNs from request cookies. The server never trusts the value; `ReplicaRouter` clamps it.

React wiring: `PlatformProvider` and `usePlatform` in `packages/core/src/platform/react.tsx`. Ops mounts it in `apps/ops/src/components/platform-provider.tsx`. The builder has its own copy (`apps/builder/src/lib/platform.ts`, `platform-client.ts`) and does not use core's provider.

## TanStack Query

`QueryProvider` (`packages/core/src/query/provider.tsx`) sets staleTime 30 s, refetch on window focus, and devtools only with `NEXT_PUBLIC_QUERY_DEVTOOLS=true` in dev. Retry is up to 2 attempts, skipping errors whose code starts with `PT`, `PGRST` or `42501`. Code differs from intent here: that predicate is from v2 SQLSTATE codes, and `PlatformHttpError.code` is now a catalog name such as `not_found`, so 4xx errors are retried too unless the query sets `retry: false`.

Query keys come from two app-level factories (`tk` in core, `qk` in the builder), each scoped by workspace or entity id so a cache never mixes tenants:

| Factory | File | Shape |
| --- | --- | --- |
| `tk` | `packages/core/src/table-grid/keys.ts` | `['ws', ws, ...]`, `['table', id, ...]`, `['table', id, 'row', r, ...]`, `['run', id, ...]` |
| `qk` (builder) | `apps/builder/src/lib/query-keys.ts` | entity-prefixed, e.g. `["modules", ws]`, `["table", id]`, with `*All` prefix helpers for invalidation (`runsAll`, `eventsAll`, `jobsAll`, `tableAccessAll`, `auditAll`) |

The link-picker key is deliberately not under `rows`, so a row refetch does not refetch pickers. `packages/core/src/query/keys.ts` is a v2-era factory still exported from core with no v3 app using it.

Grid hooks (`packages/core/src/table-grid/use-table-query.ts`): `useRows` is an infinite query with a keyset cursor (page size 100) and structural sharing that keeps newer row versions; `useRefreshRows` refetches the loaded pages and merges so pending cell edits are kept; `useFacets`, `useTableMeta`, `useMyAccess` are plain queries.

## Realtime invalidation

Realtime is the server's socket.io gateway at `/v1/realtime` (private topics, ids-only payloads plus `lsn`). It never writes the cache. On an event the client raises its min LSN, then invalidates or refetches through `/v1`. Why: the push carries no row data, so it cannot leak anything the API would refuse.

Topics (`realtimeTopics` in `@wb/types`): `user:<id>`, `ws:<ws>:table:<t>`, `ws:<ws>:runs`, `ws:<ws>:inflow`. Events: `row_changed`, `notification`, `run_changed`, `job_changed`, `inflow_run_changed`.

- The v2 row-change hook (`useRealtimeInvalidate`) was removed; the v3 apps subscribe through `packages/core/src/query/broadcast.ts`.
- `useBroadcast` (`packages/core/src/query/broadcast.ts`): ref-counted subscription on the one shared socket (`packages/core/src/realtime/socket.ts`, which fetches a fresh token on every connect and refreshes it before expiry); runs `onResync` after the topics are re-subscribed following a drop, and a failed topic is retried on window focus, because pushes missed while disconnected are gone.
- `useTableChanges` (`packages/core/src/table-grid/use-table-changes.ts`): batches changed row ids (300 ms debounce, 2 s max wait). An empty list means anything may have changed.
- Ops: `useRunsRealtime` (`apps/ops/src/components/runs/run-bits.tsx`) and `useRecordChanges` (`apps/ops/src/components/record/use-record-changes.ts`), which refetches behind a sequence guard and keeps the newer version.
- Builder: `apps/builder/src/lib/runs-channel.ts` and `inflow-channel.ts` manage channels (250 ms teardown grace so navigation does not flap); `use-runs-realtime.ts` debounces 250 ms and `use-inflow-realtime.ts` throttles 1,000 ms. Every (re)join refetches. Ops: `useRunsRealtime` (`apps/ops/src/components/runs/run-bits.tsx`) coalesces 250 ms and waits for the previous refetch round before the next.

## Errors to UI copy

Server messages are never shown as titles. Builder: `apps/builder/src/lib/errors.ts` has `ERROR_TITLES: Record<ErrorCode, string>`, so a new catalog code without copy fails to compile; unknown codes show "Something went wrong". `describeError` returns `{title, fieldErrors?, issues?, problems?}` by reading `details`:

- `invalid_values`, `invalid_form`: `details.errors`, a field map.
- `type_mismatch`, `validation_failed`, `invalid_config`: `details.issues`.
- `invalid_definition`: `details.problems`.

`asPlatformError` is duck-typed because the error class can load twice across bundles.

Ops and the grid handle specific codes inline: `cellErrorFrom` (`packages/core/src/table-grid/cell-save.ts`) maps `invalid_values`, `version_conflict` (shows "Changed by someone else", keeps `details.current`), `column_read_only`, `state_locked`, `schema_changed`, `file_too_large`, `mime_not_allowed`. Transition dialogs handle `invalid_form`, `row_changed`, `checks_failed`, `warnings_unconfirmed` and `precheck_failed`. A 404 on a record or run view shows "not found" (also for 403, since existence is not leaked); notification and workspace lists treat 404 as empty.

`packages/core/src/errors.ts` (`parseRpcError`) is v2 residue still exported from core; v3 code uses `PlatformHttpError`.

## Rules of thumb

- Fetch through the platform client; never import a database client in an app.
- Key every query with its workspace or entity id; invalidate with the `*All` prefix helpers.
- Do not write realtime payloads into the cache; refetch.
- Mutations that create or bulk-change rows rely on the client's automatic idempotency key; do not add your own.
