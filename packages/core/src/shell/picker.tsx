import * as React from "react";
import Link from "next/link";
import { ChevronRightIcon, LogOutIcon } from "lucide-react";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { ThemeToggle } from "@wb/ui/blocks/theme-toggle";
import { PickerAdminConsoleLink } from "./admin-console-link";
import { WorkspaceLogo } from "./workspace-switcher";
import type { ShellUser, ShellWorkspace } from "./types";

/** Frame for the root workspace picker pages (no sidebar yet): a slim top bar + a centered column. */
export function PickerLayout({
  appName,
  user,
  headerExtra,
  children,
}: {
  appName: string;
  user: ShellUser;
  headerExtra?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col bg-muted/30">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b bg-background px-4">
        <span className="flex size-6 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">
          {appName.charAt(0)}
        </span>
        <span className="text-sm font-semibold">{appName}</span>
        <div className="ml-auto flex items-center gap-1.5">
          {headerExtra}
          <PickerAdminConsoleLink userId={user.id} />
          <ThemeToggle />
          <span className="hidden items-center gap-2 px-1 text-sm text-muted-foreground sm:flex">
            <UserAvatar user={user} size={22} />
            {user.full_name || user.email}
          </span>
          <form action="/auth/signout" method="post">
            <Button type="submit" variant="ghost" size="sm">
              <LogOutIcon />
              Sign out
            </Button>
          </form>
        </div>
      </header>
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">{children}</main>
    </div>
  );
}

export type PickerItem = {
  workspace: ShellWorkspace;
  href: string;
  /** Right-side content before the chevron (e.g. a secondary link). */
  extra?: React.ReactNode;
  /** Appended to the slug line (e.g. "3 members"). */
  detail?: React.ReactNode;
  disabledReason?: string;
};

/** A dense list of workspaces (logo, name, role) linking into the app. */
export function WorkspaceList({ items, empty }: { items: PickerItem[]; empty?: React.ReactNode }) {
  if (items.length === 0) return <div className="rounded-lg border bg-background">{empty}</div>;
  return (
    <ul className="divide-y overflow-hidden rounded-lg border bg-background" data-testid="workspace-list">
      {items.map(({ workspace, href, extra, detail, disabledReason }) => (
        <li key={workspace.id} className="flex items-center gap-3 px-3 py-2.5 hover:bg-accent/50">
          <WorkspaceLogo workspace={workspace} />
          <div className="min-w-0 flex-1">
            {disabledReason ? (
              <span className="block truncate text-sm font-medium">{workspace.name}</span>
            ) : (
              <Link href={href} className="block truncate text-sm font-medium" data-testid="workspace-link">
                {workspace.name}
              </Link>
            )}
            <span className="block truncate text-xs text-muted-foreground">
              {disabledReason ?? (workspace.slug ? `/${workspace.slug}` : workspace.id)}
              {!disabledReason && detail != null && <> · {detail}</>}
            </span>
          </div>
          <Badge variant="secondary" className="capitalize">
            {workspace.role}
          </Badge>
          {extra}
          {!disabledReason && (
            <Link href={href} aria-label={`Open ${workspace.name}`} className="text-muted-foreground hover:text-foreground">
              <ChevronRightIcon className="size-4" />
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}
