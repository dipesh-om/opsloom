// What a `panel` field shows (PFP-T2): the pure half of the widget, so it runs under node --test. A panel reads
// through the host's `panelData` (link, view) or the form actions runner's results (action); it never writes a form value.
import type { PanelSource } from "@wb/types";
import { getJsonPath } from "../logic/templates.ts";
import type { ReadCompare } from "./photo-checklist/checklist-model.ts";
import type { ActionStatus } from "./use-form-actions.ts";

/** One column of a related view, as the host returns it (only the columns the reader may see). */
export type PanelViewColumn = { key: string; label?: string };

/** The host's reads for panels (PFP-T5): the existing row and related-view reads, run as the person filling the form. */
export type PanelData = {
  /** The linked record behind link column `column`, restricted to `columns` when given; null when nothing is linked. */
  readLinked(column: string, columns?: string[]): Promise<Record<string, unknown> | null>;
  /** The rows of related view `view` for this form's row. */
  readView(view: string): Promise<{ columns: PanelViewColumn[]; rows: Record<string, unknown>[] }>;
  /**
   * A photo checklist's earlier value (PFP-T4): the latest value of `column` written by one of `steps` (a step of the workflow
   * whose status column is `statusColumn`), through the step-history related read. null = none, or not visible to the reader.
   * Absent = checklist fields show no comparison.
   */
  readCompare?: ReadCompare;
};

export type PanelState =
  | { kind: "loading" }
  | { kind: "empty"; message: string }
  | { kind: "error"; message: string }
  | { kind: "pairs"; pairs: { label: string; value: string }[]; at?: number }
  | { kind: "table"; columns: { key: string; label: string }[]; rows: string[][]; at?: number };

/** The panel's "Last updated" line. Seconds are shown: a refresh within the same minute must visibly change it. */
export function updatedText(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `Last updated ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
}

export const NO_PANEL_DATA = "This panel can't load here";

export function humanize(key: string): string {
  const s = key.replace(/[_-]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : key;
}

export function formatPanelValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) return v.length ? v.map(formatPanelValue).join(", ") : "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function messageOf(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return (m.split("\n")[0] || "Couldn't load this").slice(0, 160);
}

/** Loads a link or view panel. Never throws: a failing source is one line of text and the form still submits. */
export async function loadPanelSource(source: PanelSource, columns: string[] | undefined, data: PanelData | undefined): Promise<PanelState> {
  if (source.kind === "action") return { kind: "empty", message: "Not loaded yet" };
  if (!data) return { kind: "error", message: NO_PANEL_DATA };
  try {
    if (source.kind === "link") {
      const record = await data.readLinked(source.column, columns);
      if (!record) return { kind: "empty", message: "Nothing linked yet" };
      // The host returns only the columns the reader may see; a requested column that isn't returned is not shown.
      const keys = columns?.length ? columns.filter((k) => Object.prototype.hasOwnProperty.call(record, k)) : Object.keys(record);
      if (!keys.length) return { kind: "empty", message: "Nothing to show" };
      return { kind: "pairs", pairs: keys.map((k) => ({ label: humanize(k), value: formatPanelValue(record[k]) })), at: Date.now() };
    }
    const view = await data.readView(source.view);
    const shown = columns?.length
      ? columns.flatMap((k) => view.columns.filter((c) => c.key === k))
      : view.columns;
    if (!shown.length) return { kind: "empty", message: "Nothing to show" };
    if (!view.rows.length) return { kind: "empty", message: "No rows yet" };
    return {
      kind: "table",
      columns: shown.map((c) => ({ key: c.key, label: c.label ?? humanize(c.key) })),
      rows: view.rows.map((r) => shown.map((c) => formatPanelValue(r[c.key]))),
      at: Date.now(),
    };
  } catch (e) {
    return { kind: "error", message: messageOf(e) };
  }
}

/** The state of an action panel from the runner's results and status (nothing here touches form values). */
export function actionPanelState(
  source: Extract<PanelSource, { kind: "action" }>,
  results: Record<string, unknown>,
  status: Record<string, ActionStatus>,
): PanelState {
  const st = status[source.action];
  if (st?.state === "running" && !(source.action in results)) return { kind: "loading" };
  if (st?.state === "error") return { kind: "error", message: messageOf(st.message ?? "The lookup failed") };
  if (!(source.action in results)) return { kind: "empty", message: "Not loaded yet" };
  const result = results[source.action];
  const pairs = Object.entries(source.show).map(([label, path]) => ({ label, value: formatPanelValue(getJsonPath(result, path)) }));
  if (!pairs.length) return { kind: "empty", message: "Nothing to show" };
  return { kind: "pairs", pairs, at: st?.at };
}
