// Pure text helpers of the Impact, Versions, Where used and Publish panels (kept out of the .tsx so `node --test` can import them).
import type { Problem, RuleDiffDTO, RuleUsageDTO, RuleVersionDTO } from "@wb/types";
import { showValue } from "@wb/core/rules/explain-model";
import { asPlatformError, describeError } from "../../lib/errors.ts";

/** The server's message for an error (e.g. the 429 and 422 texts), else the catalog title. */
export function errorMessage(e: unknown): string {
  const m = e instanceof Error && typeof e.message === "string" ? e.message.trim() : "";
  return m || describeError(e).title;
}

/** Parses pasted samples: a JSON array of objects, or one object per line. Returns the inputs or a message. */
export function parseSamples(text: string): { inputs: Record<string, unknown>[] } | { error: string } {
  const t = text.trim();
  if (!t) return { error: "Paste at least one sample." };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  try {
    const v: unknown = JSON.parse(t);
    const list = Array.isArray(v) ? v : [v];
    if (list.length > 0 && list.every(isObj)) return list.length > 1000 ? { error: "At most 1000 samples." } : { inputs: list };
    return { error: "Samples must be JSON objects." };
  } catch {
    const lines = t.split("\n").filter((l) => l.trim());
    try {
      const list = lines.map((l) => JSON.parse(l) as unknown);
      if (list.every(isObj)) return list.length > 1000 ? { error: "At most 1000 samples." } : { inputs: list as Record<string, unknown>[] };
    } catch {
      /* fall through */
    }
    return { error: "Samples are not valid JSON." };
  }
}

/** The columns an impact run can target: calculated by this rule (`calc.rule === ruleKey`). The client DTO does not type `calc`, so it is read defensively. */
export function calcColumnsOf<T extends { key: string }>(columns: readonly T[], ruleKey: string): T[] {
  return columns.filter((c) => {
    const calc = (c as { calc?: { rule?: unknown } | null }).calc;
    return !!calc && typeof calc === "object" && calc.rule === ruleKey;
  });
}

/** Whether a version can still be retired: published and not yet in force (the server refuses past or pinned ones with 409). */
export function canRetire(v: Pick<RuleVersionDTO, "status" | "effectiveFrom">, now: string): boolean {
  return v.status === "published" && typeof v.effectiveFrom === "string" && v.effectiveFrom > now;
}

/** The diff as plain text, one change per line. */
export function diffText(d: RuleDiffDTO | null | undefined): string {
  if (!d || typeof d !== "object") return "";
  const out: string[] = [];
  for (const c of Array.isArray(d.params) ? d.params : []) out.push(`param ${c.name}: ${showValue(c.before)} -> ${showValue(c.after)}`);
  for (const c of Array.isArray(d.inputs) ? d.inputs : []) out.push(`input ${c.name}: ${showValue(c.before)} -> ${showValue(c.after)}`);
  if (d.output) out.push(`output: ${showValue(d.output.before)} -> ${showValue(d.output.after)}`);
  const b = d.body;
  if (b && (b.kind === "text" || b.kind === "code")) {
    if (b.before !== b.after) {
      for (const l of String(b.before).split("\n")) out.push(`- ${l}`);
      for (const l of String(b.after).split("\n")) out.push(`+ ${l}`);
    }
  } else if (b && (b.kind === "rows" || b.kind === "lines")) {
    for (const c of Array.isArray(b.changes) ? b.changes : []) out.push(`${b.kind === "rows" ? "row" : "line"} ${c.index + 1}: ${showValue(c.before)} -> ${showValue(c.after)}`);
  }
  return out.join("\n");
}

/**
 * The page of a consumer. With `owner` (the ids the server resolves in this workspace) it deep-links to the real routes:
 * a rule, a table (`/tables/:id`, the Inflow tab for a sync), a workflow, a form. A consumer without those ids, or whose
 * kind has no page of its own, links to the section list; without `owner` a rule still links by its consumer id.
 */
export function usageHref(base: string, u: Pick<RuleUsageDTO, "consumerKind" | "consumerId"> & { owner?: RuleUsageDTO["owner"] | null }): string {
  const o = u.owner ?? undefined;
  const enc = encodeURIComponent;
  switch (u.consumerKind) {
    case "rule":
      return `${base}/rules/${enc(o?.ruleId ?? u.consumerId)}`;
    case "column":
    case "row_check":
      return o?.tableId ? `${base}/tables/${enc(o.tableId)}?tab=columns` : `${base}/modules`;
    case "sync":
      return o?.tableId ? `${base}/tables/${enc(o.tableId)}?tab=inflow` : `${base}/modules`;
    case "workflow_version":
      return o?.workflowId ? `${base}/workflows/${enc(o.workflowId)}` : `${base}/workflows`;
    case "form_version":
      return o?.formId ? `${base}/forms/${enc(o.formId)}` : `${base}/forms`;
    default:
      return base;
  }
}

/** The callees the rule's draft or latest published body calls that are archived (a call to one fails to publish). */
export function archivedCallees(callees: readonly { key: string; archived: boolean }[] | undefined): string[] {
  return (Array.isArray(callees) ? callees : []).filter((c) => c && c.archived).map((c) => c.key);
}

/** Copy for the codes `publish` can answer with; `four_eyes` is explained in full. */
export function publishErrorText(e: unknown): { code: string; title: string; detail: string | null; lines: string[] } {
  const err = asPlatformError(e);
  const code = err?.code ?? "unknown";
  const d = (err?.details && typeof err.details === "object" ? err.details : {}) as Record<string, unknown>;
  const title = describeError(e).title;
  switch (code) {
    case "four_eyes":
      return { code, title, detail: "This workspace requires the publisher to differ from the last editor of the draft. Another publisher must publish it.", lines: [] };
    case "invalid_effective_date":
      return { code, title, detail: typeof d.min === "string" ? `The earliest date is ${d.min}.` : null, lines: [] };
    case "tests_failed":
      return { code, title, detail: d.noTests === true ? "A rule needs at least one test to be published." : "Some tests fail on the server.", lines: [] };
    case "invalid_definition": {
      const problems = Array.isArray(d.problems) ? (d.problems as Problem[]) : [];
      return { code, title, detail: null, lines: problems.slice(0, 10).map((p) => String(p?.message ?? "")) };
    }
    case "rule_callers_break": {
      const callers = Array.isArray(d.callers) ? (d.callers as { kind?: unknown; path?: unknown }[]) : [];
      return { code, title, detail: "Callers that follow this rule would stop working.", lines: callers.slice(0, 10).map((c) => `${String(c?.kind ?? "caller")} ${String(c?.path ?? "")}`.trim()) };
    }
    case "conflict":
      return { code, title, detail: d.reason === "no_draft" ? "The rule has no draft." : d.reason === "archived" ? "The rule is archived." : null, lines: [] };
    default:
      return { code, title, detail: null, lines: [] };
  }
}
