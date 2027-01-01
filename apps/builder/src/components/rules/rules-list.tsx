"use client";

import * as React from "react";
import Link from "next/link";
import { GitCompareIcon, PlusIcon, ScaleIcon } from "lucide-react";
import type { RuleKind } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { describeError } from "@/lib/errors";
import { useRules } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { BuilderList } from "../shell/builder-list";
import { countLabel, STATUS_LABEL, STATUS_TONE } from "../shell/list-model";
import { useListPaging } from "../shell/list-pager";
import { CompareStartDialog } from "./compare-start-dialog";
import { CreateRuleDialog } from "./create-rule-dialog";
import { filterRules, kindLabel, RULE_KINDS, ruleRow } from "./rules-list-model";
import { ErrorState } from "@wb/ui/blocks/error-state";

/** Every rule of the workspace: search, filter by kind and create. Needs `manage_rules` or `publish_rules` (nav gate). */
export function RulesList() {
  const { base, can } = useWorkspace();
  const canManage = can("manage_rules");
  const canPublish = can("publish_rules");
  const [creating, setCreating] = React.useState(false);
  const [comparing, setComparing] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [kind, setKind] = React.useState<RuleKind | "">("");
  const [showArchived, setShowArchived] = React.useState(false);
  const rules = useRules(); // every kind: the Kind filter narrows it here, so the count can say "1 of 2 rules"

  const list = filterRules(rules.data ?? [], q, showArchived, kind);
  const inScope = filterRules(rules.data ?? [], "", showArchived);
  const { visible, pager } = useListPaging(list, "rules");

  const newButton = (testId: string) => canManage && (
    <Button size="sm" onClick={() => setCreating(true)} data-testid={testId}>
      <PlusIcon />
      New rule
    </Button>
  );

  return (
    <>
      <BuilderList
        crumbs={[{ label: "Rules" }]}
        search={{ value: q, onChange: setQ, label: "Search rules" }}
        filters={[
          {
            id: "kind",
            priority: 1,
            label: "Kind",
            content: (
              <Select value={kind || "all"} onValueChange={(v) => setKind(v === "all" ? "" : (v as RuleKind))}>
                <SelectTrigger aria-label="Kind" size="sm" className="w-44 max-[480px]:w-36 pointer-coarse:min-h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All kinds</SelectItem>
                  {RULE_KINDS.map((k) => (
                    <SelectItem key={k} value={k}>{kindLabel(k)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ),
          },
          { id: "archived", priority: 1, label: "Show archived", content: (
              <label title="Show archived" className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Checkbox aria-label="Show archived" checked={showArchived} onCheckedChange={(c) => setShowArchived(c === true)} />
                <span aria-hidden="true"><span className="max-[400px]:hidden">Show </span>archived</span>
              </label>
            ) },
        ]}
        count={rules.data ? countLabel(list.length, inScope.length, "rule", "rules") : ""}
        actionItems={[
          ...(canPublish
            ? [{
                id: "compare",
                priority: 2 as const,
                label: "Compare column",
                icon: <GitCompareIcon />,
                onSelect: () => setComparing(true),
                content: (
                  <Button size="sm" variant="outline" onClick={() => setComparing(true)} data-testid="rule-compare">
                    <GitCompareIcon />
                    Compare column
                  </Button>
                ),
              }]
            : []),
          ...(canManage ? [{ id: "new", priority: 1 as const, label: "New rule", content: newButton("rule-create") }] : []),
        ]}
      >
      <div className="space-y-3 p-4" data-testid="rules-list">
        {rules.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : rules.isError ? (
          <ErrorState title="Couldn&apos;t load rules" description={describeError(rules.error).title} onRetry={() => void rules.refetch()} retrying={rules.isRefetching} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<ScaleIcon />}
            title={rules.data.length === 0 ? "No rules yet" : "No rules match"}
            description={canManage ? "Write a calculation or decision once and use it in columns, checks, syncs and workflows." : "Ask an admin to create one."}
            action={rules.data.length === 0 ? newButton("rule-create-empty") : undefined}
          />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Rule</TableHead>
                  <TableHead className="px-3">Kind</TableHead>
                  <TableHead className="px-3">In force</TableHead>
                  <TableHead className="px-3">Draft</TableHead>
                  <TableHead className="px-3">Tests</TableHead>
                  <TableHead className="px-3">Usage</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((r) => {
                  const row = ruleRow(r);
                  return (
                    <TableRow key={r.id} data-testid="rule-row" className="h-9">
                      <TableCell className="max-w-[24rem] px-3 py-1.5">
                        <Link href={`${base}/rules/${r.id}`} className="group flex min-w-0 items-center gap-2">
                          <span className="max-w-[16rem] shrink-0 truncate font-medium group-hover:text-primary">{r.name}</span>
                          <code className="truncate font-mono text-xs text-muted-foreground">{r.key}</code>
                          {r.archivedAt && <StatusBadge tone={STATUS_TONE.archived}>{STATUS_LABEL.archived}</StatusBadge>}
                        </Link>
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.kind}</TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">
                        {row.inForce}
                        {row.next && <span className="ml-2 text-muted-foreground">then {row.next}</span>}
                      </TableCell>
                      <TableCell className="px-3 py-1.5">
                        {r.draft ? (
                          <StatusBadge tone={r.draft.problems > 0 ? "danger" : STATUS_TONE.draft}>{row.draft}</StatusBadge>
                        ) : (
                          <span className="text-xs text-muted-foreground">{row.draft}</span>
                        )}
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.tests}</TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.usage}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {pager}
          </div>
        )}
      </div>
      </BuilderList>
      {canManage && <CreateRuleDialog open={creating} onOpenChange={setCreating} />}
      {canPublish && <CompareStartDialog open={comparing} onOpenChange={setComparing} />}
    </>
  );
}
