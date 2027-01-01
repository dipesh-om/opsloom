// A rule trace as a tree: the result, each node (path, operator, text, value), the matched table row (or the default), the
// term lines (amount, skipped and why) and the traces of called rules. Every field is read defensively: a trace comes
// from the server or from a draft, and a bad one must show less, not crash the page.
import type * as React from "react";
import type { RuleTrace } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { showValue } from "./explain-model.ts";

const MAX_DEPTH = 12;
const MAX_NODES = 200;
const MAX_LINES = 200;
const MAX_CALLS = 200;

/** A value as display text: strings as they are, anything else as JSON (never an object child in JSX). */
const text = (v: unknown): string => (typeof v === "string" ? v : showValue(v));

const list = <T,>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : []);

/** Renders a trace's rule name; the builder passes a link to the rule's page, ops shows the plain label. */
export type RuleLinkSlot = (rule: NonNullable<RuleTrace["rule"]>, label: string) => React.ReactNode;

export function TraceView({ trace, depth = 0, ruleLink }: { trace: RuleTrace | null | undefined; depth?: number; ruleLink?: RuleLinkSlot }) {
  if (typeof trace !== "object" || trace === null) return null;
  const nodes = list(trace.nodes);
  const lines = list(trace.lines);
  const errors = list(trace.errors);
  const calls = list(trace.calls);
  const label = trace.rule?.key ? `${trace.rule.key}${trace.rule.versionNo != null ? ` v${trace.rule.versionNo}` : ""}` : "this rule";
  return (
    <div data-testid="rule-trace" data-depth={depth} className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{trace.rule?.key && ruleLink ? ruleLink(trace.rule, label) : label}</span>
        <code className="font-mono text-muted-foreground">= {showValue(trace.value)}</code>
        {trace.asOf ? <span className="text-muted-foreground">as of {text(trace.asOf)}</span> : null}
      </div>
      {errors.map((e, i) => (
        <p key={i} data-testid="rule-trace-error" className="text-destructive">
          <code className="font-mono">{String(e?.code)}</code> {String(e?.message ?? "")}
          {e?.path ? <code className="ml-1 font-mono">{text(e.path)}</code> : null}
        </p>
      ))}
      {trace.table ? (
        <p data-testid="rule-trace-table">
          {list(trace.table.matched).length > 0 ? `Matched row${trace.table.matched.length > 1 ? "s" : ""} ${trace.table.matched.map((i) => Number(i) + 1).join(", ")}` : trace.table.usedDefault ? "No row matched: default used" : "No row matched"}
        </p>
      ) : null}
      {lines.length > 0 ? (
        <ul data-testid="rule-trace-lines" className="space-y-0.5">
          {lines.slice(0, MAX_LINES).map((l, i) => (
            <li key={i} data-skipped={l?.skipped === true} className={l?.skipped ? "text-muted-foreground line-through" : ""}>
              <span className="font-mono">#{Number(l?.index) + 1}</span> {l?.amount === null || l?.amount === undefined ? "no amount" : String(l.amount)}
              {l?.skipped ? <Badge variant="secondary" className="ml-1.5 rounded-sm px-1 font-normal no-underline">skipped{l.reason ? `: ${l.reason}` : ""}</Badge> : null}
            </li>
          ))}
          {lines.length > MAX_LINES ? <li className="text-muted-foreground">... {lines.length - MAX_LINES} more</li> : null}
        </ul>
      ) : null}
      {nodes.length > 0 ? (
        <details data-testid="rule-trace-nodes">
          <summary className="cursor-pointer text-muted-foreground">{nodes.length} node{nodes.length === 1 ? "" : "s"}</summary>
          <ul className="mt-1 space-y-0.5 font-mono">
            {nodes.slice(0, MAX_NODES).map((n, i) => (
              <li key={i} className="flex gap-2">
                <span className="text-muted-foreground">{String(n?.path ?? "")}</span>
                <span className="min-w-0 flex-1 truncate" title={String(n?.text ?? "")}>{n?.op ? `${n.op} ` : ""}{String(n?.text ?? "")}</span>
                <span>{showValue(n?.value)}</span>
              </li>
            ))}
            {nodes.length > MAX_NODES ? <li className="text-muted-foreground">... {nodes.length - MAX_NODES} more</li> : null}
          </ul>
        </details>
      ) : null}
      {depth < MAX_DEPTH
        ? calls.slice(0, MAX_CALLS).map((c, i) => (
            <div key={i} className="ml-3 border-l pl-3">
              <TraceView trace={c} depth={depth + 1} ruleLink={ruleLink} />
            </div>
          ))
        : null}
    </div>
  );
}
