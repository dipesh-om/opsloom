"use client";

import { cn } from "@wb/ui/lib/utils";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, StarIcon } from "lucide-react";
import { PlatformHttpError, type SaveViewRequest, type ViewDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { usePlatform } from "../platform/react";
import { tk } from "./keys";
import { effectiveState } from "./effective";
import { bodyOfView, sortFields } from "./view-body";
import { SPEED_UP_HINT, showSpeedUpHint } from "./sorts";
import { isDirty, stateOfSaved, type TableViewState } from "./state";
import { useMe, useMyAccess, useTableMeta, useUserState, useViews } from "./use-table-query";
import { withPendingSaves } from "./user-state-saver";

export interface ViewsMenuProps {
  tableId: string;
  /** The table's current (access-pruned) view state. */
  state: TableViewState;
  /** A view was chosen (its filters, sort, search and group-by become the state), or `null`: no view, all rows. */
  onSelect(view: ViewDTO | null): void;
  /**
   * The viewer is a builder, the table is above 100,000 rows and the sort has no index: a shared view sorted by 2+ keys
   * then shows "Ask a builder to speed up this sort". Sort indexes are not part of this build, so it defaults to false.
   */
  canSpeedUp?: boolean;
}

/** The state a view stands for. */
export function stateOfView(v: ViewDTO): TableViewState {
  return stateOfSaved(v, v.id);
}

type Dialogs = { kind: "save" } | { kind: "rename"; view: ViewDTO } | { kind: "delete"; view: ViewDTO };

const messageOf = (err: unknown): string => (err instanceof PlatformHttpError || err instanceof Error ? err.message : "Something went wrong");

/**
 * Saved views of one table: "My views" and "Shared views" (the default one is starred), "Save as new view…" (name,
 * personal or shared, default), and for the selected view "Save changes" (when the state differs from it), "Rename…",
 * "Set as default" and "Delete…". Shared views can only be saved, renamed or deleted with `manage_modules`.
 */
export function ViewsMenu({ tableId, state, onSelect, canSpeedUp = false }: ViewsMenuProps) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const meta = useTableMeta(tableId);
  const me = useMe(meta.data?.workspaceId);
  const access = useMyAccess(tableId);
  const views = useViews(tableId);
  const userState = useUserState(tableId);
  const [dialog, setDialog] = React.useState<Dialogs | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [failedSave, setFailedSave] = React.useState(false);
  const trigger = React.useRef<HTMLButtonElement>(null);
  /** The dialogs are opened from the menu and have no trigger of their own: without this, closing one drops focus on the page body. */
  const returnFocus = (e: Event) => {
    e.preventDefault();
    trigger.current?.focus();
  };

  const list = React.useMemo(() => views.data ?? [], [views.data]);
  const current = list.find((v) => v.id === state.viewId) ?? null;
  // What the viewer can use of a view: a clause on a column they cannot see is not part of what they compare to or save over.
  const usable = React.useMemo(() => {
    if (!current || !meta.data || !access.data) return null;
    const cols = meta.data.columns;
    const eff = effectiveState(stateOfView(current), cols, access.data);
    return { ...current, filters: eff.state.filters, sorts: eff.state.sorts, sort: eff.state.sorts[0] ?? null, search: eff.state.search, groupBy: eff.state.groupBy };
  }, [current, meta.data, access.data]);
  const dirty = !!current && isDirty(state, usable ?? current);
  const canShare = !!me.data?.permissions.includes("manage_modules");
  const canEdit = (v: ViewDTO) => (v.scope === "shared" ? canShare : v.ownerId === me.data?.userId);
  const mine = list.filter((v) => v.scope === "personal");
  const shared = list.filter((v) => v.scope === "shared");
  /** The layout a saved view captures: the caller's own, else the view's. */
  const layoutFor = (v?: ViewDTO) => {
    const own = withPendingSaves(queryClient, tableId, userState.data ?? null)?.columns ?? [];
    return own.length ? own : (v?.columns ?? []);
  };

  const bodyOf = bodyOfView;
  /** Puts a changed view into the cached list (a default flag moves, so the other views are refetched). */
  const remember = (next: ViewDTO) => {
    queryClient.setQueryData<ViewDTO[]>(tk.views(tableId), (old) => (old ?? []).some((v) => v.id === next.id) ? (old ?? []).map((v) => (v.id === next.id ? next : v)) : [...(old ?? []), next]);
    void queryClient.invalidateQueries({ queryKey: tk.views(tableId) });
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setFailedSave(false);
    try {
      await work();
      setDialog(null);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const create = (name: string, scope: "personal" | "shared", isDefault: boolean) =>
    run(async () => {
      const created = await platform.post<ViewDTO>(`/v1/tables/${tableId}/views`, {
        name,
        scope,
        isDefault,
        filters: state.filters,
        ...sortFields(state.sorts),
        search: state.search,
        columns: layoutFor(),
        groupBy: state.groupBy,
      } satisfies SaveViewRequest);
      remember(created);
      onSelect(created);
    });
  const saveChanges = (v: ViewDTO) =>
    run(async () => {
      setFailedSave(false);
      try {
        const next = await platform.patch<ViewDTO>(`/v1/views/${v.id}`, bodyOf(v, {
            filters: state.filters,
            ...sortFields(state.sorts),
            search: state.search,
            groupBy: state.groupBy,
            columns: layoutFor(v),
          }),
        );
        remember(next);
        onSelect(next);
      } catch (err) {
        // the caller can offer "Save as new view" instead
        setFailedSave(true);
        throw err;
      }
    });
  const patch = (v: ViewDTO, over: Partial<SaveViewRequest>) =>
    run(async () => {
      remember(await platform.patch<ViewDTO>(`/v1/views/${v.id}`, bodyOf(v, over)));
    });
  const remove = (v: ViewDTO) =>
    run(async () => {
      await platform.del(`/v1/views/${v.id}`);
      queryClient.setQueryData<ViewDTO[]>(tk.views(tableId), (old) => (old ?? []).filter((x) => x.id !== v.id));
      void queryClient.invalidateQueries({ queryKey: tk.views(tableId) });
      if (v.id === state.viewId) onSelect(null);
    });

  const open = (d: Dialogs) => {
    setError(null);
    setFailedSave(false);
    setDialog(d);
  };
  const row = (v: ViewDTO) => (
    <DropdownMenuRadioItem key={v.id} value={v.id}>
      <span className="truncate">{v.name}</span>
      {v.isDefault && <StarIcon className="ml-auto size-3 fill-current" aria-label="Default view" />}
    </DropdownMenuRadioItem>
  );

  return (
    <>
      {/* a long view name truncates instead of pushing the Unsaved mark off a phone screen. The trigger keeps a floor (80 px: a short name whole and the chevron) and the group a floor of the trigger alone (nothing unsaved) or trigger + gap + mark, so the header's title crumb, not this group, gives up the missing width at any title length. Below 360 px the mark is a dot (the word stays for screen readers). */}
      <div className={cn("flex min-w-20 items-center gap-1 sm:gap-2", dirty && "min-w-[6.75rem] min-[360px]:min-w-[9.5rem]")}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={trigger} type="button" variant="outline" size="sm" data-testid="views-menu" title={current?.name} className="min-w-20 shrink">
              <span className="min-w-0 max-w-40 truncate">{current ? current.name : "Views"}</span>
              <ChevronDownIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuRadioGroup
              value={current?.id ?? ""}
              onValueChange={(id) => {
                const v = list.find((x) => x.id === id);
                if (v) onSelect(v);
              }}
            >
              <DropdownMenuLabel>My views</DropdownMenuLabel>
              {mine.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">None yet</p>}
              {mine.map(row)}
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Shared views</DropdownMenuLabel>
              {shared.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">None yet</p>}
              {shared.map(row)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            {current && <DropdownMenuItem onSelect={() => onSelect(null)}>All rows (no view)</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => open({ kind: "save" })}>Save as new view…</DropdownMenuItem>
            {current && canEdit(current) && (
              <>
                {dirty && <DropdownMenuItem onSelect={() => void saveChanges(current)}>Save changes</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => open({ kind: "rename", view: current })}>Rename…</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void patch(current, { isDefault: !current.isDefault })}>
                  {current.isDefault ? "Remove as default" : "Set as default"}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => open({ kind: "delete", view: current })}>
                  Delete…
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {dirty && (
          <Badge variant="secondary" className="shrink-0 max-[359px]:px-1.5">
            <span className="max-[359px]:sr-only">Unsaved</span>
            <span aria-hidden className="size-1.5 rounded-full bg-current min-[360px]:hidden" />
          </Badge>
        )}
        {showSpeedUpHint({ canSpeedUp, scope: current?.scope ?? null, sortKeys: state.sorts.length }) && (
          <span role="note" className="text-xs text-muted-foreground">
            {SPEED_UP_HINT}
          </span>
        )}
        {error && dialog === null && (
          <span role="alert" className="flex items-center gap-1 text-xs text-destructive">
            {error}
            {failedSave && (
              <button type="button" className="rounded-sm px-1 underline hover:bg-accent" onClick={() => open({ kind: "save" })}>
                Save as new view
              </button>
            )}
            <button type="button" aria-label="Dismiss error" className="rounded-sm px-1 hover:bg-accent" onClick={() => { setError(null); setFailedSave(false); }}>
              ×
            </button>
          </span>
        )}
      </div>

      <Dialog open={dialog !== null} onOpenChange={(o) => !o && !busy && setDialog(null)}>
        {dialog?.kind === "save" && <SaveDialog canShare={canShare} busy={busy} error={error} onSave={create} onCloseFocus={returnFocus} />}
        {dialog?.kind === "rename" && (
          <NameDialog title="Rename view" initial={dialog.view.name} busy={busy} error={error} onSave={(name) => void patch(dialog.view, { name })} onCloseFocus={returnFocus} />
        )}
        {dialog?.kind === "delete" && (
          <DialogContent aria-describedby={undefined} onCloseAutoFocus={returnFocus}>
            <DialogHeader>
              <DialogTitle>Delete view</DialogTitle>
              <DialogDescription>Delete “{dialog.view.name}”? This cannot be undone.</DialogDescription>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove(dialog.view)}>
                Delete view
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function NameDialog({ title, initial, busy, error, onSave, onCloseFocus }: { title: string; initial: string; busy: boolean; error: string | null; onSave(name: string): void; onCloseFocus(e: Event): void }) {
  const [name, setName] = React.useState(initial);
  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseFocus}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave(name.trim());
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <label className="block space-y-1 text-sm">
          <span>View name</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" disabled={busy || !name.trim()}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function SaveDialog({ canShare, busy, error, onSave, onCloseFocus }: { canShare: boolean; busy: boolean; error: string | null; onSave(name: string, scope: "personal" | "shared", isDefault: boolean): void; onCloseFocus(e: Event): void }) {
  const [name, setName] = React.useState("");
  const [scope, setScope] = React.useState<"personal" | "shared">("personal");
  const [isDefault, setIsDefault] = React.useState(false);
  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseFocus}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave(name.trim(), scope, isDefault);
        }}
      >
        <DialogHeader>
          <DialogTitle>Save as new view</DialogTitle>
        </DialogHeader>
        <label className="block space-y-1 text-sm">
          <span>View name</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <fieldset className="space-y-1 text-sm">
          <legend className="mb-1">Who can use it</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name="view-scope" checked={scope === "personal"} onChange={() => setScope("personal")} />
            Personal
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="view-scope" checked={scope === "shared"} disabled={!canShare} onChange={() => setScope("shared")} />
            Shared
            {!canShare && <span className="text-xs text-muted-foreground">(needs permission to manage modules)</span>}
          </label>
        </fieldset>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
          Set as default
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" disabled={busy || !name.trim()}>
            Save view
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
