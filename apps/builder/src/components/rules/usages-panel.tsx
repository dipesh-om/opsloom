"use client";

// Where used: every caller of the rule, following or pinned, each with a link where one exists.
import Link from "next/link";
import { describeError } from "@/lib/errors";
import { useUsages } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { usageHref } from "./rule-text.ts";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const KIND_LABEL: Record<string, string> = { column: "Column", row_check: "Row check", sync: "Inflow sync", workflow_version: "Workflow", form_version: "Form", rule: "Rule" };

export function UsagesPanel({ ruleId }: { ruleId: string }) {
  const { base } = useWorkspace();
  const usages = useUsages(ruleId);
  const list = Array.isArray(usages.data) ? usages.data.filter((u) => u && typeof u === "object") : [];
  return (
    <section data-testid="rule-usages" aria-label="Where used" className="space-y-2 rounded-md border p-3">
      <h3 className={sectionTitleClass}>Where used</h3>
      {usages.isError ? <p className="text-xs text-destructive">{describeError(usages.error).title}</p> : null}
      {usages.isLoading ? <p className="text-xs text-muted-foreground">Loading...</p> : null}
      {usages.data && list.length === 0 ? <p className="text-xs text-muted-foreground">Nothing uses this rule yet.</p> : null}
      <ul className="space-y-1 text-xs">
        {list.map((u, i) => (
          <li key={`${u.consumerKind}:${u.consumerId}:${u.consumerPath}:${i}`} data-testid="rule-usage" className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-muted-foreground">{KIND_LABEL[u.consumerKind] ?? String(u.consumerKind)}</span>
            <Link href={usageHref(base, u)} className="min-w-0 truncate underline">{String(u.label ?? u.consumerId)}</Link>
            <span className="ml-auto text-muted-foreground">{u.follows ? "follows" : u.pinnedVersionNo !== null && u.pinnedVersionNo !== undefined ? `pinned v${u.pinnedVersionNo}` : "pinned"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
