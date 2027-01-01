# CE-M5b: attach a file that already exists in another cell (copy on attach)

Status: **proposal, default taken** (design question on #298 left open: reference or copy). Builds on `ce-m5-attach-storage-object.md` (migration origin, merged as #298).

## 1. Problem

A user wants a file cell of row B to hold a file that row A's file cell already holds (re-use a certificate, a photo, a document) without downloading and re-uploading it. Today the only way to get bytes into a cell is `upload-url` (client uploads) or the migration origin (importer places bytes in the row folder).

The storage layout makes a shared reference unsafe. Paths are structurally tied to their owner: `<workspace>/<table>/<row>/<name>`, enforced by check constraints on `row_attachments` and `row_file_uploads`, and by the cell check in `row-values.ts` (a path must sit in the writing row's own folder). The bytes of a row are removed with its folder (`collab/purge.handler.ts` removes the row prefix, `purge.consumer.ts` the table prefix, `platform/purge.handler.ts` the workspace prefix).

## 2. Decision (fail-closed default): copy, never share

Attaching **copies the object, server side, into the target row's own folder**. The target holds its own object under a fresh path. Nothing is shared, so:

- deleting one holder (a cell value, a row, a table) can never delete the bytes another holder uses: **no reference counting and no change to any purge path**;
- every existing invariant (path inside own row folder, attachment/file-cell exclusivity under `lockObjectPath`, download only of a path the stored cell holds) stays true without exception;
- the cost is storage duplication, bounded by the 25 MB per-file cap.

Reference counting was rejected: it would touch four delete paths and the path check constraints, and a counting bug deletes someone else's file (unrecoverable) where the copy design's worst bug is an orphaned object.

## 3. API

`POST /v1/tables/:id/files/attach` (`:id` is the TARGET table), body `{ rowId, columnId, source: { tableId, rowId, columnId, path } }` → 201 `FileRef` (`{path, name, size, mime}`; `path` is the new copy). Like `upload-url`, it returns a reference only: the client then writes it to the cell with the ordinary row write, which re-validates it (issuance recorded for target row and column).

## 4. Who may attach (all must hold, in this order; one `not_found` for every refusal of the source side so nothing is probed)

1. **Target** (same checks as `upload-url`): table not archived; `columnId` a live `file`/`photo_checklist` column of the target table; existing target row: `edit` action, row in view scope (else `not_found`), row in edit scope (`row_scope`), column writable; a fresh uuidv7 `rowId`: `create` action.
2. **Source, same workspace only:** the source table is loaded with the caller's workspace id; another workspace's table id is indistinguishable from a missing one (`not_found`). The workspace of the path must equal the caller's.
3. **Source read access = the access the download route requires:** `view` action on the source table, the source row inside the caller's view scope, the source column not hidden from the caller, and `path` is one of the files the STORED source cell holds, inside that row's folder. Anything else: `not_found`.
4. Size and type are taken from storage (`objectInfo`), never from the caller; the object must be at most `FILE_LIMITS.maxBytes` and `isMimeAllowed` (and `isPhotoMime` for a photo checklist target). A photo checklist source is a valid source; a target `file` column takes any allowed type.
5. Archived source table: allowed (read access is unchanged by archiving, as with download).

## 5. Read, audit

- **Read:** unchanged. The copy is an ordinary held path of the target cell, so `files/download-url` applies the target cell's view rules; losing access to the source later does not affect the copy, and the copy confers no access to the source row.
- **Audit:** one entry `file.attach` per call: ids of the source table/row/column and target table/row/column, size. No path and no file name.
- **Orphans:** a call whose returned ref is never written leaves an object in the target folder, exactly like an unused `upload-url`. The copy records its `row_file_uploads` row so the attachment register refuses the path.

## 6. Copy mechanics

New `StorageBackend.copy(bucket, from, to)`: create-only (an existing destination is an error, as upload), content type preserved, the destination is a new uuidv7 object name (`tableFilePath`), source untouched. Local: temp copy then `publish`. GCS: server-side copy with `ifGenerationMatch: 0`.

## 7. Tests (failing first)

Unit: storage `copy` (local and GCS emulator) keeps bytes and mime, refuses an existing destination, leaves the source.
Int `file_attach.int-spec.ts` `[security]` `[rows]`:
- happy path: copy has a new path in the target folder, same bytes/mime/size, written to the cell and downloadable; source cell unchanged;
- delete the source row's cell value, then purge the source row: the copy still downloads (independence);
- deleting the target cell value does not touch the source;
- source row outside the caller's view scope, hidden column, no `view` on the source table, a path the source cell does not hold, a path of another row: all `not_found`;
- cross-tenant: a source table of another workspace, and a path under another workspace's prefix: `not_found`, nothing copied;
- target without `edit`, outside row edit scope, column read-only, archived table: refused as `upload-url` refuses;
- an over-size or disallowed type object: refused; caller-supplied size or mime ignored;
- the audit entry exists and holds no path or name.
