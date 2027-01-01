# SP-CB-08: composite and partial unique keys, table indexes (design note)

Register row SP-CB-08 (platform request from a downstream build, human decision 17 Oct "file all, encryption first").
Status before this note: "To be designed".

## Problem

Today uniqueness is one flag on one column (`data_columns.unique`, index `ux_<column hex>`), and the only indexes are the
per-type ones the platform picks. A real data model needs:

1. a **composite** unique key, e.g. one active booking per (vehicle, day);
2. a **partial** unique key, e.g. unique only among live (not archived) rows, or only where a status column equals a value;
3. a plain **index** over several columns, for lookups the per-column indexes cannot serve.

## Decisions

- **Storage: a new table `public.data_table_keys`**, not `data_tables.settings`. `settings` is replaced wholesale by
  `PATCH /tables/:id` (a client write would silently drop keys without dropping the index). Columns: `workspace_id`, `id`,
  `table_id`, `key` (slug, unique per table), `column_ids uuid[]` (1 to 8, ordered), `is_unique bool`,
  `live_only bool` (adds `where archived_at is null`), `where_column_id uuid null` + `where_equals jsonb null` (optional single
  equality filter on a column), `created_at`. Column **ids**, not keys, so a column rename needs no rewrite. Tenant wall RLS and grants as `data_columns`.
- **Physical index** `uk_<table hex>_<last 8 hex of the key row id>` (unique) or `ik_...` (plain), built in the same `withDdl`
  transaction as the metadata (DDL lock held, writers held off). `ci_trim` types use the same `lower(btrim(c))` expression as the
  single-column unique index; nulls never collide (Postgres semantics, same as today).
- **Predicate is restricted**: `live_only` and/or one `column = scalar` test. No free SQL, so no injection surface; the value goes
  through a typed literal built from the column's own validated type.
- **Existing rows**: a unique key first runs a violators report (same shape and 20-sample limit as `setUnique`); `dryRun` returns it,
  a real call with violators is `422 constraint_violators`, nothing changed. Large tables: built synchronously in the DDL
  transaction (lock held for the build). The deferred `build_index` path is column-keyed and is a follow-up, not in this change.
- **Write errors**: `23505` on `uk_*` maps to `invalid_values` "Already used by ..." on the key's first column, like the
  single-column index (no leak of the other row unless the writer can view it, reusing `uniqueConflictError`).
- **Protection**: deleting or changing the type of a column that a key uses is `409 column_in_use` (`usedBy kind 'table_key'`);
  deleting the key drops the index. Archive of the table keeps keys.
- **API**: `GET /v1/tables/:id/keys`, `PUT /v1/tables/:id/keys/:key` (`manage_tables`, idempotent on `key`, a changed definition
  rebuilds), `DELETE /v1/tables/:id/keys/:key`. Audited (`table_key.set` / `table_key.delete`).
- Not in the config-as-code package format yet (the format carries column-level `unique` only). Follow-up.

- **Review hardening (Opus review)**: the index name carries the last 8 hex of the key id (a uuid v7 head is the clock, so keys created in
  the same minute would collide); a key cannot be put on a column with an in-flight shadow type change or index build, and the
  shadow type-change path re-checks keys under its lock (the swap drops the old column and its indexes); a plain index needs a btree type;
  the filter value goes through the column type's own validator; the filter on a text column is an exact, case-sensitive match
  (unlike the key itself, which compares text trimmed and case-insensitive).
- **Large tables**: the build is synchronous under `withDdl` (30 s statement timeout, writers held off). A table too big for that fails
  with `statement_timeout` and nothing changes; the deferred `build_index` route is the follow-up.

## Member-attribute columns (third part of the register title)

Member attributes already exist as workspace definitions (`attributes.service.ts`) and are usable in access scopes as
`actor.attributes.<key>`. A table **column** holding a member attribute is a different request (a column typed by an attribute
definition) with no concrete use case in the request text. Default taken: **not built here**; split to its own register row
rather than guessing the shape. Reported in the PR.

## Tests (failing first)

- Pure SQL builder spec: names, `ci_trim`, predicate rendering, rejection of unsupported types and more than 8 columns.
- Integration: composite duplicate rejected and distinct pairs allowed; partial (`live_only`) allows a duplicate of an archived
  row; `where_equals` partial; violators report and `constraint_violators`; column delete blocked; delete key drops the index; permission.
