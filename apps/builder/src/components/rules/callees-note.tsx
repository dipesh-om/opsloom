"use client";

// The rules this rule calls (from `RuleDetailDTO.callees`), each linked; an archived one is flagged.
import Link from "next/link";
import { TriangleAlertIcon } from "lucide-react";
import type { RuleCalleeDTO } from "@wb/types";
import { archivedCallees } from "./rule-text.ts";

export function CalleesNote({ base, callees }: { base: string; callees: RuleCalleeDTO[] | undefined }) {
  const list = Array.isArray(callees) ? callees : [];
  if (list.length === 0) return null;
  const archived = archivedCallees(list);
  return (
    <section data-testid="rule-callees" aria-label="Calls" className="space-y-1 rounded-md border p-3 text-xs">
      <h3 className="font-medium">Calls</h3>
      <ul className="flex flex-wrap gap-x-3 gap-y-1">
        {list.map((c) => (
          <li key={c.ruleId} data-testid="rule-callee" data-archived={c.archived ? "true" : "false"}>
            <Link href={`${base}/rules/${encodeURIComponent(c.ruleId)}`} className="underline" title={c.name}>{c.key}</Link>
            {c.archived ? <span className="ml-1 text-warning-foreground">(archived)</span> : null}
          </li>
        ))}
      </ul>
      {archived.length > 0 ? (
        <p data-testid="rule-callees-archived" className="flex items-center gap-1.5 text-warning-foreground">
          <TriangleAlertIcon className="size-3.5" />
          Calls archived {archived.length === 1 ? "rule" : "rules"}: {archived.join(", ")}. A new call to an archived rule cannot be published.
        </p>
      ) : null}
    </section>
  );
}
