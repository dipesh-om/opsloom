"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { FileTextIcon, HistoryIcon, ListTodoIcon, SearchIcon, Table2Icon } from "lucide-react";
import { opsRowLink, type ModuleDTO, type SearchHitDTO } from "@wb/types";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@wb/ui/components/command";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "@wb/ui/components/sidebar";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid/keys";
import { ModuleIcon } from "@wb/core/shell/icons";
import { modulesByPosition } from "@wb/core/shell/module-default";

/** Server-side search needs at least this many characters (Track B). */
const MIN_SEARCH_CHARS = 3;

const noop = () => () => {};
/** "⌘K" on Apple platforms, "Ctrl K" elsewhere; Ctrl K until the client is known. */
function useShortcutLabel() {
  return React.useSyncExternalStore(
    noop,
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"),
    () => "Ctrl K",
  );
}

/** ⌘K / Ctrl+K: records across the workspace (`GET /v1/workspaces/:ws/search`) plus shortcuts to pages, modules and tables. */
export function CommandPalette({
  workspaceId,
  base,
  modules,
  controlled,
}: {
  workspaceId: string;
  base: string;
  modules: ModuleDTO[];
  /** Driven from outside (the phone bottom bar): no sidebar item, no keyboard shortcut. */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const router = useRouter();
  const platform = usePlatform();
  const { isMobile, setOpenMobile } = useSidebar();
  const shortcut = useShortcutLabel();
  const sortedModules = React.useMemo(() => modulesByPosition(modules), [modules]);
  const [ownOpen, setOwnOpen] = React.useState(false);
  const open = controlled ? controlled.open : ownOpen;
  const setOpen = controlled ? controlled.onOpenChange : setOwnOpen;
  const [q, setQ] = React.useState("");
  const [debounced, setDebounced] = React.useState("");

  React.useEffect(() => {
    if (controlled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOwnOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [controlled]);

  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);

  const { data: fetched = [], isFetching } = useQuery({
    queryKey: tk.search(workspaceId, debounced),
    enabled: open && debounced.length >= MIN_SEARCH_CHARS,
    queryFn: () => platform.get<SearchHitDTO[]>(`/v1/workspaces/${workspaceId}/search`, { q: debounced, limit: 20 }),
    placeholderData: (prev) => prev,
  });

  // placeholderData also applies to a disabled query: never show hits for a term that is now too short
  const searching = debounced.length >= MIN_SEARCH_CHARS;
  const hits = searching ? fetched : [];

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    if (isMobile) setOpenMobile(false);
    router.push(href);
  };

  return (
    <>
      {!controlled && (
      <SidebarMenuItem>
        <SidebarMenuButton tooltip={`Search (${shortcut})`} onClick={() => setOpen(true)} data-testid="open-search">
          <SearchIcon />
          <span>Search</span>
          <kbd className="ml-auto rounded-sm [@media(hover:none)]:hidden border bg-background px-1 font-mono text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">{shortcut}</kbd>
        </SidebarMenuButton>
      </SidebarMenuItem>
      )}
      <CommandDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setQ("");
        }} title="Search" description="Find a record or jump to a page" className="sm:max-w-xl">
        <CommandInput placeholder="Search records…" value={q} onValueChange={setQ} />
        <CommandList className="max-h-[420px]">
          <CommandEmpty>
            {debounced.length < MIN_SEARCH_CHARS ? `Type at least ${MIN_SEARCH_CHARS} characters.` : isFetching ? "Searching…" : "No records found."}
          </CommandEmpty>
          {hits.length > 0 && (
            <CommandGroup heading="Records">
              {hits.map((h) => (
                <CommandItem
                  key={`${h.tableId}:${h.row.id}`}
                  // cmdk filters by `value`; the server already matched, so the typed text is part of every value
                  value={`${debounced} ${h.displayId} ${h.row.title ?? ""} ${h.row.id}`}
                  onSelect={() => go(opsRowLink(base.slice(1), h.tableId, h.row.id))}
                >
                  <FileTextIcon />
                  <span className="w-20 shrink-0 font-medium tabular-nums">{h.displayId}</span>
                  <span className="truncate">{h.row.title ?? h.snippet}</span>
                  <CommandShortcut>{h.tableName}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          <CommandGroup heading="Go to">
            <CommandItem value="my tasks" onSelect={() => go(`${base}/tasks`)}>
              <ListTodoIcon /> My tasks
            </CommandItem>
            <CommandItem value="recent runs" onSelect={() => go(`${base}/runs`)}>
              <HistoryIcon /> Recent runs
            </CommandItem>
            {sortedModules.map((m, i) => (
              <CommandItem key={m.id} value={`module ${m.name} ${m.key}`} onSelect={() => go(`${base}/m/${m.id}`)}>
                <ModuleIcon icon={m.icon} color={m.color} index={i} /> {m.name}
              </CommandItem>
            ))}
            {sortedModules.flatMap((m) =>
              m.tables.map((t) => (
                <CommandItem key={t.id} value={`table ${m.name} ${t.name} ${t.key}`} onSelect={() => go(`${base}/t/${t.id}`)}>
                  <Table2Icon /> {t.name}
                  <CommandShortcut>{m.name}</CommandShortcut>
                </CommandItem>
              )),
            )}
          </CommandGroup>
        </CommandList>
      </CommandDialog>
    </>
  );
}
