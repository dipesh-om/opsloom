"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PlatformHttpError, type FormVersionDTO, type RowDetailDTO, type RowDTO } from "@wb/types";
import { AutosaveSkipped, FormRenderer, applyServerErrors, autosaveOn, useAutosave, useDefinitionForm, type FormFiles } from "@wb/forms";
import { resolvePublishedDefinition } from "@/components/table/resolve-form";
import { errorIsShown, type FormDefinition, type FormRoot } from "@wb/forms/logic";
import { usePlatform } from "@wb/core/platform/react";
import { createErrorsFrom, initialFormValues, invalidateGroups, restrictDefinitionToAccess, tk, withSavedDetail, type DetailField } from "@wb/core/table-grid";
import { Button } from "@wb/ui/components/button";
import { useMembers } from "./collab-data";
import { fieldPathLabel } from "./field-path-label";
import { useActor, useOps } from "@/components/ops-context";
import { sectionTitleClass } from "@wb/ui/lib/typography";

/**
 * The details of a table that has an edit form (`TableSettings.editFormId`): O's `FormRenderer` on the published
 * definition, one renderer per section and one Save bar for the whole form (it sends every section's edits), keyed by field key, as `PATCH …/rows/:rowId {values, expectedVersion, formVersionId}`: the server
 * validates the whole form and maps bound fields to columns through each field's `column`. Fields mapped to hidden
 * columns are not rendered and those mapped to read columns are read-only (`restrictDefinitionToAccess`).
 * `expectedVersion` is the row version the values were loaded from: a newer version from a refetch replaces the
 * values unless there are unsaved edits, which keep the old version so the server answers `version_conflict`.
 */
export function EditForm({
  tableId,
  detail,
  detailKey,
  version,
  fields,
}: {
  tableId: string;
  detail: RowDetailDTO;
  detailKey: readonly unknown[];
  version: FormVersionDTO;
  fields: DetailField[];
}) {
  const { workspaceId } = useOps();
  const platform = usePlatform();
  const qc = useQueryClient();
  const members = useMembers().active;
  const fullDefinition = React.useMemo(() => resolvePublishedDefinition(version, detail.columns), [version, detail.columns]);
  const visible = React.useMemo(() => new Set(fields.map((f) => f.col.key)), [fields]);
  const editable = React.useMemo(() => new Set(fields.filter((f) => f.mode === "edit").map((f) => f.col.key)), [fields]);
  const definition = React.useMemo(() => restrictDefinitionToAccess(fullDefinition as never, visible, editable) as unknown as FormDefinition, [fullDefinition, visible, editable]);
  const actor = useActor();
  const root = React.useMemo<FormRoot>(() => ({ row: detail.row.values, run: null, workflow: null, actor }), [detail.row.values, actor]);
  // The row version the form values were initialised from (what a save must expect), not the cache's latest
  const [baseVersion, setBaseVersionState] = React.useState(detail.row.version);
  // The same version in a ref: a save reads it when it leaves, so it carries the version of the save before it even when React has not rendered yet.
  const versionRef = React.useRef(detail.row.version);
  const setBaseVersion = React.useCallback((v: number) => {
    versionRef.current = v;
    setBaseVersionState(v);
  }, []);
  // A save is out: its own row change arriving by refetch (realtime) must not look like someone else's edit.
  const [busy, setBusy] = React.useState(false);
  // The published version's rules make rule calls in conditions and computed fields evaluate here too; the server stays authoritative.
  const form = useDefinitionForm({ definition, root, rules: version.rules, defaultValues: initialFormValues(definition, detail.row.values) as never });
  const memberOptions = React.useMemo(
    () => members.map((m) => ({ user_id: m.userId, name: m.fullName || m.email, role: m.role, email: m.email })),
    [members],
  );
  const files = React.useMemo<FormFiles>(() => {
    const ids = new Map(detail.columns.map((c) => [c.key, c.id]));
    return { tableId, rowId: detail.row.id, persisted: true, columnIdOf: (k) => ids.get(k) };
  }, [detail.columns, detail.row.id, tableId]);
  const dirty = form.formState.isDirty;
  const stale = detail.row.version > baseVersion && !busy;
  const loadRow = React.useCallback(() => {
    form.reset(initialFormValues(definition, detail.row.values) as never);
    setBaseVersion(detail.row.version);
  }, [form, definition, detail.row.values, detail.row.version, setBaseVersion]);
  React.useEffect(() => {
    // syncing the form to a newer server row is the point of this effect
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stale && !dirty) loadRow();
  }, [stale, dirty, loadRow]);
  // Save on change (Track R Task 58, `settings.save === "change"`): the same PATCH as Save, 400 ms after the last change. The answer's recomputed
  // values are set in the form only when nothing was typed since (the controller drops a late answer), and a changed `rulesVersion` reloads the rules.
  const [autoNote, setAutoNote] = React.useState<{ ok: boolean; text: string } | null>(null);
  const auto = autosaveOn(definition);
  // Manual-save forms: unsaved edits survive neither a tab close (beforeunload) nor an in-app link, so ask first.
  const unsaved = dirty && !auto;
  React.useEffect(() => {
    if (!unsaved) return;
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    const onClick = (e: MouseEvent) => {
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (a.getAttribute("target") === "_blank" || a.hasAttribute("download")) return;
      let to: URL;
      try {
        to = new URL(a.getAttribute("href")!, window.location.href);
      } catch {
        return;
      }
      if (to.origin !== window.location.origin || (to.pathname === window.location.pathname && to.search === window.location.search)) return;
      if (!window.confirm("You have unsaved changes on this record. Leave without saving?")) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [unsaved]);
  const { flush } = useAutosave<RowDTO>({
    form,
    enabled: auto && !stale,
    save: async (values) => {
      if (!(await form.trigger())) throw new AutosaveSkipped();
      return platform.patch<RowDTO>(`/v1/tables/${tableId}/rows/${detail.row.id}`, { values, expectedVersion: versionRef.current, formVersionId: version.id });
    },
    // every answer moves the row on the server, also one whose values are not applied because the user typed since
    onSaved: (updated) => {
      setBaseVersion(updated.version);
      setAutoNote({ ok: true, text: "Saved" });
    },
    onBusy: (b) => {
      setBusy(b);
      if (b) setAutoNote({ ok: true, text: "Saving…" });
    },
    apply: (updated) => {
      form.reset(initialFormValues(definition, updated.values) as never);
      // a server-only computed field has no browser preview: it shows the value the server answered with
      for (const [k, v] of Object.entries(updated.computed ?? {})) form.setValue(k as never, v as never, { shouldDirty: false });
      qc.setQueryData<RowDetailDTO>(detailKey, (d) => withSavedDetail(d, updated));
      invalidateGroups(qc, tableId);
      if (updated.rulesVersion !== undefined && version.rulesVersion !== undefined && updated.rulesVersion !== version.rulesVersion) {
        void qc.invalidateQueries({ queryKey: ["form", version.formId, "published"] });
      }
      return form.getValues() as Record<string, unknown>;
    },
    onError: (err) => {
      if (err instanceof PlatformHttpError && err.code === "version_conflict") {
        setAutoNote({ ok: false, text: "Someone else changed this record. Reload to see their version." });
        void qc.invalidateQueries({ queryKey: detailKey });
        return;
      }
      const errors = createErrorsFrom(err);
      applyServerErrors(form, err);
      setAutoNote({ ok: false, text: errors.message || "Could not save" });
    },
  });
  const [saving, setSaving] = React.useState<string | null>(null);
  const savingRef = React.useRef(false);
  const [notice, setNotice] = React.useState<Record<string, { ok: boolean; text: string }>>({});
  const say = (sectionId: string, ok: boolean, text: string) => setNotice((n) => ({ ...n, [sectionId]: { ok, text } }));
  const sendable = (section: FormDefinition["sections"][number]) => {
    type F = { type: string; column?: string; read_only?: boolean; fields?: F[] };
    const has = (fs: F[]): boolean =>
      fs.some((f) => (f.fields ? has(f.fields) : !!f.column && editable.has(f.column) && !f.read_only && !["display", "group", "computed"].includes(f.type)));
    return has((section.fields ?? []) as unknown as F[]);
  };

  // One save for the whole form: the server validates and writes every section together, so the form has one Save.
  const wholeForm = { id: "form", fields: definition.sections.flatMap((x) => x.fields ?? []) } as unknown as FormDefinition["sections"][number];
  const anySendable = definition.sections.some(sendable);
  const saveSection = async (section: FormDefinition["sections"][number]) => {
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      await saveSectionInner(section);
    } finally {
      savingRef.current = false;
    }
  };

  const saveSectionInner = async (section: FormDefinition["sections"][number]) => {
    const keys = (section.fields ?? []).map((f) => f.key);
    if (!(await form.trigger(keys as never, { shouldFocus: true }))) return say(section.id, false, "Fix the highlighted fields");
    if (!sendable(section)) return say(section.id, false, "Nothing here can be edited with your role.");
    // The server validates the WHOLE form on every save (required fields, rules across sections) and writes bound fields
    // by column itself, so the submission is every field's value keyed by field key, not one section's. An edit form
    // writes null for a bound field it is given no value for. Fields the caller cannot edit are read-only in the
    // definition (restrictDefinitionToAccess) and ignored by the server.
    const send = form.getValues() as Record<string, unknown>;
    setSaving(section.id);
    try {
      const updated = await platform.patch<RowDTO>(`/v1/tables/${tableId}/rows/${detail.row.id}`, {
        values: send,
        expectedVersion: versionRef.current,
        formVersionId: version.id,
      });
      // everything shown was saved: the form now holds the saved row
      setBaseVersion(updated.version);
      // Typing that happened while the PATCH was in flight is newer than what was sent: keep it (and dirty) over the reset.
      const now = form.getValues() as Record<string, unknown>;
      const typedSince = Object.keys(now).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(send[k]));
      form.reset(initialFormValues(definition, updated.values) as never);
      for (const k of typedSince) form.setValue(k as never, now[k] as never, { shouldDirty: true });
      qc.setQueryData<RowDetailDTO>(detailKey, (d) => withSavedDetail(d, updated));
      void qc.invalidateQueries({ queryKey: tk.activity(tableId, detail.row.id) });
      invalidateGroups(qc, tableId); // a grouped list behind this page: the row may have moved
      say(section.id, true, "Saved");
    } catch (err) {
      if (err instanceof PlatformHttpError && err.code === "version_conflict") {
        say(section.id, false, "Someone else changed this record. Reload to see their version.");
        void qc.invalidateQueries({ queryKey: detailKey });
        return;
      }
      const errors = createErrorsFrom(err);
      const applied = applyServerErrors(form, err) ?? {};
      const left = Object.keys(applied).filter((p) => !errorIsShown(definition, send, root, p));
      say(
        section.id,
        false,
        [errors.message, ...left.map((p) => `${fieldPathLabel(definition, p)}: ${applied[p] ?? ""}`)].filter(Boolean).join(". ") || "Could not save",
      );
    } finally {
      setSaving(null);
    }
  };

  // Discard unmounts the bar that holds the focused button: park the focus on the form instead of dropping it to <body>
  const top = React.useRef<HTMLDivElement>(null);
  return (
    // leaving a field sends an unsaved edit at once (save on change); the debounce still covers typing
    <div ref={top} tabIndex={-1} className="space-y-6 outline-none" onBlur={auto ? flush : undefined}>
      {stale && dirty && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-destructive/50 p-2 text-xs text-destructive">
          <span>Someone else changed this record while you were editing. Saving will be refused until you reload.</span>
          <Button type="button" size="xs" variant="outline" onClick={loadRow}>
            Discard my edits and reload
          </Button>
        </div>
      )}
      {autoNote && (
        <p role={autoNote.ok ? "status" : "alert"} className={autoNote.ok ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>
          {autoNote.text}
        </p>
      )}
      {definition.sections.map((section) => (
        <section key={section.id} aria-label={section.title || "Section"} data-testid="edit-form-section" className="space-y-3">
          {section.title && <h3 className={sectionTitleClass}>{section.title}</h3>}
          <FormRenderer form={form} definition={definition} root={root} mode="edit" workspaceId={workspaceId} files={files} members={memberOptions} sectionIds={[section.id]} />
          {!sendable(section) && <p className="text-right text-xs text-muted-foreground">Read-only for your role</p>}
        </section>
      ))}
      {/* always mounted, so a "Saved" that arrives with the bar is still announced */}
      <p role="status" className="sr-only">{notice.form?.ok ? notice.form.text : ""}</p>
      {!auto && anySendable && (unsaved || notice.form) && (
        <div role="group" aria-label="Save changes" className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 border-t bg-background pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {unsaved && <span className="text-sm text-muted-foreground">Unsaved changes</span>}
          {notice.form && (
            <span role={notice.form.ok ? undefined : "alert"} aria-hidden={notice.form.ok || undefined} className={notice.form.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
              {notice.form.text}
            </span>
          )}
          {unsaved && (
            <>
              <Button type="button" variant="outline" disabled={saving !== null} onClick={() => { loadRow(); setNotice({}); top.current?.focus({ preventScroll: true }); }}>
                Discard
              </Button>
              <Button type="button" disabled={saving !== null} onClick={() => void saveSection(wholeForm)}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
