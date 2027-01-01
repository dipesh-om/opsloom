"use client";

import * as React from "react";
import { FormRenderer, applyServerErrors, makeLinkOptions, useDefinitionForm } from "@wb/forms";
import { errorIsShown, resolveDefinition } from "@wb/forms/logic";
import { FormsKitProvider, type FormsKit } from "@wb/core/table-grid";
import { useWorkspace } from "@/lib/workspace";

/**
 * What `@wb/core/table-grid` needs from its host: the real `@wb/forms` for the grid's take-action dialog. Wrap only the surfaces that render `TableGrid`.
 */
export function GridHost({ children }: { children: React.ReactNode }) {
  const { me } = useWorkspace();
  const kit = React.useMemo<FormsKit>(
    () => ({ FormRenderer, useDefinitionForm, applyServerErrors, errorIsShown, makeLinkOptions, resolveDefinition, actor: { id: me.userId, role: me.role, roles: me.roles, attributes: me.attributes } }),
    [me.userId, me.role, me.roles, me.attributes],
  );
  return <FormsKitProvider value={kit}>{children}</FormsKitProvider>;
}
