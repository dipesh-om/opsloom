"use client";

// Settings > Attributes: the typed member attributes that access rules can read (`actor.attributes.<key>`). Labels,
// keys and option text are rendered as React text. Deleting one that a rule, condition or form still reads is refused.
import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { MoreHorizontalIcon, PencilIcon, PlusIcon, SlidersHorizontalIcon, Trash2Icon } from "lucide-react";
import type { AttributeDefinitionDTO, AttributeType, ModuleDTO, TableDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@wb/ui/components/dropdown-menu";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Field } from "@wb/ui/blocks/field";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { heldAttribute, type AttributeFormDraft } from "./held";
import { ATTRIBUTE_TYPES, attributeChangeRisk, attributeInputFrom, hasOptions, rebaseFields, withOptionsMode, type AttributeDraft } from "./permission-matrix";
import { NoAccess, SettingsTabs } from "./shared";
import { labelColumnChoices } from "./attribute-sources";
import { useLock } from "./use-lock";
import { tk } from "@wb/core/table-grid/keys";

const TYPE_LABEL = Object.fromEntries(ATTRIBUTE_TYPES.map((t) => [t.value, t.label])) as Record<AttributeType, string>;

/** The refusal text; `attribute_in_use` also says how many places still read the attribute. */
function refusal(e: unknown): string {
  const title = describeError(e).title;
  const refs = (asPlatformError(e)?.details as { references?: unknown } | undefined)?.references;
  return Array.isArray(refs) && refs.length > 0 ? `${title} (${refs.length} place${refs.length === 1 ? "" : "s"} read it)` : title;
}

export function AttributesPage() {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { busy, run } = useLock();
  const allowed = can("manage_roles");
  const [editing, setEditing] = React.useState<{ key: string | null } | null>(null);
  const fetchAttributes = () => platform.get<AttributeDefinitionDTO[]>(`/v1/workspaces/${wsId}/attributes`);
  const attributes = useQuery({ queryKey: qk.attributes(wsId), enabled: allowed, queryFn: fetchAttributes });
  const list = [...(attributes.data ?? [])].sort((a, b) => a.position - b.position);

  const changed = () => Promise.all([queryClient.invalidateQueries({ queryKey: qk.attributes(wsId) }), queryClient.invalidateQueries({ queryKey: qk.auditAll(wsId) })]);
  const remove = (d: AttributeDefinitionDTO) =>
    run(async () => {
      try {
        await platform.del(`/v1/workspaces/${wsId}/attributes/${d.key}`);
        toast.success("Attribute deleted");
        void queryClient.invalidateQueries({ queryKey: tk.members(wsId) });
      } catch (e) {
        toast.error(refusal(e));
      }
      await changed();
    });

  // An edit dialog whose attribute was deleted (here or by another admin) closes; it never turns into "New attribute".
  const editingKey = editing?.key ?? null;
  const gone = editingKey !== null && attributes.isSuccess && !attributes.data.some((d) => d.key === editingKey);
  React.useEffect(() => {
    if (!gone) return;
    heldAttribute.drop(`${wsId}:attribute:${editingKey}`);
    queueMicrotask(() => setEditing(null)); // not synchronously: the dialog is already hidden while `gone`
    toast.info("That attribute no longer exists", { id: "attribute-gone" });
  }, [gone, wsId, editingKey]);

  const crumbs = [{ label: "Settings", href: `${base}/settings/attributes` }, { label: "Attributes" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <SettingsTabs />
        <NoAccess what="attributes" needs="Manage roles" />
      </>
    );
  }
  return (
    <>
      <PageHeader
        crumbs={crumbs}
        actions={
          <Button size="sm" disabled={!attributes.isSuccess} onClick={() => setEditing({ key: null })}>
            <PlusIcon />
            New attribute
          </Button>
        }
      />
      <SettingsTabs />
      {attributes.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      ) : attributes.isError ? (
        <EmptyState icon={<SlidersHorizontalIcon />} title="Couldn't load attributes" description={describeError(attributes.error).title} />
      ) : list.length === 0 ? (
        <EmptyState icon={<SlidersHorizontalIcon />} title="No attributes yet" description="Attributes such as Region or Team are set on members and read by access rules." />
      ) : (
        <Table data-testid="attributes-table">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Label</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Options</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((d) => (
              <TableRow key={d.key} data-testid="attribute-row" data-key={d.key}>
                <TableCell className="py-1.5 pl-4 font-medium">{d.label}</TableCell>
                <TableCell className="py-1.5">
                  <code className="text-xs">{d.key}</code>
                </TableCell>
                <TableCell className="py-1.5">{TYPE_LABEL[d.type]}</TableCell>
                <TableCell className="py-1.5">
                  {d.source ? (
                    <SourceName source={d.source} />
                  ) : d.options?.length ? (
                    <span className="flex flex-wrap gap-1">
                      {d.options.map((o) => (
                        <Badge key={o.value} variant="secondary" className="rounded-sm px-1.5 font-normal" title={o.value}>
                          {o.label}
                        </Badge>
                      ))}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">-</span>
                  )}
                </TableCell>
                <TableCell className="py-1.5 pr-3 text-right">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${d.label}`} disabled={busy}>
                        <MoreHorizontalIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setEditing({ key: d.key })}>
                        <PencilIcon />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={async () => {
                          if (await confirm({ title: `Delete ${d.label}?`, description: "Values already stored on members are left as they are (they just stop being defined). An attribute an access rule, condition or form still reads can't be deleted.", confirmLabel: "Delete attribute", destructive: true }))
                            void remove(d);
                        }}
                      >
                        <Trash2Icon />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {editing && (editing.key === null || (attributes.isSuccess && !gone)) && (
        <AttributeDialog
          def={list.find((d) => d.key === editing.key) ?? null}
          fetchTaken={async () => (await fetchAttributes()).map((d) => d.key)}
          taken={list.map((d) => d.key)}
          nextPosition={list.reduce((n, d) => Math.max(n, d.position + 1), 0)}
          onClose={() => setEditing(null)}
          onSaved={changed}
        />
      )}
    </>
  );
}

function AttributeDialog({ def, taken, fetchTaken, nextPosition, onClose, onSaved }: { def: AttributeDefinitionDTO | null; taken: string[]; fetchTaken: () => Promise<string[]>; nextPosition: number; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const { busy, run } = useLock();
  const confirm = useConfirm();
  const hkey = `${wsId}:attribute:${def?.key ?? "new"}`;
  const fresh: AttributeFormDraft = { key: def?.key ?? "", label: def?.label ?? "", type: def?.type ?? "text", options: (def?.options ?? []).map((o) => ({ ...o })), source: def?.source ? { ...def.source } : null };
  // A restored draft follows what was saved meanwhile: fields the user did not touch come from the server.
  const [state, setState] = React.useState<{ base: AttributeFormDraft; draft: AttributeFormDraft }>(() => {
    const held = heldAttribute.get(hkey);
    return held ? { base: fresh, draft: rebaseFields({ ...held.base, source: held.base.source ?? null }, { ...held.draft, source: held.draft.source ?? null }, fresh) } : { base: fresh, draft: fresh };
  });
  const { base: baseDraft, draft } = state;
  if (JSON.stringify(state.base) !== JSON.stringify(fresh)) setState({ base: fresh, draft: rebaseFields(state.base, state.draft, fresh) }); // re-seed during render
  const setDraft = (f: (d: AttributeFormDraft) => AttributeFormDraft) => setState((st) => ({ ...st, draft: f(st.draft) }));
  const [error, setError] = React.useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseDraft);
  React.useEffect(() => {
    heldAttribute.hold(hkey, dirty, { base: baseDraft, draft });
  }, [hkey, dirty, baseDraft, draft]);
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const sourceTable = useQuery({
    queryKey: qk.table(draft.source?.table ?? ""),
    enabled: !!draft.source?.table,
    queryFn: () => platform.get<TableDTO>(`/v1/tables/${draft.source!.table}`),
  });
  const labelChoices = labelColumnChoices(sourceTable.data?.columns ?? []);
  const input = attributeInputFrom({ ...draft, type: draft.type as AttributeType, position: def?.position ?? nextPosition } satisfies AttributeDraft);
  const errors = input.ok ? {} : input.errors;
  const keyTaken = !def && taken.includes(draft.key.trim());
  const setOption = (i: number, patch: Partial<{ value: string; label: string }>) => setDraft((d) => ({ ...d, options: d.options.map((o, j) => (j === i ? { ...o, ...patch } : o)) }));

  const submit = () =>
    run(async () => {
      if (!input.ok || keyTaken) return;
      setError(null);
      if (!def) {
        // The list may have moved since the page loaded: a create must never overwrite an existing key.
        let now: string[];
        try {
          now = await fetchTaken();
        } catch (e) {
          setError(refusal(e));
          return;
        }
        if (now.includes(input.value.key)) {
          setError("That key is already used");
          return;
        }
      } else if (attributeChangeRisk({ type: def.type, options: def.options, source: def.source }, { type: input.value.body.type, options: input.value.body.options, source: input.value.body.source })) {
        const ok = await confirm({
          title: `Change ${def.label}?`,
          description: "Removing or renaming option values can leave existing member values no longer valid. A type or source change is refused while any rule, form, member or invitation still uses or holds a value for this attribute.",
          confirmLabel: "Save change",
          destructive: true,
        });
        if (!ok) return;
      }
      try {
        await platform.put(`/v1/workspaces/${wsId}/attributes/${input.value.key}`, input.value.body);
      } catch (e) {
        setError(refusal(e));
        return;
      }
      heldAttribute.drop(hkey);
      toast.success(def ? "Attribute saved" : "Attribute created");
      await onSaved();
      onClose();
    });

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="attribute-dialog">
        <DialogHeader>
          <DialogTitle>{def ? `Edit ${def.label}` : "New attribute"}</DialogTitle>
          <DialogDescription>A typed value each member can carry, such as a region or a team.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Label" htmlFor="attr-label" error={dirty ? errors.label : undefined}>
            <Input id="attr-label" value={draft.label} onChange={(e) => setDraft((d) => ({ ...d, label: e.target.value }))} />
          </Field>
          <Field label="Key" htmlFor="attr-key" error={dirty ? (keyTaken ? "That key is already used" : errors.key) : undefined} help={def ? undefined : "Read by access rules as actor.attributes.<key>. Can't change later."}>
            <Input id="attr-key" className="font-mono text-xs md:text-xs" value={draft.key} disabled={!!def} onChange={(e) => setDraft((d) => ({ ...d, key: e.target.value }))} />
          </Field>
          <Field label="Type" htmlFor="attr-type">
            <Select value={draft.type} onValueChange={(t) => setDraft((d) => ({ ...d, type: t as AttributeType, options: hasOptions(t as AttributeType) ? d.options : [], source: hasOptions(t as AttributeType) ? d.source : null }))}>
              <SelectTrigger id="attr-type" className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ATTRIBUTE_TYPES.map((t) => (
                  <SelectItem key={t.value} value={t.value}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {hasOptions(draft.type as AttributeType) && (
            <Field label="Choices come from">
              <Select value={draft.source ? "table" : "fixed"} onValueChange={(m) => setDraft((d) => withOptionsMode(d, m === "table" ? "table" : "fixed"))}>
                <SelectTrigger className="w-56" aria-label="Choices come from" data-testid="attribute-source-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="fixed">Fixed options</SelectItem>
                  <SelectItem value="table">From a table</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          {hasOptions(draft.type as AttributeType) && draft.source && (
            <div className="space-y-3" data-testid="attribute-source">
              <Field label="Table" htmlFor="attr-source-table" error={dirty ? errors.source : undefined} help="The stored value is the record's id; people always see its name.">
                <Select value={draft.source.table} onValueChange={(t) => setDraft((d) => ({ ...d, source: { table: t, labelColumn: "" } }))}>
                  <SelectTrigger id="attr-source-table" className="w-full">
                    <SelectValue placeholder={modules.isPending ? "Loading..." : "Choose a table"} />
                  </SelectTrigger>
                  <SelectContent>
                    {(modules.data ?? []).flatMap((m) => m.tables.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {t.name}
                      </SelectItem>
                    )))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Name column" htmlFor="attr-source-column" help="The text column that names each record.">
                <Select value={draft.source.labelColumn} disabled={!draft.source.table} onValueChange={(c) => setDraft((d) => ({ ...d, source: d.source ? { ...d.source, labelColumn: c } : d.source }))}>
                  <SelectTrigger id="attr-source-column" className="w-full">
                    <SelectValue placeholder={sourceTable.isPending && !!draft.source.table ? "Loading..." : "Choose a column"} />
                  </SelectTrigger>
                  <SelectContent>
                    {labelChoices.map((c) => (
                      <SelectItem key={c.key} value={c.key}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          )}
          {hasOptions(draft.type as AttributeType) && !draft.source && (
            <Field label="Options" error={dirty ? errors.options : undefined}>
              <div className="space-y-1.5" data-testid="attribute-options">
                {draft.options.map((o, i) => (
                  <div key={i} className="flex gap-1.5">
                    <Input aria-label={`Option ${i + 1} label`} placeholder="Label" value={o.label} onChange={(e) => setOption(i, { label: e.target.value })} />
                    <Input aria-label={`Option ${i + 1} value`} placeholder="Value" className="font-mono text-xs md:text-xs" value={o.value} onChange={(e) => setOption(i, { value: e.target.value })} />
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove option ${i + 1}`} onClick={() => setDraft((d) => ({ ...d, options: d.options.filter((_, j) => j !== i) }))}>
                      <Trash2Icon />
                    </Button>
                  </div>
                ))}
                <Button type="button" variant="outline" size="sm" onClick={() => setDraft((d) => ({ ...d, options: [...d.options, { value: "", label: "" }] }))}>
                  <PlusIcon />
                  Add option
                </Button>
              </div>
            </Field>
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive" data-testid="attribute-error">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                heldAttribute.drop(hkey);
                onClose();
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !dirty || !input.ok || keyTaken}>
              {def ? "Save" : "Create attribute"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "From <table> (<column>)": the names come from the modules query, the ids only as a tooltip. */
function SourceName({ source }: { source: { table: string; labelColumn: string } }) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`) });
  const table = modules.data?.flatMap((m) => m.tables).find((t) => t.id === source.table);
  const full = useQuery({ queryKey: qk.table(source.table), enabled: !!table, queryFn: () => platform.get<TableDTO>(`/v1/tables/${source.table}`) });
  const column = full.data?.columns.find((c) => c.key === source.labelColumn);
  return (
    <span className="text-xs" title={source.table}>
      From {table ? table.name : modules.isPending ? "..." : "a table that is no longer available"} <span className="text-muted-foreground">({column?.label ?? (full.isPending && !!table ? "..." : source.labelColumn)})</span>
    </span>
  );
}
