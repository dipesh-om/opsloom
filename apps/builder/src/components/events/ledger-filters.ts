// Filters of the Events & jobs page and their round trip through the URL. Pure (see runs-filters.ts).
import { isUuid, type LedgerQuery } from "@wb/types";
import { firstParam, type RawParams } from "../runs/runs-filters.ts";

const TABS = ["events", "jobs", "types"] as const;
export type LedgerTab = (typeof TABS)[number];
export const JOB_STATUSES = ["pending", "done", "failed", "dead"] as const;
const LEDGER_PAGE_SIZE = 50;

export function parseTab(raw: string | string[] | undefined): LedgerTab {
  const v = firstParam(raw);
  return (TABS as readonly string[]).includes(v ?? "") ? (v as LedgerTab) : "events";
}

export type LedgerFilterResult = { query: LedgerQuery; /** A run filter was given and is not an id. */ invalidRun: boolean };

function build(p: RawParams, keys: { status: boolean }): LedgerFilterResult {
  const status = firstParam(p.status);
  const kind = firstParam(p.kind);
  const run = firstParam(p.run);
  const validRun = isUuid(run);
  return {
    query: {
      ...(keys.status && status && (JOB_STATUSES as readonly string[]).includes(status) ? { status } : {}),
      ...(kind ? { kind } : {}),
      ...(validRun ? { run } : {}),
      limit: LEDGER_PAGE_SIZE,
    },
    invalidRun: run !== undefined && !validRun,
  };
}

/** Jobs: status, kind and run. */
export const jobFilters = (p: RawParams): LedgerFilterResult => build(p, { status: true });

/** Events: `kind` is the event type; there is no status. */
export const eventFilters = (p: RawParams): LedgerFilterResult => build(p, { status: false });

const TAB_KEYS: Record<LedgerTab, readonly string[]> = { events: ["kind", "run"], jobs: ["status", "kind", "run"], types: [] };

/** A ledger link: the tab plus the filters that tab understands. */
export function ledgerSearch(tab: LedgerTab, filters: Partial<Record<"status" | "kind" | "run", string>>): string {
  const q = new URLSearchParams({ tab });
  for (const k of TAB_KEYS[tab]) {
    const v = filters[k as "status" | "kind" | "run"];
    if (v) q.set(k, v);
  }
  return `?${q}`;
}

export type LedgerFilters = Partial<Record<"status" | "kind" | "run", string>>;
export type LedgerState = { tab: LedgerTab; filters: LedgerFilters };

/** The page's state as the URL says it (filters as typed, before validation). */
export function ledgerStateFromParams(p: RawParams): LedgerState {
  const filters: LedgerFilters = {};
  for (const k of ["status", "kind", "run"] as const) {
    const v = firstParam(p[k]);
    if (v) filters[k] = v;
  }
  return { tab: parseTab(p.tab), filters };
}

/** A filter change on top of the latest state (not on the props, which lag the URL). */
export function applyLedgerChange(state: LedgerState, change: LedgerFilters): LedgerState {
  const filters = { ...state.filters, ...change };
  for (const k of Object.keys(filters) as (keyof LedgerFilters)[]) if (!filters[k]) delete filters[k];
  return { tab: state.tab, filters };
}
