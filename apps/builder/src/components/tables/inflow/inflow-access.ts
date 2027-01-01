// What the table's Inflow tab offers the caller, from their permissions alone (the server re-checks every call).
import { can, type MeDTO } from "@wb/core/permissions";

type Holder = Pick<MeDTO, "role" | "permissions">;

/**
 * `manage` (`manage_inflow`: everything), `view` (`view_inflow_runs`: every sync and its history, read-only), `import`
 * (`run_inflow_import` alone: the CSV syncs, their import panel and history, no editor), `view_import` (both: every sync
 * read-only, and the import panel on the CSV ones), or `null` (none of the three).
 */
export type InflowTabMode = "manage" | "view" | "import" | "view_import" | null;

export function inflowTabMode(me: Holder): InflowTabMode {
  if (can(me, "manage_inflow")) return "manage";
  const view = can(me, "view_inflow_runs");
  const run = can(me, "run_inflow_import");
  if (view && run) return "view_import";
  if (run) return "import";
  return view ? "view" : null;
}
