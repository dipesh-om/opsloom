// Where a form field keeps its device copies of photos. The record page editor uses `pendingScope`; a form field gets a
// scope of its own so the two never see each other's photos (a cancelled form's photos must not come back on the record page).
import { pendingScope } from "./pending-store.ts";

/** `fieldPath` = the field's path in the form, which tells apart fields and steps of one form. */
export const formPendingScope = (userId: string, workspaceId: string, tableId: string, rowId: string, columnId: string, fieldPath: string): string =>
  `form:${pendingScope(userId, workspaceId, tableId, rowId, columnId)}:${fieldPath}`;

/** The Web Lock one tab holds while it restores a scope. */
export const pendingLockName = (scope: string): string => `wb-pending-photos:${scope}`;

/** A form's device copies are a safety net for a reload or crash: once the form is left or submitted they are dropped. */
export const shouldDropFormCopies = (s: { unmounted: boolean; submitted: boolean }): boolean => s.unmounted || s.submitted;
