"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, WorkflowIcon } from "lucide-react";
import type { NamedCheck, RestartPolicy, StartPolicy, TableDTO, TableWorkflowDTO, UpdateBindingRequest } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Field } from "@wb/ui/blocks/field";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { BindingDialog } from "./binding-dialog";
import { bindingUpdateFrom, canonical, rowConditionPaths, stateCountLabel } from "./binding-form";
import { PolicySelects } from "./policy-selects";
import { StartChecksPanel } from "./start-checks-panel";
import { useWorkflowNames } from "./use-workflow-names";

/** The table's workflows: one status column each, with start and restart policy editable in place. */
/** `canAdd` (manage_tables and design_workflows) gates adding; `canEdit` (manage_tables) gates the policy edits. */
export function WorkflowsTab({ table, canAdd, canEdit }: { table: TableDTO; canAdd: boolean; canEdit: boolean }) {
  const [adding, setAdding] = React.useState(false);
  const names = useWorkflowNames(table.workflows.length > 0);
  const editable = canEdit && !table.archivedAt;
  const addable = canAdd && !table.archivedAt;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{table.workflows.length === 1 ? "1 workflow" : `${table.workflows.length} workflows`}</p>
        {addable && (
          <Button size="sm" onClick={() => setAdding(true)}>
            <PlusIcon /> Add workflow
          </Button>
        )}
      </div>
      {table.workflows.length === 0 ? (
        <div className="rounded-lg border bg-background">
          <EmptyState
            icon={<WorkflowIcon />}
            title="No workflows yet"
            description="A workflow moves each record through states, tracked in its own status column."
          />
        </div>
      ) : (
        <ul className="space-y-3">
          {table.workflows.map((b) => {
            const status = table.columns.find((c) => c.id === b.statusColumnId);
            return (
              <BindingRow
                key={b.id}
                table={table}
                binding={b}
                title={names.byId.get(b.workflowId)?.name ?? status?.label ?? "Workflow"}
                statusLabel={status?.label ?? ""}
                states={stateCountLabel(status?.options)}
                editable={editable}
              />
            );
          })}
        </ul>
      )}
      {adding && <BindingDialog table={table} open onOpenChange={(o) => !o && setAdding(false)} />}
    </div>
  );
}

function BindingRow({ table, binding, title, statusLabel, states, editable }: { table: TableDTO; binding: TableWorkflowDTO; title: string; statusLabel: string; states: string; editable: boolean }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { base } = useWorkspace();
  const [startPolicy, setStartPolicy] = React.useState<StartPolicy>(binding.startPolicy);
  const [restartPolicy, setRestartPolicy] = React.useState<RestartPolicy>(binding.restartPolicy);
  const [condition, setCondition] = React.useState(binding.startCondition);
  const [startChecks, setStartChecks] = React.useState<NamedCheck[]>(binding.startChecks ?? []);
  const [checksValid, setChecksValid] = React.useState(true);
  // Bumped to reload the panel from the server's answer when it differs from what was sent (functions get pinned).
  const [seed, setSeed] = React.useState(0);
  const latest = React.useRef(startChecks);
  React.useEffect(() => {
    latest.current = startChecks;
  });
  const [problems, setProblems] = React.useState<{ path: string; message: string }[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  const update = bindingUpdateFrom(binding, { startPolicy, startCondition: condition, restartPolicy, startChecks });
  const dirty = update.ok && Object.keys(update.value).length > 0;
  const save = useMutation({
    mutationFn: (body: UpdateBindingRequest) => platform.patch<TableWorkflowDTO>(`/v1/table-workflows/${binding.id}`, body),
    onSuccess: (saved, body) => {
      setProblems([]);
      // Only when nothing was edited meanwhile: take the server's version of the checks.
      if (body.startChecks !== undefined && canonical(latest.current) === canonical(body.startChecks) && canonical(saved.startChecks ?? []) !== canonical(body.startChecks)) {
        setStartChecks(saved.startChecks ?? []);
        setSeed((n) => n + 1);
      }
      return queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
    },
    onError: (e) => {
      const d = describeError(e);
      setError(d.title);
      setProblems(d.problems ?? []);
    },
  });

  return (
    <li data-testid="binding-row" className="space-y-3 rounded-lg border bg-background p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{title}</p>
          <p className="text-xs text-muted-foreground">Status column: {statusLabel} · {states}</p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href={`${base}/workflows/${binding.workflowId}`}>Open canvas</Link>
        </Button>
      </div>
      <fieldset disabled={!editable} className="space-y-3">
        <PolicySelects idPrefix={`b-${binding.id}`} startPolicy={startPolicy} restartPolicy={restartPolicy} onStart={(p) => { setStartPolicy(p); setError(null); }} onRestart={(p) => { setRestartPolicy(p); setError(null); }} />
        {startPolicy === "on_condition" && (
          <Field label="Start when" error={!update.ok ? update.errors.startCondition : undefined}>
            <RuleConditionEditor emptyText="Add a condition to start runs automatically" value={condition} onChange={(v) => { setCondition((v ?? null) as typeof condition); setError(null); }} fields={rowConditionPaths(table)} disabled={!editable} />
          </Field>
        )}
      </fieldset>
      <StartChecksPanel key={seed} value={startChecks} onChange={(c) => { setStartChecks(c); setError(null); }} onValidity={setChecksValid} table={table} disabled={!editable} problems={problems} />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {editable && (
        <div className="flex justify-end">
          <Button
            size="sm"
            disabled={!dirty || !checksValid || save.isPending}
            onClick={() => {
              if (!update.ok) return;
              setError(null);
              save.mutate(update.value);
            }}
          >
            Save
          </Button>
        </div>
      )}
    </li>
  );
}
