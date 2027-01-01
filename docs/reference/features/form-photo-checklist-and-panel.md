# Form photo checklist and panel fields

Feature tag: `forms`. Part of [Forms](forms.md); the column type itself is described in [Types](types.md) and the record-page editor in [Ops UI](ops-ui.md).

## Purpose

Two field types for step forms that need photos and context, such as an equipment hand-over or an inspection:

- `photo_checklist` fills a `photo_checklist` column from a form: groups of shots, photos per shot, a verdict per group, remarks, and optionally the earlier checklist beside it for comparison.
- `panel` is a read-only block that shows the record's linked record, one of its related views, or the result of a form action, so the person filling the step sees the context they need.

## Behaviour

### The `photo_checklist` field

```yaml
- key: checklist
  column: checklist          # a column of type photo_checklist; the key must equal the column key (see Limits)
  type: photo_checklist
  label: Photos
  required: true             # "complete": every required shot has photos or N/A, every group with a verdict has one
  rules:
    compare:                 # optional
      from: step
      statusColumn: status   # a status column of the table
      steps: [submitted]     # the step keys whose entry makes the earlier value count
```

- The groups and shots come from the column (`options.checklist`). A form never redefines them, so the record page and every form show the same checklist.
- Submit stays disabled while a shot is short or a verdict is missing (one line per shortfall, from `checklistShortfalls`) and while a photo is still uploading ("Photos are still uploading"). A failed upload offers retry. A photo picked on the device survives a reload until the step commits; the device scope is `form:<record scope>:<field path>`, which needs the host to supply `files.userId`.
- Photos upload through the form's file target (the signed-upload path file fields use), issued for the column and the row. They are attached only when the step commits: cancelling leaves nothing on the row.
- The server runs `validatePhotoChecklist` and checks every photo ref against the file store (an upload issued for that column and row, a photo type). A made-up path is refused with "Photo not found".
- With `rules.compare` the earlier checklist shows read-only next to each group (thumbnails per shot and the earlier verdict). Nothing shows when there is no earlier value or the reader cannot see it; it is never an error.
- The designer offers the field only through the Columns list, and only when the table has a `photo_checklist` column, so the added field is always bound. The compare picker lists the table's status columns.

### The `panel` field

```yaml
- key: asset_panel
  type: panel
  label: Asset
  rules:
    source: { kind: link, column: asset }   # or { kind: view, view: journey } or { kind: action, action: part_lookup, show: { Part: name } }
    columns: [serial, kind, site]            # link sources only; omitted shows the default columns
    refresh: true                            # adds a Refresh button and "Last updated <time>"
```

| Source | Shows | Read |
|---|---|---|
| `link` | The chosen `columns` of the record a link column of the form's table points at (one hop). Link cells show their titles. | `GET /v1/tables/:id/rows/:rowId`, then the linked row |
| `view` | The rows of a related view of the table. The view must list `step_form` in its placements. A step view shows the state path (State, When). | `GET /v1/tables/:id/rows/:rowId/related-views/:key` |
| `action` | The result of one of the form's actions, `show` mapping a label to a result path. Refresh runs the action again. | the form actions runner |

- A panel has no value, like `display`: it never appears in the submitted values, the step input schema or the stored input. An action result with the same key as a field does not overwrite that field.
- A panel cannot sit inside a group. When `actionsEnabled` is false the action panel still appears, but its action does not run on load or on change, so it shows "Not loaded yet" until someone presses Refresh, which still runs it.
- A source that fails shows one line and the form still submits; a panel never blocks Submit.
- The host builds `panelData` once per row and keeps its identity stable across renders, because panels reload when it changes. The step dialog of the table grid supplies it.

### Access

Every panel read runs as the person filling the form, through the existing reads, so hidden and masked columns stay hidden and masked and a panel shows only what the reader may see (an empty one says "Nothing to show"). A `photo_checklist` field on a column the submitter cannot edit (`hidden`, or `read` by a column level or a state lock) refuses a changed value with "You can't change this"; the step is not saved with the photos dropped. Sending the stored value back unchanged is accepted. Compare shows nothing when the earlier row, status column or checklist column is hidden from the reader.

## Data model

Both types are `FieldType` values in `packages/types/src/forms.ts`. The rule shapes are `PanelRulesSchema`, `PanelSourceSchema` and `PhotoCompareSchema` in `packages/types/src/form-panel.ts`. A panel may be listed in a related view's `step_form` placement through the table's `settings.relatedViews`.

## API

No new endpoint. Panels use the row read and the related-view read; photos use `POST /v1/tables/:id/files/upload-url` for the checklist column; the form check (`POST /v1/form-versions/:id/check`) and publish report the problems below.

## Modules and components

| Path | Role |
|---|---|
| `packages/forms/src/components/fields/panel-field.tsx`, `packages/forms/src/components/panel-view.ts` | the panel and its state |
| `packages/forms/src/components/fields/photo-checklist-field.tsx`, `packages/forms/src/components/photo-checklist/` | the form field and the shared checklist input |
| `packages/core/src/table-grid/panel-data.ts`, `take-action-dialog.tsx` | the host: `readLinked`, `readView`, `readCompare` |
| `apps/server/src/modules/forms/form-server-checks.ts`, `photo-checklist-access.ts` | panel source checks and the write refusal |
| `apps/builder/src/components/formbuilder/` | palette, inspector pickers and local problems |
| `examples/sample-ops` | the inspection form using both fields, with an end-to-end journey |

## Limits

- The ops hosts `apps/ops/src/components/table/chosen-form.tsx` and `apps/ops/src/components/record/edit-form.tsx` pass no `panelData`, so there a link or view panel shows the error line "This panel can't load here", an action panel still works, and a checklist shows no comparison. The step dialog of the table grid supplies it.
- `readCompare` returns the row's current checklist value once one of the listed steps has been entered; it is not strictly the value that step wrote, because field history does not keep `photo_checklist` values.
- A step commit writes to the column named by the field key, but the access check uses `field.column`, so the key must equal the column key (an engine follow-up).
- A link panel reads one hop. Panels inside groups are not allowed, and the designer's local check does not look inside groups.

## Errors

| Situation | What happens |
|---|---|
| A `photo_checklist` field with no column, in a group, or bound to a column of another type | The form check fails with a field-level message; the form cannot be published |
| A panel source that does not exist (column not a link column, view missing, view not on `step_form`, action missing) | Publish answers 422 `invalid_definition`; the check endpoint (`POST /v1/form-versions/:id/check`) lists it as a problem in its report and does not answer 422. The problem is at `sections.<i>.fields.<j>.rules.source`, for example `Panel source: related view "journey" is not placed on step_form` |
| A panel with no source | The definition schema reports `panel requires rules.source` |
| The reader cannot see the linked record, view or column | The panel shows only what the reader may see |
| The action fails or times out | The panel shows the error line; Refresh retries; Submit is not blocked |
| Photos still uploading at submit | Submit is disabled with "Photos are still uploading" |
| An incomplete checklist reaches the server | 422 `invalid_form` with a field-level error naming the short shots |
| A photo that was not uploaded for that column and row | `invalid_values` (`Photo not found`) on a step commit; the rows form path reports it as `invalid_form` |
| A changed checklist for a column the submitter cannot edit | 422 `invalid_form`, `You can't change this` |

## Extension points

A new panel source is a new variant of `PanelSourceSchema`, a branch in `loadPanelSource` and `checkPanelSource`, and a picker in the designer. Hosts supply `panelData` (`readLinked`, `readView`, optional `readCompare`) as one `PanelData` object.
