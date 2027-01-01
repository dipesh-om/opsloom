Code is the source of truth; details per feature are in `docs/reference/features/builder-ui.md`.

# Builder UI

`apps/builder` is the admin app for building: modules and tables, workflows, forms, functions, integrations, Inflow connections, runs and events, and workspace settings. Like ops, it is a client of the `/v1` API and holds no rule of its own. Gates in the UI only hide navigation; the server re-checks every request ([security](security.md)). The app never holds the service key.

## Routes and gating

All routes are under `/w/[ws]` (`apps/builder/src/app/w/[ws]`). Each page file is a thin server component that renders a component tree from `apps/builder/src/components/`. `apps/builder/src/lib/nav.ts` holds the gates (`builderNav`, `canOpen`): an item shows when the caller holds any of the permissions listed for it, and a route the caller cannot open renders "You don't have access to this page". Workflows and runs are open to every member because per-workflow rights are decided by the server. Why one table of gates: the sidebar and the route guard cannot disagree.

Settings pages (workspace, members, invitations, roles, attributes, audit) gate inside the component because one layout serves several permissions. A URL with no page gets the standard Next.js not-found page.

## Data layer

- `apps/builder/src/lib/query-keys.ts` (`qk`) is the only place query keys are made, so invalidation after a mutation is by key, not by guesswork.
- `apps/builder/src/lib/errors.ts` (`describeError`, `ERROR_TITLES`) maps API error codes to titles and messages. Unknown codes fall back to the server message; the UI never shows a raw stack or id.
- `apps/builder/src/lib/platform.ts` and `platform-client.ts` give one `createPlatformClient` instance per mount, shared with the embedded grid (no second client).
- Realtime hooks (`use-runs-realtime.ts`, `use-inflow-realtime.ts`) use the same ids-only private topics as ops and refetch through the API.

## Editing patterns

- `apps/builder/src/components/access/edit-queue.ts` serialises access edits (roles, grants) so rapid changes apply in order and a failure rolls back the screen to server state. Why: grants replace each other whole; interleaved writes would lose changes.
- Held drafts (`held.ts` files per area, `apps/builder/src/components/workflow/held-drafts.ts`): an unsaved form or settings draft is held in memory per entity while the user navigates, and dropped on a successful save. Nothing is stored in the browser beyond per-viewer conveniences.
- Autosave (`autosave.ts`, `coalesce.ts`): the form builder and function editor coalesce edits and save drafts; publishing is always explicit and checked by the server first.
- Drag reordering of modules and tables is serialised.

## Table designer and the Data tab

`/w/[ws]/tables/[table]?tab=` has tabs `columns`, `data`, `workflows`, `inflow`, `access` (`apps/builder/src/lib/table-tabs.ts`). The Data tab is a thin wrapper over the ops grid ([ops-ui](ops-ui.md#one-grid-two-apps)), persisted in the URL and the caller's saved state, with `readOnly` for archived tables. With `?as=role:<key>` or `?as=user:<uuid>` (needs `manage_access`) the Access and Data tabs show the read-only View as preview, built on `POST /v1/tables/:id/explain`. Attribute and scope screens show labels, never raw ids ([tenancy-and-access](tenancy-and-access.md#row-scopes-and-attributes)).

## Shared blocks

`packages/ui/src/blocks` holds blocks both apps use (page header, confirm, empty state, data grid, member and role pickers, condition and JSON editors, theme).

`@wb/ui/blocks/code-editor` (`packages/ui/src/blocks/code-editor/index.tsx`) exports `CodeEditor`, loaded with `next/dynamic` and `ssr: false` so Monaco is its own chunk and never renders on the server. `editor.tsx` is the implementation; `typescript.ts` holds the pure helpers with no Monaco import, so node tests can run them. Props include `language`, `value`, `onChange`, `readOnly`, `declarations`, `markers`, `path`, `onMount`. Function-specific checking (the shadow model, `silenceJavascript`) stays in `apps/builder/src/components/functions/` because it is page-global. Other apps import the block, never Monaco directly.

## Function editor and Inflow

The function editor (`apps/builder/src/components/functions`) pairs Monaco with input and output schemas, a test runner and version history; execution is always on the server in the sandbox ([security](security.md#function-sandbox-and-csv), [functions](functions.md)). The Inflow tab and connections page configure imports; secrets are write-only and the UI shows only `has_secret` ([inflow](inflow.md)).

## Not in the builder

Platform admin (console, break-glass, platform audit) lives in the separate `apps/admin` app, not in the builder ([tenancy-and-access](tenancy-and-access.md#platform-roles-and-break-glass)).
