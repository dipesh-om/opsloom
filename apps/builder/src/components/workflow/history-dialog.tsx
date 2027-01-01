"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2Icon, Undo2Icon } from "lucide-react";
import type { WorkflowDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { diffSections, type DiffRow, type WorkflowDiffDTO } from "./diff-view";

const KIND_LABEL: Record<DiffRow["kind"], string> = { added: "Added", removed: "Removed", changed: "Changed" };

/** Compare two versions of a workflow and, from an older one, start a new draft ("roll back"). Designers only. */
export function HistoryDialog({
  workflow,
  currentId,
  open,
  onOpenChange,
  onRollback,
  rollingBack,
}: {
  workflow: WorkflowDTO;
  currentId: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onRollback: (versionId: string, version: number) => void;
  rollingBack: boolean;
}) {
  const platform = usePlatform();
  const versions = React.useMemo(() => [...workflow.versions].sort((a, b) => b.version - a.version), [workflow.versions]);
  const current = versions.find((v) => v.id === currentId) ?? versions[0]!;
  const [to, setTo] = React.useState(current.id);
  const [from, setFrom] = React.useState(() => versions.find((v) => v.version < current.version)?.id ?? versions.find((v) => v.id !== current.id)?.id ?? current.id);
  const fromV = versions.find((v) => v.id === from);
  const draft = versions.find((v) => v.status === "draft");
  const diffQuery = useQuery({
    queryKey: ["workflowDiff", to, from],
    queryFn: () => platform.get<WorkflowDiffDTO>(`/v1/workflow-versions/${to}/diff?against=${from}`),
    enabled: open && to !== from,
  });
  const sections = diffQuery.data ? diffSections(diffQuery.data.diff) : [];
  const label = (v: { version: number; status: string }) => `v${v.version} · ${v.status}`;
  const picker = (id: string, value: string, set: (v: string) => void, name: string) => (
    <Field label={name} htmlFor={id}>
      <Select value={value} onValueChange={set}>
        <SelectTrigger id={id} size="sm" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {versions.map((v) => (
            <SelectItem key={v.id} value={v.id}>
              {label(v)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );

  return (
    <Dialog open={open} onOpenChange={(o) => !(rollingBack && !o) && onOpenChange(o)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" data-testid="history-dialog">
        <DialogHeader>
          <DialogTitle>Version history</DialogTitle>
          <DialogDescription>What changed from one version to another. Secrets and tokens are not compared.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {picker("wf-hist-from", from, setFrom, "From")}
          {picker("wf-hist-to", to, setTo, "To")}
        </div>
        <div aria-live="polite" data-testid="history-result" className="space-y-3">
          {to === from ? (
            <p className="text-sm text-muted-foreground">Pick two different versions to compare.</p>
          ) : diffQuery.isPending ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" /> Comparing…
            </p>
          ) : diffQuery.isError ? (
            <ErrorState title="Couldn’t compare these versions" description={describeError(diffQuery.error).title} onRetry={() => void diffQuery.refetch()} retrying={diffQuery.isRefetching} />
          ) : sections.length === 0 ? (
            <p className="text-sm text-muted-foreground">No visible difference between these versions.</p>
          ) : (
            sections.map((s) => (
              <section key={s.title}>
                <h3 className={sectionTitleClass}>{s.title}</h3>
                <ul className="mt-1 space-y-1 text-sm">
                  {s.rows.map((r) => (
                    <li key={`${r.kind}:${r.label}`} className="rounded-md border bg-muted/30 p-2">
                      <span className="font-medium">{KIND_LABEL[r.kind]}</span> <span className="font-mono text-xs break-all">{r.label}</span>
                      {r.leaves.length > 0 && (
                        <ul className="mt-1 font-mono text-xs text-muted-foreground">
                          {r.leaves.map((l) => (
                            <li key={l} className="break-all">
                              {l}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
        <DialogFooter className="items-center">
          {fromV && fromV.status !== "draft" && (
            <p className="text-xs text-muted-foreground sm:mr-auto">{draft ? `Open or publish draft v${draft.version} first to roll back.` : `Starts a new draft with v${fromV.version}’s graph. Nothing goes live until you publish it.`}</p>
          )}
          <Button type="button" variant="outline" disabled={rollingBack} onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {fromV && fromV.status !== "draft" && (
            <Button type="button" disabled={!!draft || rollingBack} onClick={() => onRollback(fromV.id, fromV.version)} data-testid="history-rollback">
              {rollingBack ? <Loader2Icon className="animate-spin" /> : <Undo2Icon />}
              Roll back to v{fromV.version}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
