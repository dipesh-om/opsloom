"use client";

import * as React from "react";
import { FormRenderer, useDefinitionForm } from "@wb/forms";
import type { FormRoot } from "@wb/forms/logic";
import type { ColumnDTO, FormDefinition } from "@wb/types";
import { useWorkspace } from "@/lib/workspace";
import { inertExecute, previewDefinition } from "./preview-definition";

const ROOT = { context: {} } as FormRoot;

/**
 * A live preview of the form as a filler sees it (nothing is submitted, and no integration call can be made: the renderer gets an executor that refuses every call,
 * and file and verification fields are shown as notes). Text comes from the definition and is
 * rendered by React as text, never as HTML.
 */
export function FormPreview({ definition, columns }: { definition: FormDefinition; columns: readonly ColumnDTO[] }) {
  const { wsId } = useWorkspace();
  const rendered = React.useMemo(() => previewDefinition(definition, columns), [definition, columns]);
  const form = useDefinitionForm({ definition: rendered, root: ROOT });
  return (
    <div className="mx-auto max-w-2xl p-4" data-testid="form-preview">
      <p className="mb-3 text-xs text-muted-foreground">Preview only: nothing is submitted.</p>
      <FormRenderer definition={rendered} root={ROOT} mode="edit" workspaceId={wsId} members={[]} form={form} actionsEnabled={false} execute={inertExecute} />
    </div>
  );
}
