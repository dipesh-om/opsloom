"use client";

import * as React from "react";
import { EyeIcon } from "lucide-react";
import type { ExplainResult } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { useMembers, useTableMeta } from "./use-table-query";
import { useRoles, type UseViewAs } from "./use-view-as";
import { disabledActions, hiddenColumnKeys, whyBecause } from "./view-as";

// Focus follows the choice: to the banner after picking a subject, back to the button after Exit.
let focus: "banner" | "button" | null = null;

/** "View as" button with the roles and members to pick from. Nothing for a caller without `manage_access`, nothing while a subject is active. */
export function ViewAsControl({ view }: { view: UseViewAs }) {
  const [open, setOpen] = React.useState(false);
  const active = view.allowed && !view.target;
  const roles = useRoles(view.workspaceId, active && open);
  const members = useMembers(active && open ? view.workspaceId : undefined);
  const button = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (active && focus === "button") {
      focus = null;
      button.current?.focus();
    }
  }, [active]);
  if (!active) return null;
  const pick = (t: Parameters<UseViewAs["start"]>[0]) => {
    focus = "banner";
    view.start(t);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button ref={button} variant="outline" size="sm" className="pointer-coarse:min-w-11">
          <EyeIcon /> <span className="max-sm:sr-only">View as</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-96 overflow-y-auto p-2" aria-label="View as">
        <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Roles</p>
        {(roles.data ?? []).map((r) => (
          <Button key={r.key} variant="ghost" size="sm" className="w-full justify-start" onClick={() => pick({ kind: "role", key: r.key, name: r.name })}>
            {r.name}
          </Button>
        ))}
        <p className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">Members</p>
        {(members.data ?? []).filter((m) => m.status === "active").map((m) => (
          <Button key={m.userId} variant="ghost" size="sm" className="w-full justify-start" onClick={() => pick({ kind: "user", id: m.userId, name: m.fullName || m.email })}>
            {m.fullName || m.email}
          </Button>
        ))}
        {(roles.isPending || members.isPending) && <p className="px-2 py-1 text-xs text-muted-foreground">Loading…</p>}
        {roles.isError && <p role="alert" className="px-2 py-1 text-xs text-destructive">The roles could not be loaded.</p>}
        {members.isError && <p role="alert" className="px-2 py-1 text-xs text-destructive">The members could not be loaded.</p>}
      </PopoverContent>
    </Popover>
  );
}

/** "Why?": the reasons behind one hidden column or disabled action. */
function Why({ label, because }: { label: string; because: string[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="link" size="xs" aria-label={`Why? ${label}`}>
          Why?
        </Button>
      </PopoverTrigger>
      <PopoverContent className="text-sm" data-testid="why-popover" aria-label={`Why? ${label}`}>
        {because.length > 0 ? because.map((b, i) => <p key={i}>{b}</p>) : <p className="text-muted-foreground">No reason was recorded.</p>}
      </PopoverContent>
    </Popover>
  );
}

const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The banner "Viewing as <name> · Exit" and, behind "What changes", each hidden column and disabled action with its "Why?". */
export function ViewAsBanner({ tableId, view }: { tableId: string; view: UseViewAs }) {
  const meta = useTableMeta(tableId);
  const region = React.useRef<HTMLElement>(null);
  const shown = !!view.target;
  React.useEffect(() => {
    if (shown && focus === "banner") {
      focus = null;
      region.current?.focus();
    }
  }, [shown]);
  if (!view.target) return null;
  const access = view.explained;
  const columns = meta.data?.columns.filter((c) => c.deletedAt === null) ?? [];
  const hidden = access ? hiddenColumnKeys(access).flatMap((k) => columns.filter((c) => c.key === k)) : [];
  // The preview switches every write off; "Not allowed" lists only what the subject lacks, which have reasons
  const lacking = access ? disabledActions(access) : [];
  const reasons: ExplainResult["reasons"] = view.reasons;
  return (
    <>
    <section ref={region} tabIndex={-1} aria-label={`Viewing as ${view.target.name}`} data-testid="view-as-banner" className="flex flex-wrap items-center gap-2 border-b bg-warning-subtle px-3 py-1.5 text-sm text-warning-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <EyeIcon className="size-4" />
      <span>
        Viewing as <strong>{view.target.name}</strong>
      </span>
      <span aria-hidden>·</span>
      <Button variant="link" size="xs" onClick={() => { focus = "button"; view.exit(); }}>
        Exit
      </Button>
      <span className="text-xs text-muted-foreground">Read-only preview</span>
      {view.pending && <span className="text-xs text-muted-foreground">Loading their access…</span>}
      {view.access && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="xs" className="ml-auto">
              What changes
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-96 w-96 overflow-y-auto text-sm" data-testid="view-as-changes">
            <p className="mb-1 text-xs font-medium text-muted-foreground">Hidden columns</p>
            {hidden.length === 0 && <p className="text-muted-foreground">None</p>}
            {hidden.map((c) => (
              <div key={c.key} data-hidden-column={c.key} className="flex items-center justify-between gap-2">
                <span>{c.label}</span>
                <Why label={c.label} because={whyBecause(reasons, "column", c.key)} />
              </div>
            ))}
            <p className="mb-1 mt-3 text-xs font-medium text-muted-foreground">Not allowed</p>
            {lacking.length === 0 && <p className="text-muted-foreground">Nothing</p>}
            {lacking.map((a) => (
              <div key={a} data-disabled-action={a} className="flex items-center justify-between gap-2">
                <span>{title(a)}</span>
                <Why label={title(a)} because={whyBecause(reasons, "action", a)} />
              </div>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </section>
    {view.error && <p role="alert" data-testid="view-as-error" className="border-b px-3 py-2 text-sm text-destructive">Their access could not be loaded, so nothing is shown. Exit to go back to your own view.</p>}
    </>
  );
}
