"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CodeIcon, Loader2Icon, PlusIcon } from "lucide-react";
import type { CreateFunctionRequest, FunctionDefinition } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { TruncatedText } from "@wb/ui/blocks/truncated-text";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { BuilderList } from "../shell/builder-list";
import { countLabel, STATUS_LABEL, STATUS_TONE, versionStatus } from "../shell/list-model";
import { useListPaging } from "../shell/list-pager";
import { useWorkspace } from "@/lib/workspace";
import { FUNCTION_KEY_RE } from "./draft";
import { ErrorState } from "@wb/ui/blocks/error-state";

/** Every function of the workspace: search and create. Needs `manage_functions` (nav gate). */
export function FunctionsList() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const canManage = can("manage_functions");
  const [creating, setCreating] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [showArchived, setShowArchived] = React.useState(false);
  const fns = useQuery({ queryKey: qk.functions(wsId), queryFn: () => platform.get<FunctionDefinition[]>(`/v1/workspaces/${wsId}/functions`) });

  const needle = q.trim().toLowerCase();
  const inScope = (fns.data ?? []).filter((f) => showArchived || !f.archivedAt);
  const list = inScope.filter((f) => !needle || f.name.toLowerCase().includes(needle) || f.key.includes(needle));
  const { visible, pager } = useListPaging(list, "functions");

  const newButton = canManage && (
    <Button size="sm" onClick={() => setCreating(true)}>
      <PlusIcon />
      New function
    </Button>
  );

  return (
    <>
      <BuilderList
        crumbs={[{ label: "Functions" }]}
        actions={newButton}
        search={{ value: q, onChange: setQ, label: "Search functions" }}
        filters={[{ id: "archived", priority: 1, label: "Show archived", content: (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox checked={showArchived} onCheckedChange={(c) => setShowArchived(c === true)} />
              Show archived
            </label>
          ) }]}
        count={fns.data ? countLabel(list.length, inScope.length, "function", "functions") : ""}
      >
      <div className="space-y-3 p-4">
        {fns.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : fns.isError ? (
          <ErrorState title="Couldn&apos;t load functions" description={describeError(fns.error).title} onRetry={() => void fns.refetch()} retrying={fns.isRefetching} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<CodeIcon />}
            title={fns.data.length === 0 ? "No functions yet" : "No functions match"}
            description={canManage ? "Write a function once and use it in forms, checks and transforms." : "Ask an admin to create one."}
            action={fns.data.length === 0 ? newButton : undefined}
          />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table scrollShadow containerProps={{ role: "region", tabIndex: 0, "aria-label": "Functions" }}>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Function</TableHead>
                  <TableHead className="px-3">Description</TableHead>
                  <TableHead className="px-3">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((f) => (
                  <TableRow key={f.id} data-testid="function-row" className="h-9">
                    <TableCell className="max-w-[28rem] px-3 py-1.5">
                      <Link href={`${base}/functions/${f.id}`} className="group flex min-w-0 items-center gap-2">
                        <span className="max-w-[16rem] shrink-0 truncate font-medium group-hover:text-primary">{f.name}</span>
                        <code className="truncate font-mono text-xs text-muted-foreground">{f.key}</code>
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-[24rem] px-3 py-1.5 text-xs text-muted-foreground">
                      <TruncatedText>{f.description ?? ""}</TruncatedText>
                    </TableCell>
                    <TableCell className="px-3 py-1.5">
                      <StatusBadge tone={STATUS_TONE[versionStatus(f)]}>{STATUS_LABEL[versionStatus(f)]}</StatusBadge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {pager}
          </div>
        )}
      </div>
      </BuilderList>
      {canManage && <CreateFunctionDialog open={creating} onOpenChange={setCreating} />}
    </>
  );
}

function CreateFunctionDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = React.useState("");
  const [key, setKey] = React.useState("");
  const [keyTouched, setKeyTouched] = React.useState(false);
  const [description, setDescription] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const shownKey = keyTouched ? key : name.trim() ? suggestKey(name) : "";
  const keyOk = FUNCTION_KEY_RE.test(shownKey);
  const keyErr = shownKey && !keyOk ? "Lowercase letters, digits and _ (2 to 41 characters, start with a letter)" : error;

  const create = useMutation({
    mutationFn: async (body: CreateFunctionRequest) => {
      const fn = await platform.post<FunctionDefinition>(`/v1/workspaces/${wsId}/functions`, body);
      // A new function has no version: start v1 as a draft so the editor opens on something editable.
      // (The editor also offers "Start a draft", so a failure here is not fatal.)
      await platform.post(`/v1/functions/${fn.id}/draft`).catch(() => undefined);
      return fn;
    },
    onSuccess: async (fn) => {
      toast.success("Function created");
      await queryClient.invalidateQueries({ queryKey: qk.functions(wsId) });
      onOpenChange(false);
      setName("");
      setKey("");
      setDescription("");
      setKeyTouched(false);
      router.push(`${base}/functions/${fn.id}`);
    },
    onError: (e) => setError(asPlatformError(e)?.code === "duplicate_key" ? "A function with this key already exists" : describeError(e).title),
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
            create.mutate({ key: shownKey, name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) });
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>New function</DialogTitle>
            <DialogDescription>A function takes an input and returns an output; forms, checks and transforms can call it once published.</DialogDescription>
          </DialogHeader>
          <Field label="Name" htmlFor="function-name">
            <Input id="function-name" autoFocus placeholder="Score" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Key" htmlFor="function-key" error={keyErr}>
            <Input id="function-key" value={shownKey} onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} />
          </Field>
          <Field label="Description" htmlFor="function-description">
            <Input id="function-description" value={description} onChange={(e) => setDescription(e.target.value)} />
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
