"use client";

import * as React from "react";
import type { UseFormReturn } from "react-hook-form";
import type { PlatformHttpError, FormRoot, FormVersionDTO } from "@wb/types";
import type { FormDefinition } from "@wb/forms/logic";
import { usePlatform } from "../platform/react";
import { useFormsKit } from "./forms-kit";
import { columnsGate } from "./bound-definition";
import { ColumnsGateNotice } from "./columns-error";
import { useLinkOptions } from "./use-link-options";
import { useMembers, useTableMeta } from "./use-table-query";

/** What the bulk dialog reads from the shared form: its values, a client check, and a place to put the server's field errors. */
export type SharedFormHandle = {
  values: () => Record<string, unknown>;
  /** Clears server errors, then runs client validation. */
  validate: () => Promise<boolean>;
  /** Puts an `invalid_form` error's paths on the form's fields; returns the message for what no rendered field shows. */
  showErrors: (err: PlatformHttpError) => string;
};

/** The shared form bound to the table's columns (a column-bound field takes its type, options and link target from the column); waits for them. */
function BoundForm({ version, tableId, workspaceId, handle }: { version: FormVersionDTO; tableId: string; workspaceId: string; handle: React.MutableRefObject<SharedFormHandle | null> }) {
  const { resolveDefinition } = useFormsKit();
  const meta = useTableMeta(tableId);
  const columns = meta.data?.columns;
  const definition = React.useMemo(
    () => (columns ? resolveDefinition(version.definition as never, [...columns]) : (version.definition as unknown as FormDefinition)),
    [resolveDefinition, version.definition, columns],
  );
  const gate = columnsGate({ tableId, hasColumns: !!columns, isError: meta.isError, isFetching: meta.isFetching });
  if (gate === "loading" || gate === "error") return <ColumnsGateNotice gate={gate} onRetry={() => void meta.refetch()} />;
  return <Form definition={definition} workspaceId={workspaceId} handle={handle} />;
}

function Form({ definition, workspaceId, handle }: { definition: FormDefinition; workspaceId: string; handle: React.MutableRefObject<SharedFormHandle | null> }) {
  const { FormRenderer, useDefinitionForm, applyServerErrors, errorIsShown, actor } = useFormsKit();
  const linkOptions = useLinkOptions(workspaceId || undefined);
  const members = useMembers(workspaceId || undefined);
  const memberOptions = React.useMemo(
    () => (members.data ?? []).filter((m) => m.status === "active").map((m) => ({ user_id: m.userId, name: m.fullName || m.email, role: m.role, email: m.email })),
    [members.data],
  );
  // No row and no run, so no form action runs here (an action needs the row it acts on): a bulk-capable form has no field that depends on either.
  const root = React.useMemo<FormRoot>(() => ({ row: {}, run: null, workflow: null, actor }), [actor]);
  const form = useDefinitionForm({ definition, root }) as unknown as UseFormReturn<Record<string, unknown>>;
  React.useLayoutEffect(() => {
    handle.current = {
      values: () => form.getValues(),
      validate: async () => {
        form.clearErrors();
        return form.trigger();
      },
      showErrors: (err) => {
        const applied = applyServerErrors({ setError: (name, error) => form.setError(name as never, error) }, err) ?? {};
        const values = form.getValues();
        const unshown = Object.entries(applied).filter(([path]) => !errorIsShown(definition, values, root, path));
        return [err.message, ...unshown.map(([path, m]) => `${path}: ${m}`)].filter(Boolean).join(". ");
      },
    };
    return () => {
      handle.current = null;
    };
  }, [handle, form, definition, root, applyServerErrors, errorIsShown]);
  return <FormRenderer form={form as never} definition={definition} root={root} mode="edit" workspaceId={workspaceId} members={memberOptions} linkOptions={linkOptions} />;
}

/** The form of a bulk-capable transition, shown once in the bulk dialog; its values go to every selected row. */
export function BulkSharedForm({ tableId, formVersionId, handle }: { tableId: string; formVersionId: string; handle: React.MutableRefObject<SharedFormHandle | null> }) {
  const platform = usePlatform();
  const workspaceId = useTableMeta(tableId).data?.workspaceId ?? "";
  const [version, setVersion] = React.useState<FormVersionDTO | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let live = true;
    setVersion(null);
    setError(null);
    platform
      .get<FormVersionDTO>(`/v1/form-versions/${formVersionId}`)
      .then((v) => live && setVersion(v))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "The form could not be loaded"));
    return () => {
      live = false;
    };
  }, [platform, formVersionId]);
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!version) return <p className="text-sm text-muted-foreground">Loading the form…</p>;
  return <BoundForm version={version} tableId={tableId} workspaceId={workspaceId} handle={handle} />;
}
