"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { FileTextIcon, SearchIcon, Table2Icon, WorkflowIcon } from "lucide-react";
import type { FormSummaryDTO, ModuleDTO, WorkflowSummaryDTO } from "@wb/types";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@wb/ui/components/command";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "@wb/ui/components/sidebar";
import { can, type MeDTO } from "@wb/core/permissions";
import { builderNav } from "@/lib/nav";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";

/**
 * ⌘K / Ctrl+K: jump to a builder section, workflow, form or table. Sections follow the caller's permissions; the lists
 * load (and share their cache with the section pages) only while the palette is open, each only for who can read it.
 */
/** The sidebar button. The dialog below is mounted beside the sidebar, not in it, so ⌘K still works while the mobile drawer is closed. */
export function SearchButton({ onClick }: { onClick: () => void }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton tooltip="Search (⌘K)" onClick={onClick} data-testid="open-search">
        <SearchIcon />
        <span>Search</span>
        <kbd className="ml-auto rounded-sm [@media(hover:none)]:hidden border bg-background px-1 font-mono text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">⌘K</kbd>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Sits outside the workspace provider: the workspace id, path base and caller come as props. */
export function CommandPalette({ wsId, base, me, open, setOpen }: { wsId: string; base: string; me: MeDTO; open: boolean; setOpen: React.Dispatch<React.SetStateAction<boolean>> }) {
  const router = useRouter();
  const platform = usePlatform();
  const { isMobile, setOpenMobile } = useSidebar();

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  const workflows = useQuery({ queryKey: qk.workflows(wsId), enabled: open, retry: false, queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${wsId}/workflows`) });
  const forms = useQuery({ queryKey: qk.forms(wsId), enabled: open && can(me, "manage_forms"), queryFn: () => platform.get<FormSummaryDTO[]>(`/v1/workspaces/${wsId}/forms`) });
  const sections = builderNav(me, base);
  const canTables = sections.some((s) => s.key === "modules");
  const modules = useQuery({ queryKey: qk.modules(wsId), enabled: open && canTables, retry: false, queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });

  const go = (href: string) => {
    setOpen(false);
    if (isMobile) setOpenMobile(false);
    router.push(href);
  };

  return (
    <>
      <CommandDialog open={open} onOpenChange={setOpen} title="Search" description="Jump to a section, workflow, form or table" className="sm:max-w-xl">
        <CommandInput placeholder="Jump to…" />
        <CommandList className="max-h-[420px]">
          <CommandEmpty>Nothing matches.</CommandEmpty>
          <CommandGroup heading="Go to">
            {sections.map((s) => (
              <CommandItem key={s.key} value={`section ${s.label}`} onSelect={() => go(s.href)}>
                {s.label}
              </CommandItem>
            ))}
          </CommandGroup>
          {(workflows.data ?? []).some((w) => !w.archivedAt) && (
            <CommandGroup heading="Workflows">
              {(workflows.data ?? []).filter((w) => !w.archivedAt).map((w) => (
                <CommandItem key={w.id} value={`workflow ${w.name} ${w.key}`} onSelect={() => go(`${base}/workflows/${w.id}`)}>
                  <WorkflowIcon /> {w.name}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {(forms.data ?? []).some((f) => !f.archivedAt) && (
            <CommandGroup heading="Forms">
              {(forms.data ?? []).filter((f) => !f.archivedAt).map((f) => (
                <CommandItem key={f.id} value={`form ${f.name} ${f.key}`} onSelect={() => go(`${base}/forms/${f.id}`)}>
                  <FileTextIcon /> {f.name}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {canTables && (
            <CommandGroup heading="Tables">
              {(modules.data ?? []).flatMap((m) =>
                m.tables.map((t) => (
                  <CommandItem key={t.id} value={`table ${m.name} ${t.name} ${t.key}`} onSelect={() => go(`${base}/tables/${t.id}`)}>
                    <Table2Icon /> {t.name}
                    <CommandShortcut>{m.name}</CommandShortcut>
                  </CommandItem>
                )),
              )}
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
    </>
  );
}
