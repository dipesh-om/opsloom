"use client";

// Settings > Audit log: workspace changes, newest first, paged by cursor. Filter by action, actor and target id.
// Everything in an entry (targets, data) is rendered as React text.
import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ScrollTextIcon } from "lucide-react";
import type { AuditEntryDTO, Page } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { TruncatedText } from "@wb/ui/blocks/truncated-text";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { AuditExportDialog } from "@wb/core/audit-export-dialog";
import { RelTime } from "@/components/runs/rel-time";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { NoAccess, SettingsTabs } from "./shared";
import { useMembers } from "@wb/core/table-grid/use-table-query";

const ALL = "__all__";
// A trailing dot is a prefix match on the server; anything else is an exact action.
const ACTIONS: { value: string; label: string }[] = [
  { value: ALL, label: "All actions" },
  { value: "role.", label: "Roles (all)" },
  { value: "role.upsert", label: "role.upsert" },
  { value: "role.delete", label: "role.delete" },
  { value: "attribute.", label: "Attributes (all)" },
  { value: "attribute.upsert", label: "attribute.upsert" },
  { value: "attribute.delete", label: "attribute.delete" },
  { value: "member.", label: "Members (all)" },
  { value: "invitation.", label: "Invitations (all)" },
  { value: "access.", label: "Access (all)" },
  { value: "workspace.", label: "Workspace (all)" },
  { value: "table.", label: "Tables (all)" },
  { value: "column.", label: "Columns (all)" },
  { value: "module.", label: "Modules (all)" },
  { value: "denied.", label: "Refused attempts (all)" },
];
const AREA_STYLE: Record<string, string> = {
  invitation: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  member: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  role: "bg-warning-subtle text-warning-foreground",
  attribute: "bg-warning-subtle text-warning-foreground",
  access: "bg-success-subtle text-success-foreground",
  denied: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
};

function summary(data: Record<string, unknown>): string {
  return Object.entries(data)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");
}

export function AuditPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const allowed = can("view_audit");
  const [action, setAction] = React.useState(ALL);
  const [actor, setActor] = React.useState(ALL);
  const [targetText, setTargetText] = React.useState("");
  const [target, setTarget] = React.useState("");
  const [actorText, setActorText] = React.useState("");
  const [actorDebounced, setActorDebounced] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setActorDebounced(actorText), 350);
    return () => clearTimeout(t);
  }, [actorText]);

  // The member list needs manage_members; without it the actor is a typed id.
  const canListMembers = can("manage_members");
  const members = useMembers(wsId, { enabled: allowed && canListMembers });
  const nameOf = new Map((members.data ?? []).map((m) => [m.userId, m.fullName || m.email]));

  const filter = { action: action === ALL ? undefined : action, actor: canListMembers ? (actor === ALL ? undefined : actor) : actorDebounced.trim() || undefined, target: target.trim() || undefined };
  const log = useInfiniteQuery({
    queryKey: qk.audit(wsId, filter),
    enabled: allowed,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<AuditEntryDTO>>(`/v1/workspaces/${wsId}/audit`, { ...filter, before: pageParam, limit: 50 }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const crumbs = [{ label: "Settings", href: `${base}/settings/audit` }, { label: "Audit log" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="the audit log" needs="View audit log" />
      </>
    );
  }
  const rows = log.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader crumbs={crumbs} />
      <SettingsTabs />
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Select value={action} onValueChange={setAction}>
          <SelectTrigger size="sm" className="w-48 text-xs" aria-label="Filter by action">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ACTIONS.map((a) => (
              <SelectItem key={a.value} value={a.value}>
                {a.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {canListMembers ? (
          <Select value={actor} onValueChange={setActor}>
            <SelectTrigger size="sm" className="w-48 text-xs" aria-label="Filter by actor">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Everyone</SelectItem>
              {(members.data ?? []).map((m) => (
                <SelectItem key={m.userId} value={m.userId}>
                  {m.fullName || m.email}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input value={actorText} onChange={(e) => setActorText(e.target.value)} placeholder="Actor id" aria-label="Filter by actor" className="h-7 w-56 font-mono text-xs md:text-xs" />
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTarget(targetText);
          }}
        >
          <Input value={targetText} onChange={(e) => setTargetText(e.target.value)} onBlur={() => setTarget(targetText)} placeholder="Target id" aria-label="Filter by target" className="h-7 w-56 font-mono text-xs md:text-xs" />
        </form>
        {can("export_data") && (
          <div className="ml-auto">
            <AuditExportDialog path={`/v1/workspaces/${wsId}/audit/export`} filters={filter} fallbackName="workspace-audit" />
          </div>
        )}
      </div>
      {log.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : log.isError ? (
        <EmptyState icon={<ScrollTextIcon />} title="Couldn't load the audit log" description={describeError(log.error).title} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<ScrollTextIcon />} title="Nothing logged" description="Member, role, access and workspace changes show up here." />
      ) : (
        <>
          <Table fixed scrollShadow className="w-full" containerProps={{ className: "shrink-0", role: "region", tabIndex: 0, "aria-label": "Audit log" }} data-testid="audit-table">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-20 pl-4">When</TableHead>
                <TableHead className="w-28">Actor</TableHead>
                <TableHead className="w-52">Action</TableHead>
                <TableHead className="w-44">Target</TableHead>
                <TableHead>Data</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const text = summary(r.data);
                return (
                  <TableRow key={r.id} data-testid="audit-row" data-action={r.action}>
                    <TableCell className="py-1.5 pl-4 text-xs text-muted-foreground" suppressHydrationWarning>
                      <RelTime iso={r.createdAt} />
                    </TableCell>
                    <TableCell className="truncate py-1.5" data-testid="audit-actor">
                      {r.actorId ? (nameOf.get(r.actorId) ?? <span className="font-mono text-xs text-muted-foreground" title={r.actorId}>{r.actorId.slice(0, 8)}</span>) : <span className="text-xs text-muted-foreground">System</span>}
                    </TableCell>
                    <TableCell className="py-1.5">
                      <Badge variant="outline" className={`border-transparent font-mono text-[11px] font-normal ${AREA_STYLE[r.action.split(".")[0]] ?? "bg-muted"}`}>
                        {r.action}
                      </Badge>
                    </TableCell>
                    <TableCell className="py-1.5 text-xs whitespace-normal break-words">
                      <span title={`${r.targetType} ${r.targetId ?? ""}`.trim()}>
                        <span className="text-muted-foreground">{r.targetType}</span> <span className="font-mono">{r.targetId && r.targetId.length > 24 ? `${r.targetId.slice(0, 8)}…` : r.targetId}</span>
                      </span>
                    </TableCell>
                    <TableCell className="max-w-0 overflow-hidden py-1.5">
                      {text ? (
                        <Popover>
                          <PopoverTrigger asChild>
                            <button type="button" className="block w-full min-w-0 max-w-full overflow-hidden text-left font-mono text-[11px] text-muted-foreground hover:text-foreground">
                              <TruncatedText focusable={false}>{text}</TruncatedText>
                            </button>
                          </PopoverTrigger>
                          <PopoverContent align="start" className="w-96 p-2">
                            <pre className="max-h-72 overflow-auto rounded-sm bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap">{JSON.stringify(r.data, null, 2)}</pre>
                          </PopoverContent>
                        </Popover>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {log.hasNextPage && (
            <div className="flex justify-center px-3 pt-3 pb-10">
              <Button variant="outline" size="sm" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
                Load older entries
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}
