"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon } from "lucide-react";
import type { RunDTO, StartRunRequest, WorkflowDTO } from "@wb/types";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Textarea } from "@wb/ui/components/textarea";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useWorkspaceWorkflows } from "@/components/workflow/data";
import { buildInput, initialValues, inputFields, type InputField, type InputValues } from "./input-form";

/**
 * Starts a run of a standalone workflow (`POST /v1/workflows/:id/runs`). The input form comes from the published
 * version's `inputSchema`; the server validates it again and refuses with its reason (`cannot_start`, `type_mismatch`,
 * `invalid_form`, `checks_failed`), which is shown here. Bound workflows start from a row in the ops app.
 */
export function StartRunDialog({ open, onOpenChange, defaultWorkflowId }: { open: boolean; onOpenChange: (o: boolean) => void; defaultWorkflowId?: string }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">{open && <Body defaultWorkflowId={defaultWorkflowId} onClose={() => onOpenChange(false)} />}</DialogContent>
    </Dialog>
  );
}

// Gap (02): per-workflow `can_start` is not exposed to the caller, so every standalone published workflow is offered and the
// server's `cannot_start` refusal is shown.
function Body({ defaultWorkflowId, onClose }: { defaultWorkflowId?: string; onClose: () => void }) {
  const workflows = useWorkspaceWorkflows();
  const offered = (workflows.data ?? []).filter((w) => !w.archivedAt && !w.tableId && w.publishedVersionId);
  const [picked, setPicked] = React.useState<string>(defaultWorkflowId ?? "");
  const workflowId = offered.some((w) => w.id === picked) ? picked : (offered[0]?.id ?? "");

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>Start a run</DialogTitle>
        <DialogDescription>Starts the published version of a standalone workflow. Bound workflows start from a record.</DialogDescription>
      </DialogHeader>
      {workflows.isPending ? (
        <Skeleton className="h-9 w-full" />
      ) : offered.length === 0 ? (
        <p className="text-sm text-muted-foreground">No standalone workflow has a published version yet.</p>
      ) : (
        <>
          <Field label="Workflow" htmlFor="start-workflow">
            <Select value={workflowId} onValueChange={setPicked}>
              <SelectTrigger id="start-workflow" className="w-full" aria-label="Workflow">
                <SelectValue placeholder="Pick a workflow" />
              </SelectTrigger>
              <SelectContent>
                {offered.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {/* Keyed by workflow: another workflow starts from an empty form. */}
          <StartForm key={workflowId} workflowId={workflowId} onDone={onClose} onCancel={onClose} />
        </>
      )}
    </div>
  );
}

function StartForm({ workflowId, onDone, onCancel }: { workflowId: string; onDone: () => void; onCancel: () => void }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { wsId } = useWorkspace();
  const workflow = useQuery({ queryKey: qk.workflow(workflowId), queryFn: () => platform.get<WorkflowDTO>(`/v1/workflows/${workflowId}`) });
  const version = workflow.data?.versions.find((v) => v.status === "published");
  const fields = React.useMemo(() => inputFields(version?.inputSchema), [version]);
  const [values, setValues] = React.useState<InputValues>({});
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [problem, setProblem] = React.useState<{ title: string; lines: string[] } | null>(null);
  const shown: InputValues = { ...initialValues(fields), ...values };

  const start = useMutation({
    mutationFn: (body: StartRunRequest) => platform.post<RunDTO>(`/v1/workflows/${workflowId}/runs`, body),
    onSuccess: async () => {
      toast.success("Run started");
      await queryClient.invalidateQueries({ queryKey: qk.runsAll(wsId) });
      onDone();
    },
    onError: (e) => {
      const d = describeError(e);
      setFieldErrors(d.fieldErrors ?? {});
      const lines = [...(d.issues ?? []).map((i) => `${i.path || "input"}: ${i.message}`), ...Object.entries(d.fieldErrors ?? {}).map(([k, m]) => `${k}: ${m}`)];
      setProblem({ title: d.title, lines });
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setProblem(null);
    const built = buildInput(fields, shown);
    if (!built.ok) return setFieldErrors(built.errors);
    setFieldErrors({});
    start.mutate({ input: built.input });
  }

  if (workflow.isPending) return <Skeleton className="h-24 w-full" />;
  if (workflow.isError) return <p role="alert" className="text-sm text-destructive">{describeError(workflow.error).title}</p>;

  return (
    <form onSubmit={submit} className="space-y-3">
      {version?.startFormVersionId && (
        <p className="text-xs text-muted-foreground">This workflow has a start form; the fields of its input are shown here. The server checks the form&apos;s rules.</p>
      )}
      {fields.length === 0 ? (
        <p className="text-sm text-muted-foreground">This workflow takes no input.</p>
      ) : (
        fields.map((f) => <InputControl key={f.key} field={f} value={shown[f.key]} error={fieldErrors[f.key]} onChange={(v) => setValues((cur) => ({ ...cur, [f.key]: v }))} />)
      )}
      {problem && (
        <div role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <p>{problem.title}</p>
          {problem.lines.length > 0 && (
            <ul className="mt-1 list-disc pl-4 text-xs">
              {problem.lines.map((l, i) => (
                <li key={`${i}:${l}`}>{l}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={start.isPending}>
          {start.isPending && <Loader2Icon className="animate-spin" />}
          Start run
        </Button>
      </DialogFooter>
    </form>
  );
}

function InputControl({ field, value, error, onChange }: { field: InputField; value: InputValues[string] | undefined; error?: string; onChange: (v: InputValues[string]) => void }) {
  const id = `start-input-${field.key}`;
  const text = typeof value === "string" ? value : "";
  if (field.kind === "boolean") {
    return (
      <div className="flex items-center gap-2">
        <Checkbox id={id} checked={value === true} onCheckedChange={(c) => onChange(c === true)} />
        <Label htmlFor={id} className="font-normal">
          {field.label}
        </Label>
      </div>
    );
  }
  if (field.kind === "multi_select") {
    const list = Array.isArray(value) ? value : [];
    return (
      <Field label={field.label} required={field.required} help={field.help} error={error}>
        <div role="group" aria-label={field.label} className="flex flex-wrap gap-3">
          {(field.options ?? []).map((o) => (
            <label key={o} className="flex items-center gap-1.5 text-sm">
              <Checkbox checked={list.includes(o)} aria-label={`${field.label}: ${o}`} onCheckedChange={(c) => onChange(c === true ? [...list, o] : list.filter((x) => x !== o))} />
              {o}
            </label>
          ))}
        </div>
      </Field>
    );
  }
  if (field.kind === "select") {
    return (
      <Field label={field.label} htmlFor={id} required={field.required} help={field.help} error={error}>
        <Select value={text || "__none"} onValueChange={(v) => onChange(v === "__none" ? "" : v)}>
          <SelectTrigger id={id} className="w-full" aria-label={field.label} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : field.help ? `${id}-help` : undefined}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__none">—</SelectItem>
            {(field.options ?? []).map((o) => (
              <SelectItem key={o} value={o}>
                {o}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    );
  }
  if (field.kind === "long_text" || field.kind === "json") {
    return (
      <Field label={field.label} htmlFor={id} required={field.required} help={field.help ?? (field.kind === "json" ? "JSON" : undefined)} error={error}>
        <Textarea id={id} rows={field.kind === "json" ? 3 : 2} value={text} onChange={(e) => onChange(e.target.value)} className={field.kind === "json" ? "font-mono text-xs" : undefined} />
      </Field>
    );
  }
  const type = field.kind === "number" ? "number" : field.kind === "date" ? "date" : field.kind === "datetime" ? "datetime-local" : (field.inputType ?? "text");
  return (
    <Field label={field.label} htmlFor={id} required={field.required} help={field.help} error={error}>
      <Input id={id} type={type} step={field.kind === "number" ? "any" : undefined} value={text} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}
