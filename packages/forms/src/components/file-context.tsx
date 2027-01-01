"use client";

import * as React from "react";
import type { FormFiles } from "./file-target";

const FormFilesContext = React.createContext<FormFiles | null>(null);

/** Gives a form's file fields their upload target (`FormRenderer` provides it from its `files` prop). */
export const FormFilesProvider = FormFilesContext.Provider;

export function useFormFiles(): FormFiles | null {
  return React.useContext(FormFilesContext);
}
