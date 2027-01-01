"use client";

import * as React from "react";
import type { FormRoot } from "@wb/forms/logic";
import { FormsKitProvider, type FormsKit } from "@wb/core/table-grid";
import { FormRenderer, applyServerErrors, makeLinkOptions, useDefinitionForm } from "@wb/forms";
import { errorIsShown, resolveDefinition } from "@wb/forms/logic";

export type OpsContextValue = {
  workspaceId: string;
  /** URL segment (slug or id). */
  seg: string;
  workspaceName: string;
  userId: string;
  userName: string;
  role: string;
  roles: string[];
  permissions: string[];
};

const Ctx = React.createContext<OpsContextValue | null>(null);

/** Workspace + signed-in user for every ops page (provided once by the persistent [ws] layout). */
export function OpsContextProvider({ value, children }: { value: OpsContextValue; children: React.ReactNode }) {
  const memo = React.useMemo(() => value, [value]);
  // The real @wb/forms, for the forms @wb/core renders (the take-action dialog), with the actor form conditions see.
  const kit = React.useMemo<FormsKit>(
    () => ({ FormRenderer, useDefinitionForm, applyServerErrors, errorIsShown, makeLinkOptions, resolveDefinition, actor: { id: memo.userId, role: memo.role, roles: memo.roles, attributes: {} } }),
    [memo.userId, memo.role, memo.roles],
  );
  return (
    <Ctx.Provider value={memo}>
      <FormsKitProvider value={kit}>{children}</FormsKitProvider>
    </Ctx.Provider>
  );
}

export function useOps(): OpsContextValue {
  const v = React.useContext(Ctx);
  if (!v) throw new Error("useOps outside OpsContextProvider");
  return v;
}

/** The form-condition actor for the signed-in user. */
export function useActor(): NonNullable<FormRoot["actor"]> & { roles: string[] } {
  const { userId, role, roles } = useOps();
  return React.useMemo(() => ({ id: userId, role, roles, attributes: {} }), [userId, role, roles]);
}
