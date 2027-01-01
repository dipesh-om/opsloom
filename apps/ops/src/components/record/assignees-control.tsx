"use client";

import * as React from "react";
import { ChevronsUpDownIcon } from "lucide-react";
import type { AssigneeDTO, ColumnDTO, SetAssigneesRequest } from "@wb/types";
import { collabErrorMessage, createLatestSaver } from "@wb/core/record/collab";
import { usePlatform } from "@wb/core/platform/react";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { UserAvatar } from "@wb/ui/blocks/user-avatar";
import { useInvalidateRow, useMembers } from "./collab-data";

/**
 * The row's assignees plus one picker per status column (`PUT …/assignees` with `statusColumnId`). Pickers list active
 * members only; the change is sent when a checkbox toggles, so there is no separate save step.
 */
export function AssigneesControl({
  tableId,
  rowId,
  assignees,
  statusColumns,
  canAssign,
}: {
  tableId: string;
  rowId: string;
  assignees: AssigneeDTO[];
  statusColumns: Pick<ColumnDTO, "id" | "label">[];
  canAssign: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" role="group" aria-label="Assignees">
      <AssigneePicker tableId={tableId} rowId={rowId} label="Assignees" statusColumnId={null} assignees={assignees} canAssign={canAssign} />
      {statusColumns.map((c) => (
        <AssigneePicker key={c.id} tableId={tableId} rowId={rowId} label={c.label} statusColumnId={c.id} assignees={assignees} canAssign={canAssign} />
      ))}
    </div>
  );
}

function AssigneePicker({
  tableId,
  rowId,
  label,
  statusColumnId,
  assignees,
  canAssign,
}: {
  tableId: string;
  rowId: string;
  label: string;
  statusColumnId: string | null;
  assignees: AssigneeDTO[];
  canAssign: boolean;
}) {
  const platform = usePlatform();
  const invalidate = useInvalidateRow(tableId, rowId);
  const { active, nameOf } = useMembers();
  const [error, setError] = React.useState<string | null>(null);
  const saved = React.useMemo(() => assignees.filter((a) => a.statusColumnId === statusColumnId).map((a) => a.userId), [assignees, statusColumnId]);
  // Optimistic selection while the PUT is in flight, so a checkbox reflects the click at once (and reverts on error).
  const [pending, setPending] = React.useState<string[] | null>(null);
  const current = pending ?? saved;
  // Full-replace PUTs are serialized: while one is in flight only the latest desired list is kept and sent after it, so
  // the server ends on the last selection and `pending` is cleared only when nothing more is queued.
  const save = React.useMemo(() => {
    // The list last sent: a toggle that arrives while the post-save refetch runs must keep `pending`.
    const last: { sent: string[] | null } = { sent: null };
    return createLatestSaver<string[]>(
      (userIds) => {
        last.sent = userIds;
        const body: SetAssigneesRequest = { userIds, ...(statusColumnId ? { statusColumnId } : {}) };
        return platform.put<AssigneeDTO[]>(`/v1/tables/${tableId}/rows/${rowId}/assignees`, body);
      },
      {
        // the alert below says what failed; the polite "Assigned to …" that was queued with the click must not contradict it
        onError: (err) => {
          setAnnouncement("");
          setError(collabErrorMessage(err));
        },
        onSettled: async (queued) => {
          await invalidate();
          if (!queued) setPending((p) => (p === last.sent ? null : p));
        },
      },
    );
  }, [platform, tableId, rowId, statusColumnId, invalidate]);
  // A change is otherwise silent (the checkbox itself says nothing about the save): say it, politely.
  const [announcement, setAnnouncement] = React.useState("");
  const [query, setQuery] = React.useState("");
  const toggle = (userId: string) => {
    const next = current.includes(userId) ? current.filter((u) => u !== userId) : [...current, userId];
    setAnnouncement(current.includes(userId) ? `Unassigned ${nameOf(userId)}` : `Assigned to ${nameOf(userId)}`);
    setError(null);
    setPending(next);
    save(next);
  };
  const names = current.map((u) => nameOf(u));
  const q = query.trim().toLowerCase();
  const shown = q ? active.filter((m) => `${m.fullName} ${m.email}`.toLowerCase().includes(q)) : active;
  return (
    <div className="flex items-center gap-2 text-sm" data-testid={statusColumnId ? "assignees-status" : "assignees-row"}>
      <span className="text-muted-foreground">{label}</span>
      <Popover onOpenChange={(o) => !o && setQuery("")}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm" disabled={!canAssign} aria-label={`${label}: ${names.length ? names.join(", ") : "nobody"}. Change`}>
            {current.length === 0 ? <span className="text-muted-foreground">Unassigned</span> : <span className="max-w-48 truncate">{names.join(", ")}</span>}
            <ChevronsUpDownIcon className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-1">
          {active.length > 6 && <Input type="search" aria-label={`Search ${label} members`} placeholder="Search people" className="mb-1" value={query} onChange={(e) => setQuery(e.target.value)} />}
          {q && shown.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">No one matches</p>}
          <ul aria-label={`Assign ${label}`} className="max-h-64 overflow-auto">
            {shown.map((m) => {
              const id = `assign-${statusColumnId ?? "row"}-${m.userId}`;
              return (
                <li key={m.userId}>
                  <label htmlFor={id} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent pointer-coarse:min-h-11">
                    <input id={id} type="checkbox" checked={current.includes(m.userId)} onChange={() => toggle(m.userId)} />
                    <UserAvatar user={{ id: m.userId, full_name: m.fullName, avatar_url: m.avatarUrl }} size={18} />
                    <span className="truncate">{m.fullName || m.email}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </Popover>
      <span role="status" className="sr-only">{announcement}</span>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
