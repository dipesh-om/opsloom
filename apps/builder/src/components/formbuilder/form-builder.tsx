"use client";

// The form builder: loads the form and its draft / published versions, shows one (`?v=N`, else the draft, else the
// published one) and edits it. Drafts autosave (`use-form-draft`); a published version is read-only and "New draft"
// creates v(n+1) from it. Tabs: Design (palette with a Columns group, canvas, inspector), Settings (layout, the
// Types panel, definition JSON), Preview.
import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent, type UniqueIdentifier } from "@dnd-kit/core";
import { toast } from "sonner";
import { ListChecksIcon, Loader2Icon, PlusIcon, SendIcon } from "lucide-react";
import type { ColumnDTO, FieldType, FormCheckReport, FormDefinition, FormDTO, FormVersionDTO, RelatedView, TableDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { DesignerShell } from "@wb/ui/blocks/designer-shell";
import { describeError } from "@/lib/errors";
import { chooseVersion } from "@/lib/form-version";
import { InspectorPanel } from "@/components/workflow/inspector-panel";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { boundColumn, fieldFromColumn } from "./bind";
import { Canvas } from "./canvas";
import { SCREEN_READER_INSTRUCTIONS, dragAnnouncements, type DragItem } from "@/lib/dnd-announcements";
import { addSection, allFields, boundColumnKeys, insertField, locateField, moveField, restoreRefusal, newField, placeField, removeField, replaceField, updateSection } from "./definition";
import { FIELD_TYPE_INFO, typeLabel } from "./field-types";
import { FormPreview } from "./form-preview";
import { FieldInspector, SectionInspector } from "./inspector";
import { Palette, type DragData } from "./palette";
import { ProblemsList } from "./problems-list";
import { localPanelProblems, type Problem } from "./problems";
import { panelContext, panelOptions } from "./panel-options";
import { SettingsTab } from "./settings-tab";
import { SaveStatus } from "../shell/save-status";
import { useFormDraft, type SaveState } from "./use-form-draft";

type Tab = "design" | "settings" | "preview";

export function FormBuilder({ formId, version }: { formId: string; version?: number }) {
  const platform = usePlatform();
  const { base } = useWorkspace();
  const form = useQuery({ queryKey: qk.form(formId), queryFn: () => platform.get<FormDTO>(`/v1/forms/${formId}`) });
  const draftId = form.data?.draftVersionId ?? null;
  const publishedId = form.data?.publishedVersionId ?? null;
  const draft = useQuery({
    queryKey: qk.formVersion(draftId ?? ""),
    queryFn: () => platform.get<FormVersionDTO>(`/v1/form-versions/${draftId}`),
    enabled: draftId !== null,
  });
  const published = useQuery({
    queryKey: qk.formVersion(publishedId ?? ""),
    queryFn: () => platform.get<FormVersionDTO>(`/v1/form-versions/${publishedId}`),
    enabled: publishedId !== null && publishedId !== draftId,
  });
  const tableId = form.data?.tableId ?? null;
  const table = useQuery({ queryKey: qk.table(tableId ?? ""), queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`), enabled: tableId !== null, retry: false });

  const loading = form.isPending || (draftId !== null && draft.isPending) || (publishedId !== null && publishedId !== draftId && published.isPending) || (tableId !== null && table.isPending);
  const error = form.error ?? draft.error ?? published.error;
  if (error) {
    return (
      <>
        <PageHeader crumbs={[{ label: "Forms", href: `${base}/forms` }, { label: "Form" }]} />
        <p className="p-4 text-sm text-destructive">{describeError(error).title}</p>
      </>
    );
  }
  if (loading || !form.data) {
    return (
      <>
        <PageHeader crumbs={[{ label: "Forms" }, { label: "…" }]} />
        <div className="space-y-2 p-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-64 w-full" />
        </div>
      </>
    );
  }
  const draftV = draftId !== null ? draft.data : undefined;
  const publishedV = publishedId !== null ? (publishedId === draftId ? draft.data : published.data) : undefined;
  const current = chooseVersion(version, draftV, publishedV !== draftV ? publishedV : undefined);
  const columns = table.data?.columns ?? [];
  return (
    <VersionEditor
      key={current?.id ?? "none"}
      form={form.data}
      version={current}
      other={current && draftV && publishedV && draftV.id !== publishedV.id ? (current.id === draftV.id ? publishedV : draftV) : undefined}
      columns={columns}
      relatedViews={table.data?.settings?.relatedViews ?? []}
      tableName={table.data?.name ?? null}
      tableFailed={tableId !== null && table.isError}
    />
  );
}

const STATE_TEXT: Record<SaveState["kind"], string> = { saved: "Saved", saving: "Saving…", unsaved: "Unsaved changes", error: "Not saved" };

function VersionEditor({ form, version, other, columns, relatedViews, tableName, tableFailed }: {
  form: FormDTO;
  version: FormVersionDTO | undefined;
  other: FormVersionDTO | undefined;
  columns: ColumnDTO[];
  relatedViews: RelatedView[];
  tableName: string | null;
  tableFailed: boolean;
}) {
  const { base } = useWorkspace();
  if (!version) {
    return (
      <>
        <PageHeader crumbs={[{ label: "Forms", href: `${base}/forms` }, { label: form.name }]} />
        <p className="p-4 text-sm text-muted-foreground">This form has no versions yet.</p>
      </>
    );
  }
  return <EditorBody form={form} version={version} other={other} columns={columns} relatedViews={relatedViews} tableName={tableName} tableFailed={tableFailed} />;
}

function EditorBody({ form, version, other, columns, relatedViews, tableName, tableFailed }: {
  form: FormDTO;
  version: FormVersionDTO;
  other: FormVersionDTO | undefined;
  columns: ColumnDTO[];
  relatedViews: RelatedView[];
  tableName: string | null;
  tableFailed: boolean;
}) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const { wsId, base, can } = useWorkspace();
  const [tab, setTab] = React.useState<Tab>("design");
  const [problemLinkN, setProblemLinkN] = React.useState(0); // bumps on every problem link: the inspector opens even when its target is already selected
  const [selectedKey, setSelectedKeyRaw] = React.useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = React.useState<string | null>(null);
  // a field and a section are never selected together
  const setSelectedKey = React.useCallback((k: string | null) => {
    setSelectedKeyRaw(k);
    if (k !== null) setSelectedSectionId(null);
  }, []);
  const selectSection = React.useCallback((id: string) => {
    setSelectedSectionId(id);
    setSelectedKeyRaw(null);
  }, []);
  const [problems, setProblems] = React.useState<Problem[] | null>(null);
  const [dragging, setDragging] = React.useState<DragData | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));
  const [busy, setBusy] = React.useState(false);
  const [jsonDraft, setJsonDraft] = React.useState<string | null>(null);
  const [applyNonce, setApplyNonce] = React.useState(0);
  // The selected computed field's formula does not parse: its edit is held back, so Check and Publish would use the old formula.
  const [formulaBad, setFormulaBad] = React.useState(false);
  const isDraft = version.status === "draft";
  const canEdit = isDraft && can("manage_forms") && form.archivedAt === null;
  // Check and Publish run against the saved draft: edits wait until they settle.
  const editable = canEdit && !busy;
  const { definition, edit: rawEdit, state, flush, current } = useFormDraft(version, canEdit, busy);
  const panelChoices = React.useMemo(() => panelOptions(columns, relatedViews, definition), [columns, relatedViews, definition]);
  const panelProblems = React.useMemo(() => localPanelProblems(definition, panelContext(panelChoices)), [definition, panelChoices]);
  // Any edit makes a Check / Publish result stale (its paths point at the old definition).
  const edit = React.useCallback(
    (fn: (d: FormDefinition) => FormDefinition) => {
      if (!editable) return;
      setProblems(null);
      rawEdit(fn);
    },
    [editable, rawEdit],
  );

  const editableRef = React.useRef(editable);
  React.useEffect(() => {
    editableRef.current = editable;
  });
  // Undo toasts belong to this editor: they go when it unmounts (another form, a version change).
  const undoToasts = React.useRef(new Set<string | number>());
  React.useEffect(() => {
    const open = undoToasts.current;
    return () => open.forEach((id) => toast.dismiss(id));
  }, []);

  const sectionForNew = (): string | undefined => {
    const d = current();
    const sel = selectedKey ? d.sections.find((s) => s.fields.some((f) => f.key === selectedKey)) : undefined;
    return (sel ?? d.sections[0])?.id;
  };
  const addColumn = (col: ColumnDTO, sectionId = sectionForNew(), index?: number) => {
    const d = current();
    const field = fieldFromColumn(col);
    if (!editable || !sectionId || !field || boundColumnKeys(d).has(col.key)) return;
    const r = insertField(d, sectionId, field, index);
    edit(() => r.def);
    setSelectedKey(r.key);
  };
  const addType = (type: FieldType, sectionId = sectionForNew(), index?: number) => {
    const d = current();
    if (!editable || !sectionId) return;
    const info = FIELD_TYPE_INFO[type];
    const f = newField(type, typeLabel(type), allFields(d).map((x) => x.key), info?.defaults?.());
    const r = insertField(d, sectionId, f, index);
    edit(() => r.def);
    setSelectedKey(r.key);
  };

  // Draggable and droppable ids are internal (`field:key`, `section:id`, `palette:…`); read their labels aloud instead.
  const describeDrag = (id: UniqueIdentifier): DragItem | null => {
    const [kind, ...rest] = String(id).split(":");
    const key = rest.join(":");
    if (kind === "field") return { name: allFields(definition).find((f) => f.key === key)?.label ?? "field" };
    if (kind === "section") return { name: `section ${definition.sections.find((s) => s.id === key)?.title ?? ""}`.trim() };
    if (kind === "palette") {
      const [what, ...r] = rest;
      return { name: what === "column" ? (columns.find((c) => c.key === r.join(":"))?.label ?? "column") : typeLabel(r.join(":") as never) };
    }
    return null;
  };

  function onDragEnd(e: DragEndEvent) {
    setDragging(null);
    if (!editable) return;
    const from = e.active.data.current as DragData | undefined;
    const to = e.over?.data.current as DragData | undefined;
    if (!from || !to) return;
    let sectionId: string | undefined;
    let index: number | undefined;
    if (to.kind === "section") sectionId = to.id;
    else if (to.kind === "field") {
      const s = definition.sections.find((x) => x.fields.some((f) => f.key === to.key));
      sectionId = s?.id;
      index = s?.fields.findIndex((f) => f.key === to.key);
    }
    if (!sectionId) return;
    if (from.kind === "column") {
      const col = columns.find((c) => c.key === from.column);
      if (col) addColumn(col, sectionId, index);
    } else if (from.kind === "type") addType(from.type, sectionId, index);
    else if (from.kind === "field") {
      if (to.kind === "field" && to.key === from.key) return;
      edit((d) => placeField(d, from.key, sectionId, index ?? d.sections.find((s) => s.id === sectionId)?.fields.length ?? 0));
    }
  }

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.form(form.id) }),
      queryClient.invalidateQueries({ queryKey: qk.formVersion(version.id) }),
      queryClient.invalidateQueries({ queryKey: qk.forms(wsId) }),
    ]);
  };

  const check = useMutation({
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    mutationFn: async () => {
      if (isDraft && !(await flush())) throw new Error("save-failed");
      return platform.post<FormCheckReport>(`/v1/form-versions/${version.id}/check`);
    },
    onSuccess: (r) => setProblems(r.problems),
    onError: (e) => toast.error(e instanceof Error && e.message === "save-failed" ? "Save the draft before checking" : describeError(e).title),
  });
  const publish = useMutation({
    onMutate: () => setBusy(true),
    onSettled: () => setBusy(false),
    mutationFn: async () => {
      if (!(await flush())) throw new Error("save-failed");
      return platform.post<FormVersionDTO>(`/v1/form-versions/${version.id}/publish`);
    },
    onSuccess: async (v) => {
      setProblems(null);
      queryClient.setQueryData(qk.formVersion(v.id), v);
      await invalidate();
      toast.success(`Published v${v.version}`);
    },
    onError: (e) => {
      if (e instanceof Error && e.message === "save-failed") return void toast.error("Save the draft before publishing");
      const d = describeError(e);
      // Refused: show the problems list (a plain error has no list, so its title is the only problem).
      setProblems(d.problems ?? [{ path: "", message: d.title }]);
    },
  });
  const newDraft = useMutation({
    mutationFn: () => platform.post<FormVersionDTO>(`/v1/forms/${form.id}/draft`),
    onSuccess: async (v) => {
      queryClient.setQueryData(qk.formVersion(v.id), v);
      await queryClient.invalidateQueries({ queryKey: qk.form(form.id) });
      await queryClient.invalidateQueries({ queryKey: qk.forms(wsId) });
      setProblems(null);
      router.replace(`${pathname}?v=${v.version}`);
      toast.success(`Draft v${v.version} created`);
    },
    onError: (e) => toast.error(describeError(e).title),
  });

  const checkDisabled = check.isPending || publish.isPending || !canEdit || formulaBad;
  const selected = selectedKey ? allFields(definition).find((f) => f.key === selectedKey) : undefined;
  const selectedSection = selectedSectionId ? definition.sections.find((s) => s.id === selectedSectionId) : undefined;
  const boundKeys = boundColumnKeys(definition);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        crumbs={[{ label: "Forms", href: `${base}/forms` }, { label: form.name }]}
        actionItems={[
          // The live region stays mounted (a region added with its text is not announced); the pill inside is not a second one.
          {
            id: "save-status",
            priority: 1,
            label: "Save status",
            content: (
              <span className="min-w-0" role="status">
                {isDraft && canEdit && (
                  <SaveStatus role={undefined} data-testid="save-state" kind={formulaBad ? "error" : state.kind}>
                    {formulaBad ? `${STATE_TEXT.error}: the formula does not parse` : state.kind === "error" ? `${STATE_TEXT.error}: ${state.message}` : STATE_TEXT[state.kind]}
                  </SaveStatus>
                )}
              </span>
            ),
          },
          ...(isDraft && canEdit && state.kind === "error"
            ? [{
                id: "retry-save",
                priority: 1 as const,
                label: "Retry save",
                content: <Button size="sm" variant="outline" onClick={() => void flush()}>Retry save</Button>,
              }]
            : []),
          ...(isDraft
            ? [
                {
                  id: "check",
                  priority: 2 as const,
                  label: "Check",
                  icon: check.isPending ? <Loader2Icon className="animate-spin" /> : <ListChecksIcon />,
                  disabled: checkDisabled,
                  onSelect: () => check.mutate(),
                  content: (
                    <Button size="sm" variant="outline" disabled={checkDisabled} onClick={() => check.mutate()}>
                      {check.isPending ? <Loader2Icon className="animate-spin" /> : <ListChecksIcon />}
                      Check
                    </Button>
                  ),
                },
                {
                  id: "publish",
                  priority: 1 as const,
                  label: "Publish",
                  content: (
                    <Button size="sm" disabled={publish.isPending || check.isPending || !canEdit || formulaBad} onClick={() => publish.mutate()}>
                      {publish.isPending ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
                      Publish
                    </Button>
                  ),
                },
              ]
            : []),
          ...(!isDraft && can("manage_forms") && form.archivedAt === null && !form.draftVersionId
            ? [{
                id: "new-draft",
                priority: 1 as const,
                label: "New draft",
                content: (
                  <Button size="sm" disabled={newDraft.isPending} onClick={() => newDraft.mutate()}>
                    {newDraft.isPending ? <Loader2Icon className="animate-spin" /> : <PlusIcon />}
                    New draft
                  </Button>
                ),
              }]
            : []),
          // Priority 2: below 720px of header width it moves into More, so the form name keeps the room.
          ...(other
            ? [{
                id: "view-other",
                priority: 2 as const,
                label: `View v${other.version} (${other.status})`,
                onSelect: () => router.replace(`${pathname}?v=${other.version}`),
                content: (
                  <Button size="xs" variant="ghost" onClick={() => router.replace(`${pathname}?v=${other.version}`)}>
                    View v{other.version} ({other.status})
                  </Button>
                ),
              }]
            : []),
        ]}
      >
        <Badge variant={version.status === "published" ? "default" : "secondary"} className="rounded-sm px-1.5 font-normal" data-testid="version-badge">
          v{version.version} · {version.status}
        </Badge>
      </PageHeader>

      {!isDraft && (
        <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground" data-testid="read-only-banner">
          v{version.version} is {version.status} and read-only.
          {!form.draftVersionId && form.archivedAt === null && can("manage_forms") && " Start a new draft to change it."}
        </p>
      )}
      {isDraft && !canEdit && (
        <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground" data-testid="read-only-banner">
          {form.archivedAt !== null ? "This form is archived; its draft is read-only." : "You can't edit this draft."}
        </p>
      )}
      {tableFailed && <p className="px-4 py-2 text-xs text-destructive">The form&apos;s table could not be loaded; columns are unavailable.</p>}

      <div className="border-b px-4 pt-2">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="design">Design</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
            <TabsTrigger value="preview">Preview</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {problems && (
        <div className="p-3">
          <ProblemsList
            problems={[...problems, ...panelProblems.filter((p) => !problems.some((q) => q.path === p.path))]}
            definition={definition}
            onSelect={(k) => {
              setProblemLinkN((n) => n + 1);
              setTab("design");
              setSelectedKey(k);
            }}
          />
        </div>
      )}

      {tab === "design" && (
        <DndContext sensors={sensors} accessibility={{ announcements: dragAnnouncements(describeDrag), screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }} onDragStart={(e) => setDragging((e.active.data.current as DragData) ?? null)} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
          <DesignerShell
            className="min-h-[28rem]"
            palette={
              <Palette
                columns={columns}
                boundKeys={boundKeys}
                editable={editable}
                hasTable={form.tableId !== null}
                onAddColumn={(c) => addColumn(c)}
                onAddType={(t) => addType(t)}
              />
            }
            inspector={
              <InspectorPanel selectionKey={selectedSectionId ?? selectedKey} openRequest={problemLinkN}>
                {selectedSection ? (
                  <SectionInspector key={selectedSection.id} section={selectedSection} editable={editable} onChange={(patch) => edit((d) => updateSection(d, selectedSection.id, patch))} />
                ) : selected ? (
                  <FieldInspector
                    key={`${selected.key}:${applyNonce}`}
                    field={selected}
                    column={boundColumn(selected, columns)}
                    columnMissing={selected.column !== undefined && !boundColumn(selected, columns) && !tableFailed}
                    tableFailed={tableFailed && selected.column !== undefined}
                    editable={editable && !(tableFailed && selected.column !== undefined)}
                    takenKeys={allFields(definition).map((f) => f.key).filter((k) => k !== selected.key)}
                    panel={panelChoices}
                    onFormulaValidity={setFormulaBad}
                    // top-level fields only: a group's children are read as `item.<key>` inside the group, not `form.<key>`
                    formPaths={allFields(definition)
                      .filter((f) => f.key && f.type !== "group" && f.type !== "display")
                      .map((f) => ({ path: `form.${f.key}`, label: f.label ?? f.key }))}
                    onReplace={(f) => edit((d) => replaceField(d, selected.key, f))}
                    onRename={(k) => {
                      edit((d) => replaceField(d, selected.key, { ...selected, key: k }));
                      setSelectedKey(k);
                    }}
                  />
                ) : (
                  <p className="text-xs text-muted-foreground">Select a field or a section to edit it.</p>
                )}
              </InspectorPanel>
            }
          >
            {/* below xl the frame floats its palette and inspector toggles over the canvas corners: leave them room */}
            <main className="min-w-0 flex-1 overflow-y-auto max-xl:pt-12 pointer-coarse:max-xl:pt-14">
              <Canvas
                definition={definition}
                columns={columns}
                tableFailed={tableFailed}
                selectedKey={selectedKey}
                selectedSectionId={selectedSectionId}
                editable={editable}
                onSelect={setSelectedKey}
                onSelectSection={selectSection}
                onMove={(k, dir) => edit((d) => moveField(d, k, dir))}
                onMoveToSection={(k, sectionId) => {
                  edit((d) => placeField(d, k, sectionId, d.sections.find((x) => x.id === sectionId)?.fields.length ?? 0));
                  // the card remounts in its new section, which drops focus: put it back on the field's title
                  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-field-key="${CSS.escape(k)}"] button[aria-pressed]`)?.focus());
                }}
                onRemove={(k) => {
                  const at = locateField(current(), k);
                  edit((d) => removeField(d, k));
                  setSelectedKey(null);
                  if (!at) return;
                  // Undo puts the field back in its section at its place, whatever else was edited since.
                  const id = toast(`Removed ${at.field.label || at.field.key}`, {
                    duration: 10000,
                    action: {
                      label: "Undo",
                      onClick: () => {
                        const refusal = editableRef.current ? restoreRefusal(current(), at) : "locked";
                        if (refusal) return void toast.error(refusal === "locked" ? "Can't undo right now: the form is not editable" : refusal === "section" ? "Can't undo: its section was removed" : "Can't undo: another field now uses its key", { id: "form-undo-refused" });
                        edit((d) => insertField(d, at.sectionId, at.field, at.index).def);
                      },
                    },
                  });
                  undoToasts.current.add(id);
                }}
                onAddToSection={(id) => addType("text", id)}
                onAddSection={() => edit((d) => addSection(d).def)}
              />
            </main>
          </DesignerShell>
          <DragOverlay>
            {dragging && (
              <div className="rounded-md border bg-background px-2 py-1 text-xs shadow-md">
                {dragging.kind === "column" ? dragging.column : dragging.kind === "type" ? typeLabel(dragging.type) : dragging.kind === "field" ? dragging.key : ""}
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
      {tab === "settings" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SettingsTab
            definition={definition}
            columns={columns}
            tableName={tableName}
            editable={editable}
            onEdit={edit}
            jsonDraft={jsonDraft}
            onJsonDraft={setJsonDraft}
            onApplied={() => setApplyNonce((n) => n + 1)}
          />
        </div>
      )}
      {tab === "preview" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <FormPreview definition={definition} columns={columns} />
        </div>
      )}
    </div>
  );
}
