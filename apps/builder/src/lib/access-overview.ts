// Settings > Access overview: pure helpers. A matrix cell summarises one role's grant on one object; links open the
// object's own access screen (the grants are edited there, never here).
import type { ModuleAccessGrant, TableAccessGrant, WorkflowAccess } from "@wb/types";

export type AccessCell = { text: string; scoped: boolean; inherited: boolean; overrides?: boolean };

const scoped = (scopes: TableAccessGrant["scopes"]): boolean => Object.values(scopes).some((s) => s !== null && s !== undefined);

/** One role on one table: its own grant, else the module default (marked inherited). No action = no cell. */
export function tableCell(own: TableAccessGrant | undefined, inherited: ModuleAccessGrant | undefined): AccessCell | null {
  const g = own && own.actions.length > 0 ? own : undefined;
  if (g) return { text: g.actions.join(", "), scoped: scoped(g.scopes), inherited: false };
  if (!own && inherited && inherited.actions.length > 0) return { text: inherited.actions.join(", "), scoped: scoped(inherited.scopes), inherited: true };
  // An explicit empty grant on the table turns the module default off for this role; say so rather than showing a bare "none".
  if (own && inherited && inherited.actions.length > 0) return { text: "none", scoped: false, inherited: false, overrides: true };
  return null;
}

/** A module default grant as a cell. */
export function moduleCell(g: ModuleAccessGrant | undefined): AccessCell | null {
  return g && g.actions.length > 0 ? { text: g.actions.join(", "), scoped: scoped(g.scopes), inherited: false } : null;
}

/** One role on one workflow; `scoped` = the start has a condition. */
export function workflowCell(a: WorkflowAccess | undefined): AccessCell | null {
  if (!a) return null;
  const parts = [a.canStart && "start", a.canViewRuns && "view runs", a.canDesign && "design", a.canPublish && "publish"].filter(Boolean) as string[];
  return parts.length === 0 ? null : { text: parts.join(", "), scoped: a.startCondition !== null, inherited: false };
}

/** The table's Access tab; with a role, the read-only "View as" preview of that role (`?as=role:<key>`). */
export function tableAccessHref(base: string, tableId: string, viewAsRole?: string): string {
  const href = `${base}/tables/${encodeURIComponent(tableId)}?tab=access`;
  return viewAsRole === undefined ? href : `${href}&as=${encodeURIComponent(`role:${viewAsRole}`)}`;
}

/** The modules page opens this module's access dialog. */
export const moduleAccessHref = (base: string, moduleId: string): string => `${base}/modules?access=${encodeURIComponent(moduleId)}`;

/** The workflow builder opens on its Access tab. */
export const workflowAccessHref = (base: string, workflowId: string): string => `${base}/workflows/${encodeURIComponent(workflowId)}?tab=access`;

/** `?tab=` of the workflow builder: Access and Initiators open that tab, anything else is the graph. */
export function workflowTabParam(v: string | null | undefined): "Workflow" | "Initiators" | "Access" {
  const s = v?.toLowerCase();
  return s === "access" ? "Access" : s === "initiators" ? "Initiators" : "Workflow";
}

/** Owner and admin hold everything on every object and cannot be given less (the access screens show them as "All"). */
export const isFullAccessRole = (roleKey: string): boolean => roleKey === "owner" || roleKey === "admin";

export const FULL_ACCESS_CELL: AccessCell = { text: "all", scoped: false, inherited: false };

/** Owner and admin on a workflow: a hub scope on a transition binds them as well, so the cell does not claim everything when the workflow has one. */
export const fullAccessCell = (hubScoped: boolean): AccessCell => (hubScoped ? { text: "all, except hub-scoped transitions", scoped: true, inherited: false } : FULL_ACCESS_CELL);
