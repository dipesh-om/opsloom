import { redirect } from "next/navigation";
import { loadWorkspaceContext } from "@wb/core/server/workspace";
import { settingsPages } from "@/lib/nav";

/** Settings opens on the first page the caller can use (the nav links straight there; this covers a typed `/settings`). */
export default async function SettingsHome({ params }: PageProps<"/w/[ws]/settings">) {
  const { ws } = await params;
  const { permissions } = await loadWorkspaceContext(ws, "builder");
  redirect(`/w/${ws}/settings/${settingsPages(permissions)[0] ?? "workspace"}`);
}
