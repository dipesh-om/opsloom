// @wb/core/table-grid: the shared table surface (02-interfaces.md §11.2). Sub-paths are exported too.
export { invalidateGroups } from "./group-cache.ts";
export { tk, type KeyParams, type TableKeyFactory } from "./keys.ts";
export { createSequenceGuard, type SequenceGuard } from "./sequence.ts";
export {
  parseTableSearchParams,
  toTableSearchParams,
  resolveInitialState,
  pruneForAccess,
  isDirty,
  type TableViewState,
  type UrlTableState,
  type TableUrlWarning,
  type ParsedTableSearchParams,
  type InitialStateSource,
} from "./state.ts";
export { toGridLayout, fromGridLayout } from "./layout.ts";
export {
  opLabel,
  clauseLabel,
  popoverKindFor,
  defaultClause,
  setColumnClause,
  replaceClauseAt,
  removeClause,
  filterOpsFor,
  normalizeClause,
  dayOfRange,
  type PopoverKind,
} from "./clauses.ts";
export { TableGrid, LAYOUT_SAVE_DELAY_MS, type TableGridProps, type StateChangeOptions } from "./table-grid.tsx";
export { cellRenderer, rawValue, CellEnvProvider, type CellEnv } from "./cells.tsx";
export {
  useRows,
  useFacets,
  useGroupCounts,
  useTableMeta,
  useMyAccess,
  useUserState,
  useViews,
  useMe,
  useMemberNames,
  rowsParams,
  PAGE_SIZE,
} from "./use-table-query.ts";
export { RowForm, formColumns, plainText, type RowFormProps, type FormColumn } from "./row-form.tsx";
export { useCreateRow } from "./use-create-row.ts";
export { draftRowOf, toCreateValues, hasAnyValue, DRAFT_ROW_LABEL } from "./draft.ts";
export { createErrorsFrom, isEmptyValue, type CreateErrors } from "./cell-save.ts";
export { FilterPopover, FACET_SEARCH_DELAY_MS, type FilterPopoverProps } from "./filter-popover.tsx";
export { FilterValueEditor, isCompleteValue, RELATIVE_PRESETS, type FacetsView, type FilterValueEditorProps } from "./filter-value-editor.tsx";
export { useFacetsView, type FacetsViewOptions } from "./use-facets-view.ts";
export { FilterChips, formatFilterValue, type FilterChipsProps } from "./filter-chips.tsx";
export { FilterBuilder, MAX_FILTERS, BUILDER_COMMIT_DELAY_MS, type FilterBuilderProps } from "./filter-builder.tsx";
export { useValueLabels } from "./use-facets-view.ts";
export { liveColumns, shownColumns, toolbarHidden } from "./list-chrome.ts";
export { effectiveState, removedNotice, sortableType, type EffectiveState } from "./effective.ts";
export { saveUserState, userStateSettled, withPendingSaves, bodyFor, type UserStatePatch } from "./user-state-saver.ts";
export { useTableState, STATE_SAVE_DELAY_MS, HISTORY_KEY, type UseTableState, type UseTableStateOptions } from "./use-table-state.ts";
export { ViewsMenu, stateOfView, type ViewsMenuProps } from "./views-menu.tsx";
export { defaultSections, detailFields, keepLocks, withSavedDetail, withSavedRowInPages, layoutSections, recordSections, type LayoutSection, conflictText, incomingLinkFilters, linkedRowLabel, initialFormValues, restrictDefinitionToAccess, commitAction, type CommitAction, type DetailField, type SectionedDefinition } from "./details.ts";
export { editorFor, isEditableType, type EditorEnv } from "./editors/index.tsx";
export { useCellSave } from "./use-cell-save.ts";
export { checklistFrom, isBlocked, warningsOf, type ChecklistItem } from "./checklist.ts";
export { buildTransitionBody } from "./transition-body.ts";
export { confirmReducer, initialConfirm, type ConfirmState, type ConfirmEvent } from "./confirm-guard.ts";
export { choiceTone, dotColor } from "./choice-tone.ts";
export { ChoicePill } from "./choice-pill.tsx";
export { WaitingProvider, useWaiting, type WaitingActions } from "./waiting-context.tsx";
export { waitingByRow, waitingRowIds, waitingKey, type WaitingTask } from "./waiting.ts";
export { StatusCell, StatusCellForTable, StatusPill, NOT_STARTED, type StatusCellProps } from "./status-cell.tsx";
export { canStart } from "./start-policy.ts";
export { TakeActionDialog, type TakeActionDialogProps } from "./take-action-dialog.tsx";
export { FormsKitProvider, useFormsKit, type FormsKit } from "./forms-kit.tsx";
export { bulkTransitionOptions, runBulkTransition } from "./bulk-transition.ts";
export { searchIntent, chunkIds, runBulk, mergeBulk, bulkSummary, failureLines, SEARCH_DELAY_MS, SEARCH_MIN_CHARS, SEARCH_HINT } from "./bulk.ts";
export { useDialogFocus } from "./dialog-focus.ts";
export { ViewAsControl, ViewAsBanner } from "./view-as-bar.tsx";
export { useViewAs, useRoles, type UseViewAs } from "./use-view-as.ts";
export { viewAsParam, viewAsSubject, previewAccess, hiddenColumnKeys, disabledActions, whyBecause, viewAsScreen, foldReasons, canSeeRecord, type ViewAsScreen, type ViewAsTarget } from "./view-as.ts";

export { FilePreview, ImageLightbox } from "./image-preview.tsx";
export { isPreviewableImage } from "../image-preview.ts";
