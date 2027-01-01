"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDTO, FormDTO, FormVersionDTO, MemberDTO, ModuleDTO, TableDTO } from "@wb/types";
import { FormRenderer, applyServerErrors, makeLinkOptions, useDefinitionForm, type FormFiles } from "@wb/forms";
import { errorIsShown, type FormRoot } from "@wb/forms/logic";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid";
import type { CreateOutcome } from "@wb/core/table-grid/use-create-row";
import type { CreateErrors } from "@wb/core/table-grid/cell-save";
import { Button } from "@wb/ui/components/button";
import { useActor } from "@/components/ops-context";
import { resolvePublishedDefinition } from "@/components/table/resolve-form";

/** The published definition of a form: `GET /v1/forms/:id` then `GET /v1/form-versions/:publishedVersionId` (O). */
export function usePublishedForm(formId: string | undefined) {
  const platform = usePlatform();
  return useQuery({
    queryKey: ["form", formId, "published"],
    enabled: !!formId,
    retry: false,
    queryFn: async () => {
      const form = await platform.get<FormDTO>(`/v1/forms/${formId}`);
      if (!form.publishedVersionId) throw new Error("The form has no published version");
      return platform.get<FormVersionDTO>(`/v1/form-versions/${form.publishedVersionId}`);
    },
  });
}

/**
 * The drawer body when the table has a create form: O's `FormRenderer` on the published definition, submitted as
 * `POST /v1/tables/:id/rows {id, values, formVersionId}` with `values` keyed by FIELD key.
 * The server takes the submission keyed by field key and maps bound fields to columns itself. Errors of `invalid_form` go under the form's fields
 * (`applyServerErrors`); anything it cannot place is shown above the form.
 */
export function ChosenCreateForm({
  version,
  columns,
  workspaceId,
  rowId,
  files,
  members,
  create,
  pending,
  onCreated,
  onCancel,
}: {
  version: FormVersionDTO;
  /** The table's columns: bound fields take their type, label, required and options from them (resolveDefinition). */
  columns: readonly ColumnDTO[];
  workspaceId: string;
  rowId: string;
  /** Where file fields upload: this table and the row id made when the drawer opened. */
  files: FormFiles;
  members: readonly MemberDTO[] | undefined;
  create: (id: string, values: Record<string, unknown>, formVersionId?: string) => Promise<CreateOutcome | null>;
  pending: boolean;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const definition = React.useMemo(() => resolvePublishedDefinition(version, columns), [version, columns]);
  const actor = useActor();
  const root = React.useMemo<FormRoot>(() => ({ row: {}, run: null, workflow: null, actor }), [actor]);
  const form = useDefinitionForm({ definition, root });
  const platform = usePlatform();
  const qc = useQueryClient();
  const linkOptions = React.useMemo(
    () =>
      makeLinkOptions(
        (path, query) => platform.get(path, query),
        (id) => qc.fetchQuery({ queryKey: tk.table(id), queryFn: () => platform.get<TableDTO>(`/v1/tables/${id}`), staleTime: 60_000 }),
        // a link field names its target by table key: look it up in the workspace's modules (the sidebar's own list and cache)
        async () => (await qc.fetchQuery({ queryKey: tk.modules(workspaceId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${workspaceId}/modules`), staleTime: 60_000 })).flatMap((m) => m.tables),
      ),
    [platform, qc, workspaceId],
  );
  const memberOptions = React.useMemo(
    () => (members ?? []).filter((m) => m.status === "active").map((m) => ({ user_id: m.userId, name: m.fullName || m.email, role: m.role, email: m.email })),
    [members],
  );
  const [unplaced, setUnplaced] = React.useState<CreateErrors | null>(null);

  const submit = form.handleSubmit(async (values) => {
    // The server's form path takes the submission keyed by FIELD key (it validates, then maps bound fields to
    // columns itself with planFormWrites): send the renderer's values as they are.
    setUnplaced(null);
    const outcome = await create(rowId, values, version.id);
    if (!outcome) return;
    if (outcome.row) {
      onCreated();
      return;
    }
    // `outcome.errors` is already parsed (createErrorsFrom); put its field paths on the form the way applyServerErrors does.
    const applied = outcome.errors.code === "invalid_form" ? (applyServerErrors(form, { code: "invalid_form", details: { errors: outcome.errors.fields } }) ?? {}) : outcome.errors.fields;
    const left = Object.keys(applied).filter((p) => !errorIsShown(definition, values, root, p));
    setUnplaced({ fields: Object.fromEntries(left.map((p) => [p, applied[p] ?? ""])), message: outcome.errors.message });
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {unplaced && (unplaced.message || Object.keys(unplaced.fields).length > 0) && (
          <div role="alert" className="rounded-md border border-destructive/50 bg-destructive/5 p-2 text-sm text-destructive">
            {unplaced.message && <p>{unplaced.message}</p>}
            {Object.entries(unplaced.fields).map(([k, m]) => (
              <p key={k}>
                {k}: {m}
              </p>
            ))}
          </div>
        )}
        <FormRenderer form={form} definition={definition} root={root} mode="edit" workspaceId={workspaceId} files={files} members={memberOptions} linkOptions={linkOptions} />
      </div>
      <div className="flex justify-end gap-2 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <Button type="button" onClick={() => void submit()} disabled={pending}>
          {pending ? "Creating…" : definition.settings.submit_label || "Create"}
        </Button>
      </div>
    </div>
  );
}
