// Paths in the ops app, relative to OPS_URL; `ws` = workspace id or slug (stored links use the id). Decision C4.

export function opsRowLink(ws: string, tableId: string, rowId: string, tab?: 'comments' | 'notes' | 'activity' | 'attachments'): string {
  return `/${ws}/t/${tableId}/r/${rowId}` + (tab ? `#${tab}` : '');
}

export function opsRunLink(ws: string, runId: string): string {
  return `/${ws}/runs/${runId}`;
}
