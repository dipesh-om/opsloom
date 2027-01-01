# CE-M5: attach an existing storage object as a file cell (migration origin)

Status: **approved** (Q1 and Q2 answered yes; built in the same PR). Q2 also applies upload-url's type rule (`isMimeAllowed` on the stored type and the name), so the path taken cannot widen what is accepted. Builds on `ce-m1-m2-import-mode.md` (merged) and CE-M4 (legacy ids, merged).

## 1. Problem

A migrated row may need a file cell (`FileRef[]`) pointing at a file that is already in the `table-files` bucket. Today `validateFileRefs` / `resolveFileRefs`
(`apps/server/src/modules/rows/row-values.ts`) accept a path only if all of these hold:

1. it sits in the row's own folder `<workspace>/<table>/<rowId>/…`, no `..`;
2. it is not a `row_attachments` path (live or soft-deleted);
3. `row_file_uploads` has an issuance for this workspace, table, **row and column** (the `upload-url` route writes it);
4. `StorageService.objectInfo` finds the object (its `size` and `mime` replace the caller's).

Check 3 is what a migration cannot satisfy: no one called `upload-url` for the column, and the row id is the importer's own (CE-M1 requires a caller `id`).

## 2. Proposal (smallest change)

For origin `migration` only, `resolveFileRefs` skips check 3 and keeps 1, 2 and 4. Nothing else changes: ordinary writes, forms, API keys and the engine still need the issuance.

- The row folder is known before the row exists, because the importer supplies `id` (CE-M1). So the importer puts the bytes at `<workspace>/<table>/<rowId>/<name>` and sends `{path, name}` in the cell. `size` and `mime` still come from storage.
- The guard is the `MigrationWriteToken` already required by `RowWriter` for this origin (workspace, open window, unrevoked key, batch re-checked in the call's transaction). No new route, no new scope, no DTO change: a `file` column value in `MigrationRowsRequest.values` already is a `FileRef[]`.
- Check 2 and the per-path advisory lock (`lockObjectPath`) stay, so a path cannot be both an attachment and a file cell.
- The path is recorded in `row_file_uploads` (column, row) when attached, as `upload-url` does. Without it the attachment register would accept the path once the cell stops holding it (review of #298, MED 1).
- A malformed path or an object without a content type refuses that cell like a missing object, never a 500 for the call (MED 2).
- A path already held by the cell's current value is unchanged (existing behaviour), so a re-run is a no-op.
- `photo_checklist` photos use the same function and get the same rule.
- No bytes are copied or moved by the server (the non-goal in CE-M1 stays: M5 attaches what is already there).
- Audit: unchanged (the batch call already writes one entry with counts); no path or name is added to it.

## 3. Tests (failing first)

Int, `migration_file_cells.int-spec.ts`, tags `[security]` `[rows]`:
- migration write with a ref to an existing object in the row's folder, no `row_file_uploads` row: stored, `size`/`mime` from storage, a caller-supplied size is ignored;
- a path in another row's, table's or workspace's folder, with `..`, or a missing object: refused (`422`, one message), nothing written;
- a path that is a `row_attachments` row: refused;
- the same call without the migration token path (an ordinary `PATCH`/`POST` row write with the same ref, no issuance): still refused (guard against widening);
- re-run with the same ref: `unchanged`;
- `photo_checklist` shot photo: same;
- closed window or revoked key: nothing attached (existing gates).

## 4. Open questions for the reviewer

- **Q1 (answered: yes) Where do the bytes come from?** Proposal: the importer uploads them straight into the row folder with the service credentials (or the owner's tooling) before the rows call. If the bytes live in a different bucket or path of the old system and the server should copy them, that is a larger item (a copy job, size caps, virus/mime policy) and needs its own design.
- **Q2 (answered: yes) Size cap and type rule.** The 25 MB attachment cap is enforced at `upload-url`. A directly placed object is not capped by the rows call. Proposal: refuse an object over 25 MB at attach time too (same constant), so the limit does not depend on the path taken.
