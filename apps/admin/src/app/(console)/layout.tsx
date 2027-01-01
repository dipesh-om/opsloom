import { requireUser } from "@wb/core/server/workspace";
import { readSidebarOpen } from "@wb/core/server/sidebar";
import { AppShell } from "@wb/core/shell/app-shell";
import { AdminSidebar } from "@/components/shell/admin-sidebar";
import { adminNav } from "@/lib/nav";
import { requirePlatform } from "@/lib/platform";

const ROLE_LABEL = { platform_owner: "Owner", platform_admin: "Admin", platform_viewer: "Viewer" } as const;

// The console gate (D8): every screen lives under this layout. `GET /v1/platform/me` (client "admin") answers
// `role: null` for anyone who is not platform staff, and they go to /no-access. /no-access is deliberately outside
// this route group (a sibling of it), so the redirect cannot loop. The server re-checks every action regardless.
export default async function ConsoleLayout({ children }: LayoutProps<"/">) {
  await requireUser();
  const me = await requirePlatform();
  const defaultOpen = await readSidebarOpen();
  return (
    <AppShell defaultOpen={defaultOpen} sidebar={<AdminSidebar items={adminNav(me)} roleLabel={ROLE_LABEL[me.role]} />}>
      {children}
    </AppShell>
  );
}
