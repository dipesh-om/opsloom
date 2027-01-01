import type { Metadata } from "next";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { FunctionEditor } from "@/components/functions/function-editor";
import { NoAccess } from "@/components/no-access";
import { parseVersion } from "@/lib/form-version";
import { canOpen } from "@/lib/nav";

export const metadata: Metadata = { title: "Function" };

export default async function FunctionRoute({ params, searchParams }: PageProps<"/w/[ws]/functions/[fn]">) {
  const { ws, fn } = await params;
  const { v } = await searchParams;
  // react-cached: the layout already loaded it for this request.
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  if (!canOpen(permissions, "functions")) {
    return <NoAccess ws={ws} section="functions" />;
  }
  return <FunctionEditor functionId={fn} version={parseVersion(v)} />;
}
