"use client";

import * as React from "react";
import { useForm, type UseFormProps, type UseFormReturn } from "react-hook-form";
import { initialValues } from "../logic/evaluate";
import type { FormDefinition, FormRoot } from "../logic/types";
import type { CarriedRules } from "../logic/rule-eval";
import { attachBlockers, createFormBlockers } from "./form-blockers";
import { formResolver } from "./resolver";
import type { FormValues } from "./types";

export { applyServerErrors } from "./runtime";

/**
 * React Hook Form for a resolved definition (resolveDefinition: column binding and access applied), validated by the
 * shared validator without server checks. Defaults to the definition's prefill/default values. `timeZone` is the
 * workspace's, so `today` / `now` rules match the server. `rules` (the published version's carried rule versions) lets the validator evaluate
 * rule calls as of today; the renderer's show/hide and read-only previews stay lenient (a rule call there is unknown until the server answers),
 * and the server stays authoritative (it also applies `as_of_field`).
 */
export function useDefinitionForm({
  definition,
  root,
  defaultValues,
  timeZone,
  rules,
  ...options
}: {
  definition: FormDefinition;
  root: FormRoot;
  defaultValues?: FormValues;
  timeZone?: string;
  /** The published version's `rules` (`FormVersionDTO.rules`): rule-calling expressions then evaluate in the browser; absent, they stay unknown. */
  rules?: CarriedRules;
} & Omit<UseFormProps<FormValues>, "resolver" | "defaultValues">): UseFormReturn<FormValues> {
  const [blockers] = React.useState(createFormBlockers);
  const resolver = React.useMemo(() => formResolver(definition, root, { timeZone, rules, blockers }), [definition, root, timeZone, rules, blockers]);
  const form = useForm<FormValues>({
    mode: "onSubmit",
    reValidateMode: "onChange",
    ...options,
    resolver,
    defaultValues: defaultValues ?? (initialValues(definition, root) as FormValues),
  });
  attachBlockers(form, blockers);
  return form;
}
