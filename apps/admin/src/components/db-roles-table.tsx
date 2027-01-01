"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  DbRoleActionResultDTOSchema,
  WorkspaceDbRoleDetailDTOSchema,
  WorkspaceDbRoleHealthDTOSchema,
  type PlatformMeDTO,
  type WorkspaceDbRoleHealthDTO,
} from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { usePagedList } from "@/lib/paged";
import {
  DB_ROLE_FILTERS,
  DB_ROLE_FILTER_LABEL,
  DB_ROLE_STATUS_LABEL,
  canManageDbRoles,
  dbRoleActions,
  dbRoleFilterToQuery,
  isAuthStop,
  dbRoleTone,
  problemText,
  summarizeCheckAll,
  type CheckAllOutcome,
  type DbRoleAction,
  type DbRoleFilter,
} from "@/lib/db-roles";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

type Open =
  | { kind: "action"; action: DbRoleAction; row: WorkspaceDbRoleHealthDTO }
  | { kind: "check-all" }
  | { kind: "detail"; row: WorkspaceDbRoleHealthDTO };

const ACTION_COPY: Record<DbRoleAction, { title: string; description: string; label: string; done: string }> = {
  check: { title: "Check role", description: "Reads the database catalog and stores the verdict. No grant changes.", label: "Check", done: "checked" },
  resync: {
    title: "Resync role",
    description: "Grants the privileges the role should have and revokes the stray ones. Data is not touched.",
    label: "Resync",
    done: "resynced",
  },
  recreate: {
    title: "Recreate role",
    description: "Creates the missing database role, then resyncs its grants. Type the role name to confirm.",
    label: "Recreate role",
    done: "recreated",
  },
};

/** Per-workspace database roles with their last stored verdict. Check, resync and recreate need `manage_db_roles` and a reason. */
export function DbRolesTable({ me }: { me: PlatformMeDTO }) {
  const client = usePlatform();
  const router = useRouter();
  const qc = useQueryClient();
  const canManage = canManageDbRoles(me);
  const [filter, setFilter] = React.useState<DbRoleFilter>("all");
  const [dialog, setDialog] = React.useState<Open | null>(null);
  // a Check listed loop is posting: the dialog cannot be closed and a second loop cannot start (the ref guards the loop, the state the dialog)
  const runningRef = React.useRef(false);
  const [running, setRunning] = React.useState(false);
  // the last opened action, kept so the dialog's text does not blank while it fades out
  const [lastAct, setLastAct] = React.useState<Extract<Open, { kind: "action" }> | null>(null);
  const list = usePagedList("/v1/platform/db-roles", dbRoleFilterToQuery(filter), WorkspaceDbRoleHealthDTOSchema);

  const refresh = async () => {
    await qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[1] === "string" && q.queryKey[1].startsWith("/v1/platform/db-roles") });
    router.refresh();
  };

  async function checkAll(reason: string) {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    const rows = [...list.items];
    const outcomes: CheckAllOutcome[] = [];
    try {
      for (const r of rows) {
        try {
          const res = DbRoleActionResultDTOSchema.parse(await client.post(`/v1/platform/db-roles/${r.workspaceId}/check`, { reason }));
          outcomes.push({ slug: r.workspaceSlug, status: res.health.status });
        } catch (e) {
          outcomes.push({ slug: r.workspaceSlug, error: errorMessage(e) });
          if (isAuthStop(e)) break; // the session is gone or the permission was revoked: the rest would fail (and be audited as denied)
        }
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
    const s = summarizeCheckAll(outcomes, rows.length);
    const text = `Checked ${s.checked}: ${s.healthy} healthy, ${s.unhealthy} not healthy.${s.notRun ? ` Stopped early: ${s.notRun} not checked.` : ""}`;
    if (s.failed.length) toast.error(`${text} ${s.failed.length} could not be checked (${s.failed.map((f) => f.slug).join(", ")}): ${s.failed[0]!.error}`);
    else toast.success(text);
    await refresh();
  }

  const liveAct = dialog?.kind === "action" ? dialog : null;
  const act = liveAct ?? lastAct;
  const closeUnlessRunning = (o: boolean) => {
    if (!o && !running) setDialog(null);
  };
  return (
    <div className="grid gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="w-64">
          <Field label="Show" htmlFor="db-roles-filter">
            <Select value={filter} onValueChange={(v) => setFilter(v as DbRoleFilter)}>
              <SelectTrigger id="db-roles-filter" className="w-full pointer-coarse:min-h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DB_ROLE_FILTERS.map((f) => (
                  <SelectItem key={f} value={f}>
                    {DB_ROLE_FILTER_LABEL[f]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        {canManage && (
          <Button variant="outline" onClick={() => setDialog({ kind: "check-all" })} disabled={list.items.length === 0}>
            Check listed ({list.items.length})
          </Button>
        )}
      </div>
      {list.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p> : null}
      {list.loading ? (
        <p role="status" className="text-sm text-muted-foreground">Loading roles…</p>
      ) : list.error ? null : list.items.length === 0 ? (
        <EmptyState title="No database roles" description="No workspace matches this filter." />
      ) : (
        <Table scrollShadow aria-label="Workspace database roles" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Workspace database roles, scrollable" }}>
          <TableHeader>
            <TableRow>
              <TableHead>Workspace</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Tables</TableHead>
              <TableHead className="text-right">Problems</TableHead>
              <TableHead>Checked</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.items.map((r) => (
              <TableRow key={r.workspaceId} data-testid={`dbrole-${r.workspaceSlug}`}>
                <TableCell className="font-mono text-xs">{r.workspaceSlug}</TableCell>
                <TableCell className="max-w-48 truncate font-mono text-xs" title={r.roleName}>{r.roleName}</TableCell>
                <TableCell>
                  <StatusBadge tone={dbRoleTone(r.status)} data-status={r.status}>
                    {DB_ROLE_STATUS_LABEL[r.status]}
                  </StatusBadge>
                </TableCell>
                <TableCell className="text-right tabular-nums">{r.tableCount}</TableCell>
                <TableCell className="text-right tabular-nums">{r.problems.length}</TableCell>
                <TableCell>{formatDateTime(r.checkedAt)}</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" aria-label={`Details of ${r.workspaceSlug}`} onClick={() => setDialog({ kind: "detail", row: r })}>
                    Details
                  </Button>
                  {canManage &&
                    dbRoleActions(r.status).map((a) => (
                      <Button key={a} variant="ghost" size="sm" aria-label={`${ACTION_COPY[a].label} ${r.workspaceSlug}`} onClick={() => {
                          const next = { kind: "action" as const, action: a, row: r };
                          setLastAct(next);
                          setDialog(next);
                        }}>
                        {ACTION_COPY[a].label}
                      </Button>
                    ))}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {list.hasMore && (
        <div>
          <Button variant="outline" size="sm" onClick={list.loadMore} disabled={list.loadingMore}>
            {list.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}

      <ReasonConfirmDialog
        open={liveAct !== null}
        onOpenChange={closeUnlessRunning}
        title={act ? `${ACTION_COPY[act.action].title}: ${act.row.workspaceSlug}` : ""}
        description={act ? ACTION_COPY[act.action].description : undefined}
        confirmLabel={act ? ACTION_COPY[act.action].label : "Confirm"}
        destructive={act?.action === "recreate"}
        requiredText={act?.action === "recreate" ? act.row.roleName : undefined}
        onConfirm={async ({ reason }) => {
          if (!act) return;
          const path = `/v1/platform/db-roles/${act.row.workspaceId}/${act.action === "recreate" ? "recreate-role" : act.action}`;
          const body = act.action === "recreate" ? { reason, confirmRole: act.row.roleName } : { reason };
          const res = DbRoleActionResultDTOSchema.parse(await client.post(path, body));
          const n = res.changed.length;
          toast.success(
            `${act.row.workspaceSlug} ${ACTION_COPY[act.action].done}: ${DB_ROLE_STATUS_LABEL[res.health.status].toLowerCase()}${act.action === "check" ? "" : `, ${n} change${n === 1 ? "" : "s"}`}`,
          );
          await refresh();
        }}
      />
      <ReasonConfirmDialog
        open={dialog?.kind === "check-all"}
        onOpenChange={closeUnlessRunning}
        title="Check listed roles"
        description={`Checks the ${list.items.length} roles in this list, one after another; it stops if your session ends or access is removed. Nothing is changed; each check is saved in the audit log.${list.hasMore ? " More roles exist than are loaded here: use Load more first to include them." : ""}`}
        confirmLabel="Check listed"
        onConfirm={async ({ reason }) => {
          await checkAll(reason);
          setDialog(null); // the form's own close runs with the busy closure and would be ignored
        }}
      />
      <DetailDialog row={dialog?.kind === "detail" ? dialog.row : null} onClose={() => setDialog(null)} />
    </div>
  );
}

function DetailDialog({ row, onClose }: { row: WorkspaceDbRoleHealthDTO | null; onClose: () => void }) {
  const client = usePlatform();
  const id = row?.workspaceId;
  const q = useQuery({
    queryKey: ["platform", `/v1/platform/db-roles/${id}`],
    enabled: !!id,
    queryFn: async () => WorkspaceDbRoleDetailDTOSchema.parse(await client.get<unknown>(`/v1/platform/db-roles/${id}`)),
  });
  const d = q.data;
  return (
    <Dialog open={row !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Database role: {row?.workspaceSlug}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            <span className="font-mono">{row?.roleName}</span> on schema <span className="font-mono">{row?.schemaName}</span>. Grants are read live from the database.
          </DialogDescription>
        </DialogHeader>
        {q.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(q.error)}</p> : null}
        {q.isPending && !q.error ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
        {d && (
          <div className="grid max-h-[70vh] gap-4 overflow-y-auto">
            <section aria-label="Problems" className="grid gap-1">
              <h3 className={sectionTitleClass}>Problems</h3>
              {d.problems.length === 0 ? (
                <p className="text-sm text-muted-foreground">None in the last check.</p>
              ) : (
                <ul className="list-disc pl-5 text-sm [overflow-wrap:anywhere]">
                  {d.problems.map((p, i) => (
                    <li key={i}>{problemText(p)}</li>
                  ))}
                </ul>
              )}
            </section>
            <section aria-label="Grants" className="grid gap-1">
              <h3 className={sectionTitleClass}>Grants per table</h3>
              {d.grants.length === 0 ? (
                <p className="text-sm text-muted-foreground">This workspace has no tables.</p>
              ) : (
                <Table scrollShadow aria-label="Grants per table" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Grants per table, scrollable" }}>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Table</TableHead>
                      <TableHead>Expected</TableHead>
                      <TableHead>Actual</TableHead>
                      <TableHead>Match</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.grants.map((g) => (
                      <TableRow key={g.table}>
                        <TableCell className="font-mono text-xs">{g.table}</TableCell>
                        <TableCell className="text-xs">{g.expected.join(", ") || "none"}</TableCell>
                        <TableCell className="text-xs">{g.actual.join(", ") || "none"}</TableCell>
                        <TableCell>{g.ok ? "Yes" : "No"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </section>
            <section aria-label="Recent role actions" className="grid gap-1">
              <h3 className={sectionTitleClass}>Recent role actions</h3>
              {d.recentAudit.length === 0 ? (
                <p className="text-sm text-muted-foreground">No actions yet.</p>
              ) : (
                <ul className="grid gap-1 text-sm">
                  {d.recentAudit.map((a) => (
                    <li key={a.id} className="[overflow-wrap:anywhere]">
                      <span className="font-mono text-xs">{a.action}</span> by {a.actorEmail ?? "system"}, {formatDateTime(a.createdAt)}
                      {a.reason ? `: ${a.reason}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
