// The SLA panel's pure parts (SP3-00 R9-4): filters and their round trip through the URL, the query, the chip and the
// due text. `status` comes from the server (`ok` / `at_risk` / `breached`, at risk = 20% or less of the wait left); the
// panel never classifies a run itself.
import type { SlaQuery, SlaRunDTO } from "@wb/types";

export type SlaStatus = SlaRunDTO["status"];
export type SlaFilters = Pick<SlaQuery, "state" | "status">;
type RawParams = Record<string, string | string[] | undefined>;

export const SLA_STATUSES = ["breached", "at_risk", "ok"] as const satisfies readonly SlaStatus[];
const PAGE_SIZE = 50;

const first = (v: string | string[] | undefined): string | undefined => {
  const list = Array.isArray(v) ? v : [v];
  return list.find((x): x is string => typeof x === "string" && x.trim() !== "")?.trim();
};

/** Filters from the URL; a status the server does not have is dropped. */
export function slaFiltersFromParams(p: RawParams): SlaFilters {
  const state = first(p.state);
  const status = first(p.status);
  return {
    ...(state ? { state } : {}),
    ...(status && (SLA_STATUSES as readonly string[]).includes(status) ? { status: status as SlaStatus } : {}),
  };
}

/** The canonical query string (`?state=…&status=…`, empty without filters). */
export function slaFiltersToSearch(f: SlaFilters): string {
  const q = new URLSearchParams();
  if (f.state) q.set("state", f.state);
  if (f.status) q.set("status", f.status);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** The list query for one workflow: filters plus a page size, never a cursor (that is the page parameter). */
export function slaQuery(workflowId: string, f: SlaFilters, limit = PAGE_SIZE): SlaQuery {
  return { workflow: workflowId, ...(f.state ? { state: f.state } : {}), ...(f.status ? { status: f.status } : {}), limit };
}

export type SlaTone = "danger" | "warning" | "success";

export function slaChip(status: SlaStatus): { label: string; tone: SlaTone } {
  if (status === "breached") return { label: "Late", tone: "danger" };
  if (status === "at_risk") return { label: "At risk", tone: "warning" };
  return { label: "On track", tone: "success" };
}

function span(total: number): string {
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  // the two largest non-zero units: "1 d 2 h", "2 h 5 min"
  const parts = [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean) as string[];
  return parts.slice(0, 2).join(" ") || "0 min";
}

/** "due in 2 h 5 min" / "late by 5 min" from the server's whole minutes (negative once late). */
export function dueText(remainingMinutes: number): string {
  if (remainingMinutes === 0) return "due now";
  return remainingMinutes > 0 ? `due in ${span(remainingMinutes)}` : `late by ${span(-remainingMinutes)}`;
}

/** The runs grouped by state in the order a state first appears (the list is soonest-due first). */
export function groupByState(items: SlaRunDTO[]): { key: string; name: string; items: SlaRunDTO[] }[] {
  const groups = new Map<string, { key: string; name: string; items: SlaRunDTO[] }>();
  for (const i of items) {
    const g = groups.get(i.state.key) ?? { key: i.state.key, name: i.state.name, items: [] };
    g.items.push(i);
    groups.set(i.state.key, g);
  }
  return [...groups.values()];
}
