"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CreateBindingRequest, NamedCheck, RestartPolicy, StartPolicy, TableDTO, TableWorkflowDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Field } from "@wb/ui/blocks/field";
import { RuleConditionEditor } from "@/components/rules/rule-condition";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { bindingErrorField, bindingRequestFrom, rowConditionPaths } from "./binding-form";
import { PolicySelects } from "./policy-selects";
import { StartChecksPanel } from "./start-checks-panel";

/** Adds a workflow to `table`: its name, the status column it drives, and when runs start. */
export function BindingDialog({ table, open, onOpenChange }: { table: TableDTO; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <BindingForm table={table} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function BindingForm({ table, onDone }: { table: TableDTO; onDone: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState<string | undefined>();
  const [statusLabel, setStatusLabel] = React.useState("");
  const [statusKey, setStatusKey] = React.useState<string | undefined>();
  const [startPolicy, setStartPolicy] = React.useState<StartPolicy>("manual");
  const [startCondition, setStartCondition] = React.useState<CreateBindingRequest["startCondition"]>(null);
  const [restartPolicy, setRestartPolicy] = React.useState<RestartPolicy>("never");
  const [startChecks, setStartChecks] = React.useState<NamedCheck[]>([]);
  const [checksValid, setChecksValid] = React.useState(true);
  // `invalid_definition` problems of a refused create, shown under the start check they name.
  const [problems, setProblems] = React.useState<{ path: string; message: string }[]>([]);
  const [errors, setErrors] = React.useState<Record<string, string>>({});

  const add = useMutation({
    mutationFn: (body: CreateBindingRequest) => platform.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.table(table.id) });
      await queryClient.invalidateQueries({ queryKey: qk.workflows(wsId) });
      onDone();
    },
    onError: (e, body) => {
      const title = describeError(e).title;
      const err = asPlatformError(e);
      const field = bindingErrorField(err?.code, err?.details, { key: body.workflowKey, statusKey: body.statusColumn.key });
      setErrors({ [field ?? "form"]: title });
      setProblems(describeError(e).problems ?? []);
    },
  });

  const shownKey = key ?? (name.trim() ? suggestKey(name) : "");
  const shownStatusKey = statusKey ?? (statusLabel.trim() ? suggestKey(statusLabel) : "");

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const r = bindingRequestFrom({ name, key, statusLabel, statusKey, startPolicy, startCondition: startCondition ?? null, restartPolicy, startChecks });
        if (!r.ok) return setErrors(r.errors);
        if (!checksValid) return setErrors({ form: "Fix the highlighted start checks first" });
        setErrors({});
        setProblems([]);
        add.mutate(r.value);
      }}
    >
      <DialogHeader>
        <DialogTitle>Add workflow</DialogTitle>
        <DialogDescription>A workflow gets its own status column on {table.name}. Keys can&apos;t be changed later.</DialogDescription>
      </DialogHeader>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Workflow name" htmlFor="wf-name" error={errors.name}>
          <Input id="wf-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Workflow key" htmlFor="wf-key" error={errors.key}>
          <Input id="wf-key" className="font-mono" value={shownKey} onChange={(e) => setKey(e.target.value)} />
        </Field>
        <Field label="Status column label" htmlFor="wf-status-label" error={errors.statusLabel}>
          <Input id="wf-status-label" value={statusLabel} onChange={(e) => setStatusLabel(e.target.value)} />
        </Field>
        <Field label="Status column key" htmlFor="wf-status-key" error={errors.statusKey}>
          <Input id="wf-status-key" className="font-mono" value={shownStatusKey} onChange={(e) => setStatusKey(e.target.value)} />
        </Field>
      </div>
      <PolicySelects
        startPolicy={startPolicy}
        restartPolicy={restartPolicy}
        onStart={(p) => setStartPolicy(p)}
        onRestart={setRestartPolicy}
      />
      {startPolicy === "on_condition" && (
        <Field label="Start when" error={errors.startCondition}>
          <RuleConditionEditor emptyText="Add a condition to start runs automatically" value={startCondition} onChange={(v) => setStartCondition((v ?? null) as CreateBindingRequest["startCondition"])} fields={rowConditionPaths(table)} />
        </Field>
      )}
      <StartChecksPanel value={startChecks} onChange={setStartChecks} onValidity={setChecksValid} table={table} problems={problems} />
      {errors.form && <p className="text-sm text-destructive">{errors.form}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={add.isPending}>
          Add workflow
        </Button>
      </DialogFooter>
    </form>
  );
}
