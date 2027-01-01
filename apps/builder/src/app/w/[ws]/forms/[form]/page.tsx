import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { FormBuilder } from "@/components/formbuilder/form-builder";
import { NoAccess } from "@/components/no-access";
import { parseVersion } from "@/lib/form-version";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Form" };

export default async function FormRoute({ params, searchParams }: PageProps<"/w/[ws]/forms/[form]">) {
  const { ws, form } = await params;
  const { v } = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "forms")) {
    return <NoAccess ws={ws} section="forms" />;
  }
  return <FormBuilder formId={form} version={parseVersion(v)} />;
}
