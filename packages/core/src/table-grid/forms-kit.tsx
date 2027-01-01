"use client";

import * as React from "react";
import type { FormRenderer, applyServerErrors, makeLinkOptions, useDefinitionForm } from "@wb/forms";
import type { errorIsShown, resolveDefinition } from "@wb/forms/logic";
import type { FormRoot } from "@wb/types"; // the one FormRoot (@wb/forms/logic re-exports this type)

// Why core only type-imports @wb/forms: `@wb/forms` imports `@wb/core`, and turbo forbids a package cycle, so core cannot
// import the real renderer at runtime. The host app hands over the functions the take-action dialog needs, the real ones from @wb/forms, typed from
// them here (type-only imports, erased at build), together with the form-condition actor (`root.actor`).
export type FormsKit = {
  FormRenderer: typeof FormRenderer;
  useDefinitionForm: typeof useDefinitionForm;
  applyServerErrors: typeof applyServerErrors;
  errorIsShown: typeof errorIsShown;
  /** Builds the link-field search (`linkOptions`) over the platform's GET; without it every link field in the form is disabled. */
  makeLinkOptions: typeof makeLinkOptions;
  /** Binds a stored definition to the table's columns: a column-bound field takes its type, options and link target (`rules.table`) from its column. A raw definition leaves a bound link field without a target. */
  resolveDefinition: typeof resolveDefinition;
  actor: FormRoot["actor"];
};

const FormsKitContext = React.createContext<FormsKit | null>(null);
export const FormsKitProvider = FormsKitContext.Provider;
/** The host's @wb/forms functions; throws when a form is rendered without a host that provides them. */
export function useFormsKit(): FormsKit {
  const kit = React.useContext(FormsKitContext);
  if (!kit) throw new Error("A form needs a FormsKitProvider (the host app provides @wb/forms)");
  return kit;
}
