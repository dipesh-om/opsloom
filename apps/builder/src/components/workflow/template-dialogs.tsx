"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2Icon, Trash2Icon } from "lucide-react";
import { WORKFLOW_TEMPLATES_MAX, type WorkflowTemplate } from "@wb/types";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Field } from "@wb/ui/blocks/field";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Textarea } from "@wb/ui/components/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@wb/ui/components/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@wb/ui/components/select";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { ImportResultView, type ImportResult } from "./import-dialog";

/** Keep the version on screen as a workspace template (a masked snapshot). Designers only. */
const QUOTA_MESSAGE = `This workspace keeps at most ${WORKFLOW_TEMPLATES_MAX} templates. Delete one from the From template dialog.`;

export function SaveTemplateDialog({
  versionId,
  defaultName,
  open,
  onOpenChange,
}: {
  versionId: string;
  defaultName: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  // Esc and the overlay must not close the dialog while the save runs: a late failure would go nowhere.
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && busy) return; onOpenChange(o); }}>
      <DialogContent className="sm:max-w-md">
        {open && (
          <SaveTemplateForm
            versionId={versionId}
            defaultName={defaultName}
            onOpenChange={onOpenChange}
            onBusy={setBusy}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SaveTemplateForm({
  versionId,
  defaultName,
  onOpenChange,
  onBusy,
}: {
  versionId: string;
  defaultName: string;
  onOpenChange: (o: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState(defaultName.slice(0, 80));
  const [description, setDescription] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const save = useMutation({
    mutationFn: () =>
      platform.post<WorkflowTemplate>(
        `/v1/workspaces/${wsId}/workflow-templates`,
        {
          versionId,
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
        },
      ),
    onSuccess: async (t) => {
      await queryClient.invalidateQueries({ queryKey: qk.templates(wsId) });
      toast.success(
        `Saved as template “${t.name}”. Secrets and tokens are not kept.`,
      );
      onOpenChange(false);
    },
    onError: (e) =>
      setError(
        asPlatformError(e)?.code === "duplicate_key"
          ? "A template with this name already exists. Change the name."
          : asPlatformError(e)?.code === "quota_exceeded"
            ? QUOTA_MESSAGE
            : describeError(e).title,
      ),
  });
  React.useEffect(() => {
    onBusy(save.isPending);
    return () => onBusy(false);
  }, [save.isPending, onBusy]);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        save.mutate();
      }}
    >
      <DialogHeader>
        <DialogTitle>Save as template</DialogTitle>
        <DialogDescription>
          Keeps a snapshot of this version for new workflows in this workspace.
          Later changes to the workflow do not update it.
        </DialogDescription>
      </DialogHeader>
      <Field label="Name" htmlFor="tpl-name">
        <Input
          id="tpl-name"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Description (optional)" htmlFor="tpl-desc">
        <Textarea
          id="tpl-desc"
          rows={3}
          maxLength={500}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={save.isPending}
          onClick={() => onOpenChange(false)}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={save.isPending || !name.trim()}>
          {save.isPending && <Loader2Icon className="animate-spin" />}
          Save template
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Start a new workflow from a workspace template; the result lists what is left to fix, as after an import. */
export function NewFromTemplateDialog({
  open,
  onOpenChange,
  initialTemplateId,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The template chosen when the dialog opens (Home's cards); the first one by name when absent. */
  initialTemplateId?: string;
  /** For an opener that is not a trigger of this dialog (a card, a menu item): where focus goes when it closes. */
  onCloseAutoFocus?: (e: Event) => void;
}) {
  // Esc and the overlay must not hide the result of a create that is still running.
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && busy) return; onOpenChange(o); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        {open && <NewFromTemplateBody onOpenChange={onOpenChange} onBusy={setBusy} initialTemplateId={initialTemplateId} />}
      </DialogContent>
    </Dialog>
  );
}

function NewFromTemplateBody({
  onOpenChange,
  onBusy,
  initialTemplateId,
}: {
  onOpenChange: (o: boolean) => void;
  onBusy: (busy: boolean) => void;
  initialTemplateId?: string;
}) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [picked, setPicked] = React.useState<string>(initialTemplateId ?? "");
  const [key, setKey] = React.useState("");
  const [name, setName] = React.useState("");
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<ImportResult | null>(null);

  const templates = useQuery({
    queryKey: qk.templates(wsId),
    queryFn: () =>
      platform.get<WorkflowTemplate[]>(
        `/v1/workspaces/${wsId}/workflow-templates`,
      ),
  });
  const list = templates.data ?? [];
  const current = list.find((t) => t.id === picked) ?? list[0];

  const use = useMutation({
    mutationFn: () =>
      platform.post<ImportResult>(
        `/v1/workspaces/${wsId}/workflow-templates/${current!.id}/use`,
        {
          ...(key.trim() ? { key: key.trim() } : {}),
          ...(name.trim() ? { name: name.trim() } : {}),
        },
      ),
    onSuccess: async (r) => {
      await queryClient.invalidateQueries({ queryKey: qk.workflows(wsId) });
      setResult(r);
    },
    onError: (e) => {
      // someone else deleted it: refresh the picker
      if (asPlatformError(e)?.code === "not_found") void queryClient.invalidateQueries({ queryKey: qk.templates(wsId) });
      if (asPlatformError(e)?.code === "duplicate_key")
        return setKeyError(
          "A workflow with this key already exists. Change the key.",
        );
      if (asPlatformError(e)?.code === "quota_exceeded") return setError(QUOTA_MESSAGE);
      const d = describeError(e);
      if (d.fieldErrors?.key) return setKeyError(d.fieldErrors.key);
      setError(d.title);
    },
  });

  React.useEffect(() => {
    onBusy(use.isPending);
    return () => onBusy(false);
  }, [use.isPending, onBusy]);

  const remove = useMutation({
    mutationFn: (id: string) =>
      platform.del(`/v1/workspaces/${wsId}/workflow-templates/${id}`),
    onSuccess: async () => {
      setPicked("");
      await queryClient.invalidateQueries({ queryKey: qk.templates(wsId) });
      toast.success("Template deleted");
    },
    onError: (e) => {
      toast.error(describeError(e).title);
      void queryClient.invalidateQueries({ queryKey: qk.templates(wsId) });
    },
  });
  async function confirmRemove() {
    if (!current) return;
    if (
      await confirm({
        title: `Delete template “${current.name}”?`,
        description: "Workflows already made from it are not affected.",
        confirmLabel: "Delete",
        destructive: true,
      })
    )
      remove.mutate(current.id);
  }

  return (
    <>
      {result ? (
        <ImportResultView
          result={result}
          base={base}
          verb="Created"
          onClose={() => onOpenChange(false)}
        />
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            setKeyError(null);
            use.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>New from template</DialogTitle>
            <DialogDescription>
              Creates a new workflow with a draft v1 from a template saved in
              this workspace.
            </DialogDescription>
          </DialogHeader>
          {templates.isError ? (
            <ErrorState
              title="Couldn’t load templates"
              description={describeError(templates.error).title}
              onRetry={() => void templates.refetch()}
              retrying={templates.isRefetching}
            />
          ) : templates.isPending ? (
            <p className="text-sm text-muted-foreground">Loading templates…</p>
          ) : list.length === 0 ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="no-templates"
            >
              No templates yet. Open a workflow and use “Save as template”.
            </p>
          ) : (
            <>
              <Field label="Template" htmlFor="tpl-pick">
                <Select value={current!.id} onValueChange={setPicked}>
                  <SelectTrigger id="tpl-pick" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {list.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {t.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <p
                className="text-xs text-muted-foreground"
                data-testid="template-info"
              >
                {current!.description ? `${current!.description} · ` : ""}
                {current!.states} states, {current!.transitions} transitions ·
                from “{current!.sourceWorkflowKey}”
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  label="Key"
                  htmlFor="tpl-key"
                  error={keyError}
                  help="Leave empty to use the template’s own key."
                >
                  <Input
                    id="tpl-key"
                    value={key}
                    onChange={(e) => {
                      setKey(e.target.value);
                      setKeyError(null);
                    }}
                  />
                </Field>
                <Field label="Name" htmlFor="tpl-new-name">
                  <Input
                    id="tpl-new-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            {current && (
              <Button
                type="button"
                variant="outline"
                className="sm:mr-auto"
                disabled={use.isPending || remove.isPending}
                onClick={() => void confirmRemove()}
              >
                <Trash2Icon />
                Delete template
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={use.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={use.isPending || !current}>
              {use.isPending && <Loader2Icon className="animate-spin" />}
              Create workflow
            </Button>
          </DialogFooter>
        </form>
      )}
    </>
  );
}
