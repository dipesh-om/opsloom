"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AttributeDefinitionDTO, FormDefinition, FormDTO, FormVersionDTO, TransitionDTO } from "@wb/types";
import type { RoleOption } from "@wb/ui/blocks/role-picker";
import { asPlatformError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useBuilder } from "../context";
import { useBoundTable } from "../data";
import { failText, isRefusal } from "../fail-text";
import type { SaveSnapshot } from "../save-queue";
import { useRoles } from "@wb/core/table-grid/use-table-query";

/** What every graph write needs: edit gating, and how a write reports back (refresh the graph; a locked version flips to read-only). */
export function useGraphWrite() {
  const b = useBuilder();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const graphKey = qk.graph(b.graph.version.id);
  /** After a saved write: the graph (edge badges, the state or transition itself) and the last validation report are stale. */
  const saved = () => {
    b.reportStale();
    return queryClient.invalidateQueries({ queryKey: graphKey });
  };
  /** Side effects of a refused write: a locked version reloads the page state so it flips to read-only. */
  const onFailure = (e: unknown) => {
    if (asPlatformError(e)?.code === "workflow_locked") {
      void queryClient.invalidateQueries({ queryKey: qk.workflow(b.graph.workflow.id) });
      void queryClient.invalidateQueries({ queryKey: graphKey });
    }
  };
  return { b, platform, queryClient, editable: b.editable, saved, onFailure };
}

/** What every transition tab needs: the graph write helpers, the bound table, roles and attributes. */
export function useInspector(transition: TransitionDTO) {
  const w = useGraphWrite();
  const { b } = w;
  const { wsId } = useWorkspace();
  const table = useBoundTable(b.graph.workflow.tableId).data ?? null;
  const roles = useRoles(wsId);
  const attributes = useQuery({ queryKey: qk.attributes(wsId), queryFn: () => w.platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`) });
  const roleOptions: RoleOption[] = (roles.data ?? []).map((r) => ({ key: r.key, name: r.name, is_system: r.isSystem, description: r.description }));
  return { b, platform: w.platform, transition, editable: b.editable, table, roleOptions, attributes: attributes.data ?? [], saved: w.saved, onFailure: w.onFailure };
}

export type Inspector = ReturnType<typeof useInspector>;

/** The transition's form definition (its form's published version), or null with no form. */
export function useFormDefinition(formId: string | null): { definition: FormDefinition | null; isLoading: boolean } {
  const platform = usePlatform();
  const form = useQuery({ queryKey: qk.form(formId ?? ""), enabled: !!formId, queryFn: () => platform.get<FormDTO>(`/v1/forms/${formId}`) });
  const versionId = form.data?.publishedVersionId ?? null;
  const version = useQuery({ queryKey: qk.formVersion(versionId ?? ""), enabled: !!versionId, queryFn: () => platform.get<FormVersionDTO>(`/v1/form-versions/${versionId}`) });
  return { definition: version.data?.definition ?? null, isLoading: form.isLoading || version.isLoading };
}

/** "Saving…" / "Saved", or the newest edit's failure (a refusal also says the field went back). */
export function SaveHint({ snapshot }: { snapshot: SaveSnapshot }) {
  if (snapshot.status === "error") {
    return (
      <p role="alert" data-testid="save-error" className="text-xs text-destructive">
        {failText(snapshot.error)}
        {isRefusal(snapshot.error) && ". The field went back to its last saved value."}
      </p>
    );
  }
  return (
    <p role="status" data-testid="save-status" className="text-xs text-muted-foreground">
      {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
    </p>
  );
}
