// Whether a table shows the Import button. The server decides every import (`run_inflow_import` is checked against the caller's own
// table rights when the file is uploaded); this keeps the button away from people it could never work for: no right, or an import-only
// holder whose own table rights fall short (create and edit, each over every row, as the server checks).
import { can } from "@wb/core/permissions";
import type { MyAccessDTO, PermissionKey } from "@wb/types";

export function showImport(o: { permissions: string[]; role: string; csvSyncs: number; viewAs: boolean; archived: boolean; listFailed: boolean; access: Pick<MyAccessDTO, "actions" | "scoped"> | null }): boolean {
  if (o.csvSyncs === 0 || o.viewAs || o.archived || o.listFailed) return false;
  const me = { role: o.role as never, permissions: o.permissions as PermissionKey[] };
  if (can(me, "manage_inflow")) return true;
  if (!can(me, "run_inflow_import")) return false;
  const a = o.access;
  if (!a) return false;
  return (["view", "create", "edit"] as const).every((x) => a.actions.includes(x)) && !a.scoped.create && !a.scoped.edit;
}
