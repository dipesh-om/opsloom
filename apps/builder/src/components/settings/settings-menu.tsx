"use client";

// The settings pages in three groups, as a side menu from `lg` (1024). Below it the row of tabs (`SettingsTabs`) is shown instead; only one of the two is
// displayed at any width, so the page never has two visible "Settings" landmarks.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@wb/ui/lib/utils";
import { eyebrowClass } from "@wb/ui/lib/typography";
import { settingsPages } from "@/lib/nav";
import { useWorkspace } from "@/lib/workspace";
import { PAGE_LABEL } from "./shared";
import { settingsGroups } from "./settings-groups";

export function SettingsMenu() {
  const { me, base } = useWorkspace();
  const path = usePathname();
  const groups = settingsGroups(settingsPages(me));
  if (groups.length === 0) return null;
  return (
    // the aside runs the full height of the page (so its border does); the nav inside sticks while the page scrolls
    <aside className="hidden shrink-0 border-r lg:block lg:w-44 xl:w-50">
      <nav aria-label="Settings" data-testid="settings-menu" className="sticky top-0 max-h-dvh space-y-4 overflow-y-auto p-3">
      {groups.map((group) => (
        <div key={group.label}>
          <h2 className={cn("mb-1 px-2", eyebrowClass)}>{group.label}</h2>
          <ul className="space-y-0.5">
            {group.pages.map((page) => {
              const href = `${base}/settings/${page}`;
              const active = path === href || path.startsWith(`${href}/`);
              return (
                <li key={page}>
                  <Link
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={cn("block rounded-md px-2 py-1.5 text-sm pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center", active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground")}
                  >
                    {PAGE_LABEL[page]}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      </nav>
    </aside>
  );
}
