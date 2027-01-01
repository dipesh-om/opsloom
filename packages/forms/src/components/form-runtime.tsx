"use client";

// What FormRenderer shares with its widgets (verification, API-sourced options, link search, action status lines)
// beyond FieldWidgetProps: the definition and root, the executor, the RHF instance, the injected link search and
// Function host, and bookkeeping for verification fields (the inputs each verified value was made with, so edits can
// clear it).
import * as React from "react";
import type { UseFormReturn } from "react-hook-form";
import type { JsonLogic, LinkRef } from "@wb/types";
import type { FormDefinition, FormRoot, FunctionRef } from "../logic/types";
import type { ExecuteFn, RowRef } from "./integrations";
import type { FormActionsApi } from "./use-form-actions";
import type { PanelData } from "./panel-view";
import type { FormValues } from "./types";

/**
 * Searches rows of a table for the link widget (the host calls the platform API). `filter` is the field's `link_filter` with
 * the form references already resolved: JSONLogic over the target row's columns, to be applied as data by the host.
 */
export type LinkOptionsFn = (tableId: string, q: string, filter?: JsonLogic) => Promise<LinkRef[]>;
/** Runs a pinned Function with an input (the host injects L's browser function host). */
export type RunFunctionFn = (ref: FunctionRef, input: unknown) => Promise<unknown>;

export type FormRuntime = {
  definition: FormDefinition;
  root: FormRoot;
  workspaceId: string;
  execute: ExecuteFn;
  /** The row calls are logged against, when the form is for an existing row. */
  rowRef: RowRef | null;
  form: UseFormReturn<FormValues>;
  actions: FormActionsApi;
  linkOptions?: LinkOptionsFn;
  runFunction?: RunFunctionFn;
  /** The host's reads for `panel` fields (link, view). Action panels need none. */
  panelData?: PanelData;
  /** Workspace time zone for today/now. */
  timeZone: string;
  /** path → JSON of the verificationInputs the current verified value was made with. */
  verifiedInputs: React.RefObject<Map<string, string>>;
  /** path → why a verification was cleared ("Details changed…"), shown by the widget until it re-verifies. */
  verifyNotes: Record<string, string>;
  setVerifyNote: (path: string, note: string | null) => void;
};

const Ctx = React.createContext<FormRuntime | null>(null);

export const FormRuntimeProvider = Ctx.Provider;

/** The runtime of the enclosing FormRenderer (null when a widget renders outside one). */
export function useFormRuntime(): FormRuntime | null {
  return React.useContext(Ctx);
}
