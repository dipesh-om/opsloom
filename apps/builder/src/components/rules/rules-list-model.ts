// Row formatting of the rules list. Pure: imported by the list component and `node --test`.
import type { RuleDTO, RuleKind } from "@wb/types";
import { suggestKey } from "../../lib/keys.ts";
import { formatDate } from "@wb/core/format";

type Stamp = NonNullable<RuleDTO["inForce"]>;
type Draft = NonNullable<RuleDTO["draft"]>;

const KIND_LABELS: Record<RuleKind, string> = {
  expression: "Formula",
  decision_table: "Decision table",
  term_list: "Term list",
  code: "Code",
};
export const RULE_KINDS: readonly RuleKind[] = ["expression", "decision_table", "term_list", "code"];

export const kindLabel = (kind: RuleKind): string => KIND_LABELS[kind];

/** `v2 from 2 Oct 2026`, or `Not published`. */
export function versionLabel(stamp: Stamp | null): string {
  return stamp ? `v${stamp.versionNo} from ${formatDate(stamp.effectiveFrom)}` : "Not published";
}

export function draftLabel(draft: Draft | null): string {
  if (!draft) return "No draft";
  if (draft.problems === 0) return "Draft";
  return `Draft, ${draft.problems} ${draft.problems === 1 ? "problem" : "problems"}`;
}

const count = (n: number, one: string, none: string) => (n === 0 ? none : `${n} ${one}${n === 1 ? "" : "s"}`);

export type RuleRowView = {
  kind: string;
  inForce: string;
  /** A later published version than the one in force, when there is one. */
  next: string | null;
  draft: string;
  tests: string;
  usage: string;
};

export function ruleRow(rule: RuleDTO): RuleRowView {
  const later = rule.latest && rule.latest.versionNo !== rule.inForce?.versionNo ? rule.latest : null;
  return {
    kind: kindLabel(rule.kind),
    inForce: versionLabel(rule.inForce),
    next: later ? versionLabel(later) : null,
    draft: draftLabel(rule.draft),
    tests: count(rule.testsCount, "test", "No tests"),
    usage: count(rule.usageCount, "usage", "Unused"),
  };
}

/** Search by key or name, narrowed to one kind ("" is every kind); archived rules only when asked for. */
export function filterRules(rules: readonly RuleDTO[], q: string, showArchived: boolean, kind: RuleDTO["kind"] | "" = ""): RuleDTO[] {
  const needle = q.trim().toLowerCase();
  return rules.filter((r) => (showArchived || !r.archivedAt) && (!kind || r.kind === kind) && (!needle || r.name.toLowerCase().includes(needle) || r.key.includes(needle)));
}

/** A rule key suggestion for a name: `RULE_KEY_RE` allows 2 to 41 characters, `suggestKey` allows up to 63 and may give 1. */
export function suggestRuleKey(name: string): string {
  let key = suggestKey(name).slice(0, 41).replace(/_+$/, "");
  if (key.length < 2) key = `${key || "k"}_1`;
  return key;
}
