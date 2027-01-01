"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArchiveIcon, FileTextIcon, Loader2Icon, PlusIcon } from "lucide-react";
import { FORM_KEY_RE } from "@wb/types";
import type { CreateFormRequest, FormDTO, FormSummaryDTO, ModuleDTO } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { Checkbox } from "@wb/ui/components/checkbox";
import { BuilderList } from "../shell/builder-list";
import { countLabel, STATUS_LABEL, STATUS_TONE, versionStatus } from "../shell/list-model";

const NO_TABLE = "__none__";

/** Every form of the workspace: search, create (optionally bound to a table), archive. Needs `manage_forms` (nav gate). */
export function FormsLibrary() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const canManage = can("manage_forms");
  const [creating, setCreating] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [showArchived, setShowArchived] = React.useState(false);

  const forms = useQuery({ queryKey: qk.forms(wsId), queryFn: () => platform.get<FormSummaryDTO[]>(`/v1/workspaces/${wsId}/forms`) });
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), retry: false });
  const tableNames = new Map((modules.data ?? []).flatMap((m) => m.tables.map((t) => [t.id, t.name] as const)));

  const needle = q.trim().toLowerCase();
  const inScope = (forms.data ?? []).filter((f) => showArchived || !f.archivedAt);
  const list = inScope.filter((f) => !needle || f.name.toLowerCase().includes(needle) || f.key.includes(needle));

  const archive = useMutation({
    mutationFn: (id: string) => platform.post<FormDTO>(`/v1/forms/${id}/archive`),
    onSuccess: async () => {
      toast.success("Form archived");
      await queryClient.invalidateQueries({ queryKey: qk.forms(wsId) });
    },
    onError: (e) => toast.error(describeError(e).title),
  });

  const newButton = canManage && (
    <Button size="sm" onClick={() => setCreating(true)}>
      <PlusIcon />
      New form
    </Button>
  );

  return (
    <>
      <BuilderList
        crumbs={[{ label: "Forms" }]}
        actions={newButton}
        search={{ value: q, onChange: setQ, label: "Search forms" }}
        filters={[{ id: "archived", priority: 1, label: "Show archived", content: (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox checked={showArchived} onCheckedChange={(v) => setShowArchived(v === true)} />
              Show archived
            </label>
          ) }]}
        count={forms.data ? countLabel(list.length, inScope.length, "form", "forms") : ""}
      >
      <div className="space-y-3 p-4">
        {forms.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : forms.isError ? (
          <p className="text-sm text-destructive">{describeError(forms.error).title}</p>
        ) : list.length === 0 ? (
          <EmptyState
            icon={<FileTextIcon />}
            title={forms.data.length === 0 ? "No forms yet" : "No forms match"}
            description={canManage ? "Create a form and drag a table's columns into it." : "Ask an admin to create one."}
            action={forms.data.length === 0 ? newButton : undefined}
          />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Form</TableHead>
                  <TableHead className="px-3">Table</TableHead>
                  <TableHead className="px-3">Status</TableHead>
                  <TableHead className="w-10 px-3" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((f) => (
                  <TableRow key={f.id} data-testid="form-row" className="h-9">
                    <TableCell className="max-w-[28rem] px-3 py-1.5">
                      <Link href={`${base}/forms/${f.id}`} className="group flex min-w-0 items-center gap-2">
                        <span className="max-w-[16rem] shrink-0 truncate font-medium group-hover:text-primary">{f.name}</span>
                        <code className="truncate font-mono text-xs text-muted-foreground">{f.key}</code>
                      </Link>
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-xs text-muted-foreground">{f.tableId ? (tableNames.get(f.tableId) ?? "Table") : "No table"}</TableCell>
                    <TableCell className="px-3 py-1.5">
                      <StatusBadge tone={STATUS_TONE[versionStatus(f)]}>{STATUS_LABEL[versionStatus(f)]}</StatusBadge>
                    </TableCell>
                    <TableCell className="px-3 py-1.5">
                      {canManage && !f.archivedAt && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Archive ${f.name}`}
                          disabled={archive.isPending}
                          onClick={async () => {
                            if (await confirm({ title: `Archive ${f.name}?`, description: "It can no longer be filled or edited.", confirmLabel: "Archive", destructive: true })) archive.mutate(f.id);
                          }}
                        >
                          <ArchiveIcon />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      </BuilderList>
      {canManage && <CreateFormDialog open={creating} onOpenChange={setCreating} modules={modules.data ?? []} />}
    </>
  );
}

function CreateFormDialog({ open, onOpenChange, modules }: { open: boolean; onOpenChange: (o: boolean) => void; modules: ModuleDTO[] }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [tableId, setTableId] = React.useState(NO_TABLE);
  const [error, setError] = React.useState<string | null>(null);
  const shownKey = keyTouched ? key : name.trim() ? suggestKey(name) : "";
  const keyOk = FORM_KEY_RE.test(shownKey);

  const create = useMutation({
    mutationFn: (body: CreateFormRequest) => platform.post<FormDTO>(`/v1/workspaces/${wsId}/forms`, body),
    onSuccess: async (form) => {
      toast.success("Form created");
      await queryClient.invalidateQueries({ queryKey: qk.forms(wsId) });
      onOpenChange(false);
      setName("");
      setKey("");
      setKeyTouched(false);
      router.push(`${base}/forms/${form.id}`);
    },
    onError: (e) => setError(asPlatformError(e)?.code === "duplicate_key" ? "A form with this key already exists" : describeError(e).title),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setError(null);
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || !keyOk) return;
            setError(null);
            create.mutate({ key: shownKey, name: name.trim(), tableId: tableId === NO_TABLE ? null : tableId });
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>New form</DialogTitle>
            <DialogDescription>Bind it to a table to fill that table&apos;s columns. The table can&apos;t be changed later.</DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="form-name">
            <Input id="form-name" autoFocus placeholder="Purchase request" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Key" htmlFor="form-key" error={shownKey && !keyOk ? "Lowercase letters, digits and _ (2 to 41 characters, start with a letter)" : error}>
            <Input id="form-key" value={shownKey} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} />
          </Field>
          <Field label="Table" htmlFor="form-table">
            <Select value={tableId} onValueChange={setTableId}>
              <SelectTrigger id="form-table" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_TABLE}>No table (run-local fields only)</SelectItem>
                {modules.flatMap((m) => m.tables.map((t) => (
                  <SelectItem key={t.id} value={t.id}>{m.name} › {t.name}</SelectItem>
                )))}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={create.isPending || !name.trim() || !keyOk}>
              {create.isPending && <Loader2Icon className="animate-spin" />}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
