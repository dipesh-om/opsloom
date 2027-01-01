"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronDownIcon, FileStackIcon, Loader2Icon, PlusIcon, UploadIcon, WorkflowIcon } from "lucide-react";
import type { CreateWorkflowRequest, ModuleDTO, WorkflowDTO, WorkflowSummaryDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { Button } from "@wb/ui/components/button";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import type { ToolbarItem } from "@wb/ui/blocks/toolbar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { BuilderList } from "../shell/builder-list";
import { countLabel, filterWorkflows, STATUS_LABEL, STATUS_TONE, workflowStatuses, type StatusFilter } from "../shell/list-model";
import { ImportWorkflowDialog } from "./import-dialog";
import { NewFromTemplateDialog } from "./template-dialogs";

/** Rows drawn at first; "Show more" adds another page, so a workspace with hundreds of workflows does not draw them all at once. */
export const WORKFLOWS_PAGE = 50;

const STATUS_CHOICES: { value: StatusFilter; label: string }[] = [
  { value: "any", label: "Any" },
  { value: "published", label: STATUS_LABEL.published },
  { value: "draft", label: STATUS_LABEL.draft },
  { value: "unpublished", label: STATUS_LABEL.unpublished },
];

function StatusFilterMenu({ value, onChange }: { value: StatusFilter; onChange: (v: StatusFilter) => void }) {
  const current = STATUS_CHOICES.find((c) => c.value === value)!;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline">
          {value === "any" ? "Status" : `Status: ${current.label}`}
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as StatusFilter)}>
          {STATUS_CHOICES.map((c) => (
            <DropdownMenuRadioItem key={c.value} value={c.value}>
              {c.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Every workflow of the workspace (member-readable), with its bound table and status column. */
export function WorkflowsList() {
  const platform = usePlatform();
  const { wsId, base, canEdit } = useWorkspace();
  const canCreate = canEdit("design_workflows");
  const [creating, setCreating] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [fromTemplate, setFromTemplate] = React.useState(false);

  const workflows = useQuery({ queryKey: qk.workflows(wsId), queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${wsId}/workflows`) });
  const list = React.useMemo(() => (workflows.data ?? []).filter((w) => !w.archivedAt), [workflows.data]);
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState<StatusFilter>("any");
  const matching = React.useMemo(() => filterWorkflows(list, q, status), [list, q, status]);
  const [shown, setShown] = React.useState(WORKFLOWS_PAGE);
  const visible = matching.slice(0, shown);

  // Table names come from the modules list (members read it too); the status column label rides on the workflow.
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), retry: false });
  const tableNames = new Map((modules.data ?? []).flatMap((m) => m.tables.map((t) => [t.id, t.name] as const)));

  const newButton = canCreate && (
    <Button size="sm" onClick={() => setCreating(true)}>
      <PlusIcon />
      New workflow
    </Button>
  );

  const actionItems: ToolbarItem[] = canCreate
    ? [
        {
          id: "import",
          priority: 3,
          label: "Import",
          icon: <UploadIcon />,
          onSelect: () => setImporting(true),
          content: (
            <Button size="sm" variant="outline" onClick={() => setImporting(true)} data-testid="import-workflow">
              <UploadIcon />
              Import
            </Button>
          ),
        },
        {
          id: "from-template",
          priority: 2,
          label: "From template",
          icon: <FileStackIcon />,
          onSelect: () => setFromTemplate(true),
          content: (
            <Button size="sm" variant="outline" onClick={() => setFromTemplate(true)} data-testid="new-from-template">
              <FileStackIcon />
              From template
            </Button>
          ),
        },
        { id: "new", priority: 1, label: "New workflow", content: newButton },
      ]
    : [];

  const filters: ToolbarItem[] = [{ id: "status", priority: 1, label: "Status", content: <StatusFilterMenu value={status} onChange={(v) => { setStatus(v); setShown(WORKFLOWS_PAGE); }} /> }];

  return (
    <>
      <BuilderList
        crumbs={[{ label: "Workflows" }]}
        actionItems={actionItems}
        search={{ value: q, onChange: (v) => { setQ(v); setShown(WORKFLOWS_PAGE); }, label: "Search workflows" }}
        filters={filters}
        count={workflows.data ? countLabel(matching.length, list.length, "workflow", "workflows") : ""}
      >
      <div className="p-4">
        {workflows.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : workflows.isError ? (
          <ErrorState title="Couldn&apos;t load workflows" description={describeError(workflows.error).title} onRetry={() => void workflows.refetch()} retrying={workflows.isRefetching} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<WorkflowIcon />}
            title="No workflows yet"
            description={canCreate ? "Create one, or add a workflow from a table's Workflows tab." : "Ask an admin to create one."}
            action={newButton}
          />
        ) : matching.length === 0 ? (
          <EmptyState icon={<WorkflowIcon />} title="No workflows match" description="Change the search or the status filter." />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Workflow</TableHead>
                  <TableHead className="px-3">Table</TableHead>
                  <TableHead className="px-3">Versions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((w) => (
                  <TableRow key={w.id} data-testid="workflow-row" className="h-9">
                    <TableCell className="max-w-[28rem] px-3 py-1.5">
                      <Link href={`${base}/workflows/${w.id}`} className="group flex min-w-0 items-center gap-2">
                        <span className="max-w-[16rem] shrink-0 truncate font-medium group-hover:text-primary">{w.name}</span>
                        <span className="truncate text-xs text-muted-foreground">{w.description || <code className="font-mono">{w.key}</code>}</span>
                      </Link>
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-xs text-muted-foreground">
                      {w.tableId ? (
                        <span>
                          {tableNames.get(w.tableId) ?? "Table"}
                          {w.statusColumnLabel && ` › ${w.statusColumnLabel}`}
                        </span>
                      ) : (
                        "Standalone"
                      )}
                    </TableCell>
                    <TableCell className="px-3 py-1.5">
                      <div className="flex gap-1">
                        {workflowStatuses(w).map((st) => (
                          <StatusBadge key={st} tone={STATUS_TONE[st]}>
                            {STATUS_LABEL[st]}
                          </StatusBadge>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {matching.length > WORKFLOWS_PAGE && (
              <div className="flex items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
                <span role="status" data-testid="workflows-shown">{visible.length < matching.length ? `Showing ${visible.length} of ${matching.length}` : `Showing all ${matching.length}`}</span>
                <Button type="button" size="sm" variant="outline" data-testid="workflows-more" disabled={visible.length >= matching.length} onClick={() => setShown((n) => n + WORKFLOWS_PAGE)}>
                  {visible.length < matching.length ? `Show ${Math.min(WORKFLOWS_PAGE, matching.length - visible.length)} more` : "All shown"}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
      </BuilderList>
      {canCreate && <CreateWorkflowDialog open={creating} onOpenChange={setCreating} />}
      {canCreate && <ImportWorkflowDialog open={importing} onOpenChange={setImporting} />}
      {canCreate && <NewFromTemplateDialog open={fromTemplate} onOpenChange={setFromTemplate} />}
    </>
  );
}

/** A standalone workflow (no table): starts as a draft v1 with Start → Done. Bound workflows are added from a table. */
export function CreateWorkflowDialog({ open, onOpenChange, onCloseAutoFocus }: { open: boolean; onOpenChange: (o: boolean) => void; onCloseAutoFocus?: (e: Event) => void }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const create = useMutation({
    mutationFn: (body: CreateWorkflowRequest) => platform.post<WorkflowDTO>(`/v1/workspaces/${wsId}/workflows`, body),
    onSuccess: async (wf) => {
      toast.success("Workflow created");
      await queryClient.invalidateQueries({ queryKey: qk.workflows(wsId) });
      onOpenChange(false);
      setName("");
      router.push(`${base}/workflows/${wf.id}`);
    },
    onError: (e) => setError(asPlatformError(e)?.code === "duplicate_key" ? "A workflow with this name already exists" : describeError(e).title),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent className="sm:max-w-sm" onCloseAutoFocus={onCloseAutoFocus}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            setError(null);
            create.mutate({ key: suggestKey(name), name: name.trim() });
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>New workflow</DialogTitle>
            <DialogDescription>Starts as a draft v1 with Start → Done. Add states in the builder.</DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="wf-name" error={error}>
            <Input id="wf-name" autoFocus placeholder="Purchase request" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || !name.trim()}>
              {create.isPending && <Loader2Icon className="animate-spin" />}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
