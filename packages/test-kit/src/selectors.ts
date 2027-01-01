// Every selector the kit uses, each with the file that owns the hook. A UI change is one edit here.
export const sel = {
  // scripts/e2e/support/grid.ts, 02-interfaces.md §11.3: role=grid, rows carry data-row-id, cells data-column / data-value
  gridRow: '[role=row][data-row-id]',
  cell: (col: string): string => `[data-column="${col}"]`,
  // apps/ops/src/components/record/record-header.tsx
  recordHeader: '[data-testid="record-header"]',
  statusPills: '[data-testid="record-status-pills"]',
  recordActions: '[data-testid="record-actions"]',
  moreActions: 'More actions',
  // apps/ops/src/components/record/record-page.tsx: the details tabpanel
  details: '#record-panel-details',
  // apps/ops/src/components/record/details-panel.tsx: data-column, data-value, data-masked
  detailCell: (col: string): string => `#record-panel-details [data-column="${col}"]`,
  maskedCell: (col: string): string => `#record-panel-details [data-column="${col}"][data-masked="true"]`,
  // packages/forms/src/components/field-shell.tsx: data-field=fieldId(key) (fields/shared.ts)
  field: (key: string): string => `[data-field="field-${key.replace(/[^A-Za-z0-9_-]/g, '-')}"]`,
  // packages/core/src/table-grid/take-action-dialog.tsx
  actionContinue: 'Continue',
  actionConfirm: 'Confirm',
  reviewedWarnings: 'I have reviewed the warnings',
  // apps/ops/src/components/table/table-cards.tsx
  newRow: 'New row',
  // labels of controls the record may not have; absence is what expectDenied checks
  deleteControl: /^delete( record| row)?$/i,
  exportControl: /export/i,
  unmaskControl: /unmask|reveal/i,
  // an editor inside a details cell
  editor: 'input, textarea, select, [role=combobox], [contenteditable=true]',
} as const;
