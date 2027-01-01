"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { StateColumnLock, StateColumnLockInput, StateDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { asPlatformError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { useBuilder } from "./context";
import { createCopyCache } from "./fetch-copy";
import { useBoundTable, useWorkflowAccess } from "./data";
import { failText, isRefusal } from "./fail-text";
import { lockableColumns, locksGrid, locksSection, newestLocks, setLock, type LockLevel } from "./locks";
import { useRerender, useSaveChannel } from "./transition-inspector/use-serial-save";

const LEVEL_LABEL: Record<LockLevel, string> = { none: "Not locked", read: "Read only", hidden: "Hidden" };

/** A refusal (rule 7, unknown key or column) will fail again the same way; anything else (network, 5xx) may work on a retry. */
const canRetry = (e: unknown): boolean => !isRefusal(e) && asPlatformError(e)?.code !== "unknown_column";

/**
 * This state's column locks: while a run is in the state, a locked column is read-only or hidden for people editing
 * the row. Locks belong to the workflow (all versions) and the server checks `manage_access` only, so the section is
 * not rendered without it (and the lock list is not read). The whole workflow's locks are saved as one replacement list
 * (`PUT /v1/workflows/:id/state-locks`), so every edit builds on the newest list (the one being saved, else the
 * server's): locks of other states, and of columns the caller cannot see, are kept. A refused or failed save leaves
 * nothing pending and the list falls back to the server's locks with the reason shown. Status columns are never lockable.
 */
export function StateLocks({ state }: { state: StateDTO }) {
  const { can } = useWorkspace();
  const canManage = can("manage_access");
  const b = useBuilder();
  const workflowId = b.graph.workflow.id;
  const bound = b.graph.workflow.tableId !== null;
  const table = useBoundTable(b.graph.workflow.tableId);
  const access = useWorkflowAccess(workflowId, canManage);
  const platform = usePlatform();
  const queryClient = useQueryClient();
  // the server list is a new array after every fetch (even of unchanged data): the save channel tells a server copy by identity
  const [copies] = React.useState(() => createCopyCache<StateColumnLock[] | null>());
  const tried = React.useRef<StateColumnLockInput[] | null>(null);
  const { channel, snapshot } = useSaveChannel<StateColumnLockInput[]>(`locks:${workflowId}`, {
    save: async (list) => {
      if (!canManage) throw new Error("Changing column locks needs the Manage access permission.");
      tried.current = list;
      await platform.put(`/v1/workflows/${workflowId}/state-locks`, list);
      await queryClient.invalidateQueries({ queryKey: qk.workflowAccess(workflowId) });
    },
    onError: () => channel.discard(),
    delayMs: 0,
  });
  const rerender = useRerender();
  const columns = table.data?.columns ?? null;
  const mode = locksSection(canManage, bound, columns);
  if (mode === "hidden") return null;
  const heading = <h3 className={sectionTitleClass}>Locked columns</h3>;
  if (mode !== "ready") {
    return (
      <section className="space-y-1" data-testid="locks-grid">
        {heading}
        {mode === "unbound" ? (
          <p className="text-xs text-muted-foreground">Column locks apply to a workflow bound to a table.</p>
        ) : table.isError ? (
          <p role="alert" className="text-xs text-destructive">
            Could not load the table&apos;s columns: {failText(table.error)}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">Loading…</p>
        )}
      </section>
    );
  }
  const cols = lockableColumns(columns!);
  const serverLocks = copies(access.data, access.dataUpdatedAt, () => (access.data ? [...access.data.stateLocks] : null));
  const current = () => newestLocks(workflowId, channel, serverLocks);
  const grid = locksGrid([state], columns!, current());
  return (
    <section className="space-y-2" data-testid="locks-grid">
      <div>
        {heading}
        <p className="text-xs text-muted-foreground">While a run is in this state, a locked column is read-only or hidden for people editing the row. Applies to every version.</p>
      </div>
      {access.isPending ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : access.isError ? (
        <p role="alert" className="text-xs text-destructive">
          Could not load the locks: {failText(access.error)}
        </p>
      ) : cols.length === 0 ? (
        <p className="text-xs text-muted-foreground">This table has no columns to lock.</p>
      ) : (
        <ul className="space-y-1.5">
          {cols.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-sm">{c.label}</span>
              <Select value={grid[state.key]?.[c.id] ?? "none"} onValueChange={(v) => {
                  channel.push(setLock(current(), state.key, c.id, v as LockLevel), serverLocks);
                  rerender();
                }}>
                <SelectTrigger size="sm" className="h-7 w-32 text-xs" aria-label={`Lock for ${c.label} in ${state.name}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(LEVEL_LABEL) as LockLevel[]).map((l) => (
                    <SelectItem key={l} value={l}>
                      {LEVEL_LABEL[l]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </li>
          ))}
        </ul>
      )}
      {snapshot.status === "error" ? (
        <p role="alert" data-testid="locks-error" className="text-xs text-destructive">
          Not saved: {failText(snapshot.error)}. The list went back to the last saved locks.
          {canRetry(snapshot.error) && (
            <Button size="xs" variant="outline" className="ml-2" onClick={() => {
                if (!tried.current) return;
                channel.push(tried.current);
                rerender();
              }}>
              Retry
            </Button>
          )}
        </p>
      ) : (
        <p data-testid="locks-status" className="text-xs text-muted-foreground">
          {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
        </p>
      )}
    </section>
  );
}
