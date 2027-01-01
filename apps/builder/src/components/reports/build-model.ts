// The designer's Build and Access panels, as pure functions (spec §10.1 items 8-9). Strict by default: a role that
// fails the coverage check is refused; the hidden-measure override editor is in kmin-model.ts and access-panel.tsx.
import type { ReportAccessDTO, ReportDefinition, ReportRefreshDTO, ReportStatus } from "../../lib/reports-dto.ts";
import { addDimension, refOptions, setScope, type TableMeta } from "./definition-model.ts";
import { formatNumber } from "@wb/core/format";

export function formatEstimate(rows: number): string {
  if (rows >= 1_000_000) return `about ${(rows / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (rows >= 10_000) return `about ${Math.round(rows / 1000)}K`;
  return `about ${rows}`;
}

/** The refresh log is polled every 2 s while a build runs (`poll`) or the newest refresh is queued/running. The log is a bare array, newest first. */
export function refreshPollInterval(log: ReportRefreshDTO[] | undefined, poll: boolean): number | false {
  return poll || ["queued", "running"].includes(log?.[0]?.status ?? "") ? 2000 : false;
}

export type BuildView = { phase: "estimate" | "progress" | "ready" | "failed"; button: string; disabled: boolean; text: string };

/** Build shows the estimate, then progress, then Ready; a failure shows its error and Build again. */
export function buildView(status: ReportStatus, estimatedRows: number | null | undefined, latest: ReportRefreshDTO | null, lastGoodRows?: number | null): BuildView {
  if (status === "building" || latest?.status === "queued" || latest?.status === "running") return { phase: "progress", button: "Building…", disabled: true, text: "Building…" };
  if (status === "broken" || status === "failed" || (status !== "ready" && latest?.status === "failed")) return { phase: "failed", button: "Rebuild", disabled: false, text: `The last build failed: ${latest?.error?.message ?? "unknown error"}` };
  if (status === "ready") return { phase: "ready", button: "Rebuild", disabled: false, text: `Ready: ${formatNumber(lastGoodRows ?? latest?.rows ?? 0)} rows` };
  const text = estimatedRows ? `${formatEstimate(estimatedRows).replace(/^about/, "About")} rows. Build to read it fast.` : "Build to read this report fast.";
  return { phase: "estimate", button: "Build", disabled: false, text };
}

export type CoverageRow = { roleKey: string; ok: boolean; reasons: { message: string; fixColumn?: string }[] };

/** The column of a "scope variable has no scope dimension" reason: the first backticked or quoted name in it. */
function scopeColumn(reason: string): string | undefined {
  return /scope/i.test(reason) ? /[`"']([a-z][a-z0-9_.]*)[`"']/.exec(reason)?.[1] : undefined;
}

const tableWords = (key: string) => key.replace(/_/g, " ");

/**
 * A coverage reason as a sentence. The server sends `no_view:<table>`, `hidden_column:<table>.<column>` and
 * `scope_unsupported:<table>`; anything else (already a sentence) is shown as it came.
 */
export function describeCoverageReason(reason: string): string {
  const m = /^(no_view|hidden_column|scope_unsupported):(.+)$/.exec(reason);
  if (!m) return reason;
  const [, code, rest] = m;
  if (code === "no_view") return `This role cannot view ${tableWords(rest)}, which this report reads, so it would be refused.`;
  if (code === "hidden_column") {
    const dot = rest.indexOf(".");
    const table = tableWords(rest.slice(0, dot));
    const column = tableWords(rest.slice(dot + 1));
    return dot < 0 ? `This report reads a column hidden from this role, so it would be refused.` : `This report reads ${table} "${column}", which is hidden from this role, so it would be refused.`;
  }
  return `This role reads only its own ${tableWords(rest)}; reports cannot limit rows by scope yet, so it would be refused.`;
}

/** ✓ or ✗ per granted role; an uncovered scope variable offers "Add <column> as a scope dimension". */
export function coverageView(access: ReportAccessDTO): CoverageRow[] {
  return access.coverage.map((c) => ({
    roleKey: c.roleKey,
    ok: c.ok,
    reasons: c.reasons.map((r) => {
      const column = scopeColumn(r);
      return { message: describeCoverageReason(r), ...(column ? { fixColumn: column } : {}) };
    }),
  }));
}

/** Make `column` a scope dimension: add it (with the shield) or turn the shield on. */
export function addScopeDimension(def: ReportDefinition, metas: readonly TableMeta[], column: string): ReportDefinition {
  const existing = def.dimensions.findIndex((d) => d.ref === column && !d.bucket);
  if (existing >= 0) return { ...def, dimensions: def.dimensions.map((d, i) => (i === existing ? setScope(d, true) : d)) };
  const label = refOptions(def, metas).find((o) => o.ref === column)?.label ?? column;
  const added = addDimension(def, metas, column, label);
  return { ...added, dimensions: added.dimensions.map((d) => (d.ref === column ? setScope(d, true) : d)) };
}

export type GrantAction = "view" | "export";

/** Toggle one action of a role's grant; export needs view, so turning view off drops export and turning export on adds view. */
export function toggleGrant(cur: readonly GrantAction[], action: GrantAction): GrantAction[] {
  if (cur.includes(action)) return action === "view" ? [] : cur.filter((a) => a !== action);
  return action === "export" ? ["view", "export"] : [...cur, action];
}
