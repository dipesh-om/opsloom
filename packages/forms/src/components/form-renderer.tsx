"use client";

// Renders a resolved FormDefinition (schema_version 3; resolveDefinition has applied column binding and access) in
// edit or read mode on React Hook Form (spec §2.13.10):
//
//   const form = useDefinitionForm({ definition, root, timeZone });
//   <form onSubmit={form.handleSubmit(submit)}><FormRenderer form={form} definition={…} root={…} mode="edit" … /></form>
//
// The resolver runs the shared validator (validateForm without server checks), so submit is blocked with the same
// messages the server returns; on a 422 `invalid_form`, applyServerErrors(form, err) puts the server's errors on
// the fields (steps mode then jumps to the first step with one).
//
// Layouts `single` | `steps` (wizard: Next validates the step's visible fields; the host's submit button acts as
// Next until the last step) | `tabs`; sections of 1–3 columns with field widths; hidden fields; read_only_if;
// computed values (JSONLogic here, Functions through the injected `runFunction`); dependent (options_by) and
// API-sourced options; verification fields; link search through `linkOptions`; form actions (useFormActions).
// Calls go through the injected executor (`execute` prop → <IntegrationProvider> → POST /v1/integrations/execute).
//
// Visibility is recomputed from the live values; invisible fields aren't rendered but keep their values
// (the server drops them).
import * as React from "react";
import { Controller, useWatch, type FieldErrors, type UseFormReturn } from "react-hook-form";
import { AlertCircleIcon, CheckCircle2Icon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, Loader2Icon, ZapIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { cn } from "@wb/ui/lib/utils";
import { resolvePath } from "../logic/logic";
import { linkFilterKey, resolveLinkFilter } from "../logic/link-filter";
import { fieldOptions, formScope, isRequired, browserPasses as passes, visibleFields } from "../logic/evaluate";
import { fieldRules } from "../logic/types";
import type { FormAction, FormDefinition, FormErrors, FormField, FormLayout, FormRoot, FormSection } from "../logic/types";
import { chosenAfterErrors, isCollapsible, isEmptyValue, sectionOpen, collapsedLabel } from "../logic/collapsed";
import { CollapsedSection } from "./collapsed-section";
import { FieldShell } from "./field-shell";
import { FormFilesProvider } from "./file-context";
import type { FormFiles } from "./file-target";
import { FieldWidget } from "./fields/dispatch";
import { fieldId, sameOption } from "./fields/shared";
import { FormRuntimeProvider, type FormRuntime, type LinkOptionsFn, type RunFunctionFn } from "./form-runtime";
import { useResolvedExecutor, type ExecuteFn, type RowRef } from "./integrations";
import { clientErrors, flattenFieldErrors } from "./resolver";
import { LINK_FILTER_CHANGED, VERIFICATION_CHANGED, formatMs, isButton, isOnLoad, referencedFormKeys, verificationCheck } from "./runtime";
import type { PanelData } from "./panel-view";
import { useFormActions, type ActionStatus, type FormActionsApi } from "./use-form-actions";
import type { FormValues, MemberOption } from "./types";
import { sectionTitleClass } from "@wb/ui/lib/typography";

export type StepInfo = {
  index: number;
  count: number;
  isFirst: boolean;
  isLast: boolean;
  title: string;
  back: () => void;
  /** Validates the current step; moves on when it's valid. */
  next: () => Promise<boolean>;
};

export type FormRendererProps = {
  /** A resolved definition (resolveDefinition). */
  definition: FormDefinition;
  /** Condition root: { row, run, workflow, actor } (the renderer adds `form`, and `item` inside group rows). */
  root: FormRoot;
  mode: "edit" | "read";
  workspaceId: string;
  /** Where file fields upload (the form's table and row, see `FormFiles`). Without it a file field cannot upload. */
  files?: FormFiles;
  /** Workspace members for member fields. */
  members: MemberOption[];
  /** The RHF instance from useDefinitionForm(). */
  form: UseFormReturn<FormValues>;
  /** Extra errors by path (e.g. unshown server errors). RHF errors win for the same path. */
  errors?: FormErrors;
  /** Executor for actions, verification and API-sourced options (default: IntegrationProvider, else HTTP). */
  execute?: ExecuteFn;
  /** The existing row the form is for: calls are logged with it (default: the provider's, else none). */
  rowRef?: RowRef | null;
  /** Overrides definition.settings.layout (read mode always renders single). */
  layout?: FormLayout;
  /**
   * Steps layout: the host renders Back/Next itself (e.g. in a dialog footer). When set, the renderer hides its
   * own step navigation and reports the step state here.
   */
  onStepChange?: (step: StepInfo | null) => void;
  /** Run form actions (default: in edit mode). */
  actionsEnabled?: boolean;
  /**
   * Render only these sections of `definition` (layout is then single). Visibility, computed values, actions
   * and verification still see the whole definition — e.g. the record page renders one renderer per section,
   * each with its own Save.
   */
  sectionIds?: string[];
  /**
   * An actions runner the host owns (`useFormActions(definition, form, root, …)` with the full definition),
   * shared by several renderers over one form. When set, this renderer doesn't run actions itself.
   */
  formActions?: FormActionsApi;
  /** Runs pinned Functions (computed `rules.function`); the host injects L's browser function host. */
  runFunction?: RunFunctionFn;
  /** The host's reads for `panel` fields (link, view); action panels read the actions runner instead. */
  panelData?: PanelData;
  /** Row search for link fields: rows of `tableId` matching `q`. */
  linkOptions?: LinkOptionsFn;
  /** Workspace time zone for today/now (default "UTC"); pass the same one to useDefinitionForm. */
  timeZone?: string;
  className?: string;
};

const VALUE_LESS = new Set(["display", "computed", "panel"]);
/** Computed Functions re-run after this pause in typing. */
const FUNCTION_DEBOUNCE_MS = 300;

/** The paths of RHF errors set by applyServerErrors (type "server"), sorted. */
function serverErrorPaths(errors: FieldErrors<FormValues> | undefined, prefix = "", out: string[] = []): string[] {
  for (const [key, node] of Object.entries((errors ?? {}) as Record<string, unknown>)) {
    if (!node || typeof node !== "object" || key === "ref") continue;
    const path = key === "root" ? prefix : prefix ? `${prefix}.${key}` : key;
    if ((node as { type?: unknown }).type === "server" && typeof (node as { message?: unknown }).message === "string") out.push(path);
    else if (key !== "root") serverErrorPaths(node as FieldErrors<FormValues>, path, out);
  }
  return out.sort();
}

export function FormRenderer(props: FormRendererProps) {
  const { definition, root, mode, workspaceId, members, className, form, runFunction, linkOptions } = props;
  const timeZone = props.timeZone ?? "UTC";
  const { execute, rowRef } = useResolvedExecutor(props.execute, props.rowRef);

  const watched = useWatch({ control: form.control }) as FormValues | undefined;
  const values = React.useMemo(() => (watched ?? {}) as FormValues, [watched]);
  const fs = React.useMemo(() => formScope(definition, values, root), [definition, root, values]);
  const visible = React.useMemo(() => visibleFields(definition, values, root), [definition, values, root]);
  const rhfErrors = flattenFieldErrors(form.formState.errors);
  const errs: FormErrors = { ...(props.errors ?? {}), ...rhfErrors };
  const edit = mode === "edit";

  // ---- computed Functions (rules.function) through the injected host ------------------------------------------
  // Their values are shown and seen by templates; the service recomputes them on submit (the browser value is
  // ignored). Without a host they have no value, like validateForm without the computeFunction hook.
  const fnFields = React.useMemo(
    () => (definition.sections ?? []).flatMap((s) => s.fields ?? []).filter((f) => f.type === "computed" && fieldRules(f).function),
    [definition],
  );
  const [fnValues, setFnValues] = React.useState<Record<string, unknown>>({});
  const fnScope = React.useRef(fs.scope);
  React.useEffect(() => {
    fnScope.current = fs.scope;
  });
  const fnSig = fnFields.length && runFunction ? JSON.stringify(fs.input) : "";
  React.useEffect(() => {
    if (!runFunction || fnFields.length === 0) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const out: Record<string, unknown> = {};
      for (const f of fnFields) {
        try {
          const v = await runFunction(fieldRules(f).function!, fnScope.current);
          if (v !== null && v !== undefined) out[f.key] = v;
        } catch {
          // A failing Function leaves the field without a value (the service reports it on submit).
        }
      }
      if (!cancelled) setFnValues(out);
    }, FUNCTION_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [fnSig, fnFields, runFunction]);
  const input = React.useMemo(
    () => (fnFields.length && runFunction ? { ...fs.input, ...fnValues } : fs.input),
    [fs.input, fnValues, fnFields.length, runFunction],
  );
  const scope = React.useMemo(() => (input === fs.input ? fs.scope : { ...fs.scope, form: input }), [fs.scope, fs.input, input]);

  const ownActions = useFormActions(definition, form, root, {
    execute,
    workspaceId,
    rowRef,
    enabled: edit && props.actionsEnabled !== false && !props.formActions,
  });
  const actions = props.formActions ?? ownActions;
  const sectionIds = props.sectionIds;
  // The top-level fields this renderer shows (bookkeeping below only touches these, so several renderers
  // over one form don't fight).
  const ownFields = React.useMemo(
    () => (definition.sections ?? []).filter((s) => !sectionIds || sectionIds.includes(s.id)).flatMap((s) => s.fields ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [definition, sectionIds?.join("|")],
  );

  // ---- verification bookkeeping ---------------------------------------------------------------------------
  const verifiedInputs = React.useRef(new Map<string, string>());
  const [verifyNotes, setVerifyNotes] = React.useState<Record<string, string>>({});
  const setVerifyNote = React.useCallback((path: string, note: string | null) => {
    setVerifyNotes((n) => {
      if ((n[path] ?? null) === note) return n;
      const next = { ...n };
      if (note === null) delete next[path];
      else next[path] = note;
      return next;
    });
  }, []);

  // When the rendered verificationInputs change after a verification, clear it (the service would reject it).
  React.useEffect(() => {
    if (!edit) return;
    for (const f of ownFields) {
      if (f.type !== "verification") continue;
      const next = verificationCheck(f, values[f.key], scope, verifiedInputs.current.get(f.key));
      if (next.snapshot === undefined) verifiedInputs.current.delete(f.key);
      else verifiedInputs.current.set(f.key, next.snapshot);
      if (next.clear) {
        form.setValue(f.key, null, { shouldDirty: true });
        setVerifyNote(f.key, VERIFICATION_CHANGED);
      }
    }
  }, [edit, ownFields, values, scope, form, setVerifyNote]);

  // Dependent options: when the parent changes and the child's value is no longer offered, clear it.
  const parentSigs = React.useRef<Record<string, string> | null>(null);
  React.useEffect(() => {
    if (!edit) return;
    const next: Record<string, string> = {};
    for (const f of ownFields) {
      const rules = fieldRules(f);
      const ob = rules.options_by;
      if (!ob || (f.type !== "select" && f.type !== "multiselect")) continue;
      next[f.key] = JSON.stringify(values[ob.field] ?? null);
      if (!parentSigs.current || parentSigs.current[f.key] === next[f.key]) continue;
      const allowed = fieldOptions(rules, scope);
      const cur = values[f.key];
      if (f.type === "select") {
        if (cur !== null && cur !== undefined && cur !== "" && !allowed.some((o) => sameOption(o.value, cur))) {
          form.setValue(f.key, null, { shouldDirty: true });
        }
      } else if (Array.isArray(cur)) {
        const kept = cur.filter((v) => allowed.some((o) => sameOption(o.value, v)));
        if (kept.length !== cur.length) form.setValue(f.key, kept, { shouldDirty: true });
      }
    }
    parentSigs.current = next;
  }, [edit, ownFields, values, scope, form]);

  // Filtered links: when the fields a link_filter reads change, a picked row may no longer match, so clear it and say why.
  const filterSigs = React.useRef<Record<string, string> | null>(null);
  React.useEffect(() => {
    if (!edit) return;
    const next: Record<string, string> = {};
    for (const f of ownFields) {
      const lf = fieldRules(f).link_filter;
      if (lf === undefined || f.type !== "link") continue;
      next[f.key] = linkFilterKey(resolveLinkFilter(lf, (scope as { form?: Record<string, unknown> }).form));
      if (!filterSigs.current || filterSigs.current[f.key] === next[f.key]) continue;
      const cur = values[f.key];
      if (cur !== null && cur !== undefined && cur !== "" && !(Array.isArray(cur) && cur.length === 0)) {
        form.setValue(f.key, null, { shouldDirty: true });
        setVerifyNote(f.key, LINK_FILTER_CHANGED);
      }
    }
    filterSigs.current = next;
  }, [edit, ownFields, values, scope, form, setVerifyNote]);

  // Hidden fields start from their prefill/default (the server doesn't apply defaults to editable fields).
  React.useEffect(() => {
    if (!edit) return;
    for (const f of ownFields) {
      if (!f.hidden || VALUE_LESS.has(f.type) || f.type === "group") continue;
      if (form.getValues(f.key) !== undefined) continue;
      let v: unknown;
      if (f.prefill) v = resolvePath(root, f.prefill);
      if ((v === undefined || v === null) && Object.prototype.hasOwnProperty.call(f, "default")) v = f.default;
      if (v !== undefined && v !== null) form.setValue(f.key, v, { shouldDirty: false });
    }
  }, [edit, ownFields, root, form]);

  const runtime: FormRuntime = {
    definition,
    root,
    workspaceId,
    execute,
    rowRef,
    form,
    actions,
    linkOptions,
    runFunction,
    panelData: props.panelData,
    timeZone,
    verifiedInputs,
    verifyNotes,
    setVerifyNote,
  };

  // ---- sections and layout --------------------------------------------------------------------------------
  const visibleSections = (definition.sections ?? []).filter(
    (s) => passes(s.visible_if, scope) && (s.fields ?? []).some((f) => visible.has(f.key) && !(edit && f.hidden)),
  );
  const sections = sectionIds ? visibleSections.filter((s) => sectionIds.includes(s.id)) : visibleSections;
  const requested = mode === "read" || sectionIds ? "single" : (props.layout ?? definition.settings?.layout ?? "single");
  const layout: FormLayout = sections.length < 2 ? "single" : requested;
  const buttonActions = actions.actions.filter(isButton);
  const actionHome = React.useMemo(() => {
    // A button action shows after the section holding the first field its inputs reference (else the last).
    const home = new Map<string, string>();
    for (const a of buttonActions) {
      const keys = referencedFormKeys(a.inputs ?? {});
      const s = visibleSections.find((sec) => (sec.fields ?? []).some((f) => keys.includes(f.key)));
      home.set(a.id, (s ?? visibleSections[visibleSections.length - 1])?.id ?? "");
    }
    return home;
  }, [buttonActions, visibleSections]);

  // the person's own open/close choice per collapsed section, and each one's required-empty count at first render
  const [chosen, setChosen] = React.useState<Record<string, boolean>>({});
  const initialRequiredEmpty = React.useRef<Record<string, number>>({});
  const uid = React.useId();

  const errorsIn = (section: FormSection) =>
    (section.fields ?? []).filter((f) => Object.keys(errs).some((p) => p === f.key || p.startsWith(`${f.key}.`))).length;

  const renderFields = (section: FormSection) => {
    const fields = (section.fields ?? []).filter((f) => visible.has(f.key) && !(edit && f.hidden));
    const columns = Math.min(Math.max(Number(section.columns ?? 1), 1), 3);
    const sectionActions = buttonActions.filter((a) => actionHome.get(a.id) === section.id);
    return (
      <>
        <div className="grid grid-cols-1 gap-x-4 gap-y-3.5 sm:grid-cols-6">
          {fields.map((field) => (
            <FieldCell
              key={field.key}
              field={field}
              columns={columns}
              mode={mode}
              readOnly={fs.readOnly.has(field.key) || !!field.read_only || field.type === "computed"}
              overlaid={input[field.key]}
              scope={scope}
              errs={errs}
              form={form}
              workspaceId={workspaceId}
              members={members}
              actions={actions}
            />
          ))}
        </div>
        {edit && sectionActions.length > 0 && <ActionsBar actions={sectionActions} api={actions} scope={scope} />}
      </>
    );
  };

  const sectionHeader = (section: FormSection) =>
    (section.title || section.description) && (
      <div className="space-y-0.5">
        {section.title && <h3 className={sectionTitleClass}>{section.title}</h3>}
        {section.description && <p className="text-xs text-muted-foreground">{section.description}</p>}
      </div>
    );

  // on_load status lines show once: above the first visible section.
  const showsLoad = !sectionIds || (!!visibleSections[0] && sectionIds.includes(visibleSections[0].id));
  const loadStatus = (showsLoad ? actions.actions : [])
    .filter(isOnLoad)
    .map((a) => ({ a, st: actions.status[a.id] }))
    .filter((x) => x.st && x.st.state !== "idle");

  let body: React.ReactNode;
  const erroredSections: string[] = [];
  if (layout === "steps") {
    body = (
      <StepsLayout
        sections={sections}
        form={form}
        definition={definition}
        root={root}
        timeZone={timeZone}
        errs={errs}
        serverSig={[...serverErrorPaths(form.formState.errors), ...Object.keys(props.errors ?? {}).sort()].join("|")}
        renderFields={renderFields}
        sectionHeader={sectionHeader}
        errorsIn={errorsIn}
        onStepChange={props.onStepChange}
      />
    );
  } else if (layout === "tabs") {
    body = <TabsLayout sections={sections} renderFields={renderFields} errorsIn={errorsIn} />;
  } else {
    body = sections.map((section) => {
      if (!isCollapsible(section as never, { mode, layout, sectionIds })) {
        return (
          <section key={section.id} className="space-y-3" data-section={section.id}>
            {sectionHeader(section)}
            {renderFields(section)}
          </section>
        );
      }
      const shown = (section.fields ?? []).filter((f) => visible.has(f.key) && !(edit && f.hidden));
      // Counted once, when the section first renders: typing into a field must not open or close a section under the cursor.
      initialRequiredEmpty.current[section.id] ??= shown.filter((f) => isRequired(f, scope) && isEmptyValue(values[f.key])).length;
      const errors = errorsIn(section);
      const chosenOpen = chosen[section.id];
      // an error always opens it; otherwise the person's own choice wins, then the first-render rule
      const open = sectionOpen({ chosen: chosenOpen, requiredEmpty: initialRequiredEmpty.current[section.id]!, errors });
      if (errors > 0) erroredSections.push(section.id);
      return (
        <section key={section.id} data-section={section.id}>
          <CollapsedSection id={`${uid}-${section.id}`} label={collapsedLabel(section as never, shown.length)} open={open} onToggle={() => setChosen((c) => ({ ...c, [section.id]: !open }))}>
            {section.description && <p className="text-xs text-muted-foreground">{section.description}</p>}
            {renderFields(section)}
          </CollapsedSection>
        </section>
      );
    });
  }

  // A section an error opened stays open once the error clears, so it does not snap shut under the person fixing it.
  const erroredKey = erroredSections.join("|");
  React.useEffect(() => {
    if (erroredKey) setChosen((c) => chosenAfterErrors(c, erroredKey.split("|")));
  }, [erroredKey]);

  return (
    <FormRuntimeProvider value={runtime}>
      <FormFilesProvider value={props.files ?? null}>
        <div className={cn("space-y-5", className)} data-mode={mode} data-layout={layout}>
          {loadStatus.map(({ a, st }) => (
            <StatusLine key={a.id} status={st!} />
          ))}
          {body}
        </div>
      </FormFilesProvider>
    </FormRuntimeProvider>
  );
}

// ---- one field ------------------------------------------------------------------------------------------------

function FieldCell({
  field,
  columns,
  mode,
  readOnly,
  overlaid,
  scope,
  errs,
  form,
  workspaceId,
  members,
  actions,
}: {
  field: FormField;
  columns: number;
  mode: "edit" | "read";
  readOnly: boolean;
  overlaid: unknown;
  scope: Record<string, unknown>;
  errs: FormErrors;
  form: UseFormReturn<FormValues>;
  workspaceId: string;
  members: MemberOption[];
  actions: FormActionsApi;
}) {
  const required = isRequired(field, scope);
  const id = fieldId(field.key);
  const error = errs[field.key];
  const edit = mode === "edit";
  const shown = readOnly && !field.read_only ? { ...field, read_only: true } : field;
  const st = edit ? actions.statusForField(field.key) : null;
  return (
    <FieldShell
      id={id}
      label={field.type === "display" && !field.label ? undefined : (field.label ?? field.key)}
      help={edit ? field.help : undefined}
      error={edit ? error : undefined}
      required={edit && required && !readOnly}
      width={field.width as "full" | "half" | "third" | undefined}
      columns={columns}
    >
      <Controller
        control={form.control}
        name={field.key}
        render={({ field: rhf }) => (
          <FieldWidget
            field={shown}
            // Read-only and computed fields show the overlaid value (prefill/default/expression), not the input.
            value={readOnly && field.type !== "group" ? overlaid : rhf.value}
            onChange={rhf.onChange}
            onBlur={rhf.onBlur}
            error={error}
            required={required}
            mode={mode}
            workspaceId={workspaceId}
            members={members}
            path={field.key}
            errors={errs}
            scope={scope}
            id={id}
            describedBy={edit && error ? `${id}-error` : edit && field.help ? `${id}-help` : undefined}
            labelledBy={field.type === "display" && !field.label ? undefined : `${id}-label`}
            control={form.control}
          />
        )}
      />
      {st && <StatusLine status={st.status} />}
    </FieldShell>
  );
}

function StatusLine({ status }: { status: ActionStatus }) {
  if (status.state === "idle") return null;
  const ms = status.duration_ms !== undefined ? ` · ${formatMs(status.duration_ms)}` : "";
  return (
    <p
      className={cn(
        "flex items-center gap-1 text-xs",
        status.state === "error" ? "text-destructive" : status.state === "ok" ? "text-success-foreground" : "text-muted-foreground",
      )}
      role="status"
      aria-live="polite"
      data-action-status={status.state}
    >
      {status.state === "running" ? (
        <Loader2Icon className="size-3 animate-spin" />
      ) : status.state === "ok" ? (
        <CheckCircle2Icon className="size-3" />
      ) : (
        <AlertCircleIcon className="size-3" />
      )}
      <span className="truncate">
        {status.message}
        {status.state !== "running" && <span className="text-muted-foreground">{ms}</span>}
      </span>
    </p>
  );
}

function ActionsBar({ actions, api, scope }: { actions: FormAction[]; api: FormActionsApi; scope: Record<string, unknown> }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-dashed bg-muted/30 px-2.5 py-2">
      {actions.map((a) => {
        const st = api.status[a.id];
        const blocked = a.when !== undefined && a.when !== null && !passes(a.when, scope);
        return (
          <span key={a.id} className="flex min-w-0 items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={blocked || st?.state === "running"} onClick={() => void api.run(a.id)} data-action={a.id}>
              {st?.state === "running" ? <Loader2Icon className="animate-spin" /> : <ZapIcon />}
              {a.label || a.operation}
            </Button>
            {st && st.state !== "running" && <StatusLine status={st} />}
          </span>
        );
      })}
    </div>
  );
}

// ---- steps ----------------------------------------------------------------------------------------------------

function StepsLayout({
  sections,
  form,
  definition,
  root,
  timeZone,
  errs,
  serverSig,
  renderFields,
  sectionHeader,
  errorsIn,
  onStepChange,
}: {
  sections: FormSection[];
  form: UseFormReturn<FormValues>;
  definition: FormDefinition;
  root: FormRoot;
  timeZone: string;
  errs: FormErrors;
  /** The paths of server errors (applyServerErrors, the `errors` prop); a change jumps to the first bad step. */
  serverSig: string;
  renderFields: (s: FormSection) => React.ReactNode;
  sectionHeader: (s: FormSection) => React.ReactNode;
  errorsIn: (s: FormSection) => number;
  onStepChange?: (s: StepInfo | null) => void;
}) {
  const [rawIndex, setIndex] = React.useState(0);
  const [done, setDone] = React.useState<Set<string>>(() => new Set());
  const [checked, setChecked] = React.useState<Set<string>>(() => new Set());
  const index = Math.min(rawIndex, sections.length - 1);
  const current = sections[index];
  const isLast = index === sections.length - 1;
  const wrapper = React.useRef<HTMLDivElement>(null);

  const stepKeys = React.useCallback(
    (s: FormSection) => (s.fields ?? []).filter((f) => !VALUE_LESS.has(f.type) && !f.hidden).map((f) => f.key),
    [],
  );

  /** Client check of one step's visible fields (validateForm directly, so it works whatever resolver the form has). */
  const validate = React.useCallback(
    async (s: FormSection): Promise<boolean> => {
      const keys = stepKeys(s);
      const all = await clientErrors(definition, form.getValues(), root, { timeZone });
      const mine = Object.entries(all).filter(([p]) => keys.some((k) => p === k || p.startsWith(`${k}.`)));
      form.clearErrors(keys as never[]);
      mine.forEach(([p, message], i) => form.setError(p as never, { type: "validate", message }, { shouldFocus: i === 0 }));
      return mine.length === 0;
    },
    [definition, root, timeZone, form, stepKeys],
  );

  // After a failed Next, re-check that step as the user types (like RHF's post-submit revalidation).
  const watched = useWatch({ control: form.control });
  React.useEffect(() => {
    if (current && checked.has(current.id)) void validate(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watched]);

  const goTo = React.useCallback((i: number) => {
    setIndex(i);
    wrapper.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const next = React.useCallback(async (): Promise<boolean> => {
    if (!current) return false;
    const ok = await validate(current);
    setChecked((c) => new Set(c).add(current.id));
    if (!ok) return false;
    setDone((d) => new Set(d).add(current.id));
    if (!isLast) goTo(index + 1);
    return true;
  }, [current, validate, isLast, index, goTo]);
  const back = React.useCallback(() => goTo(Math.max(0, index - 1)), [goTo, index]);

  // The host's submit button (or Enter) acts as Next until the last step.
  const latest = React.useRef({ isLast, next });
  React.useEffect(() => {
    latest.current = { isLast, next };
  });
  React.useEffect(() => {
    const el = wrapper.current?.closest("form");
    if (!el) return;
    const onSubmit = (e: Event) => {
      if (latest.current.isLast) return;
      e.preventDefault();
      e.stopPropagation();
      void latest.current.next();
    };
    el.addEventListener("submit", onSubmit);
    return () => el.removeEventListener("submit", onSubmit);
  }, []);

  // A failed submit with nothing wrong on this step, or new server errors (applyServerErrors, or the `errors`
  // prop): jump to the first step with errors.
  const { submitCount } = form.formState;
  const lastSubmit = React.useRef(submitCount);
  React.useEffect(() => {
    const submitted = submitCount !== lastSubmit.current;
    lastSubmit.current = submitCount;
    if (!current) return;
    if (submitted && errorsIn(current) > 0) return;
    if (!submitted && serverSig === "") return;
    const target = sections.findIndex((s) => errorsIn(s) > 0);
    if (target >= 0 && target !== index) goTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submitCount, serverSig]);

  // Report the step to a host that renders its own navigation.
  const report = React.useRef(onStepChange);
  React.useEffect(() => {
    report.current = onStepChange;
  });
  const title = current?.title || `Step ${index + 1}`;
  React.useEffect(() => {
    report.current?.({ index, count: sections.length, isFirst: index === 0, isLast, title, back, next });
  }, [index, sections.length, isLast, title, back, next]);
  // Leaving steps mode (e.g. a conditional section hid, leaving one): the host drops its Back/Next.
  React.useEffect(() => () => report.current?.(null), []);

  if (!current) return null;
  return (
    <div ref={wrapper} className="space-y-5" data-step={index}>
      <ol className="flex items-center gap-2" aria-label="Steps">
        {sections.map((s, i) => {
          const state = i === index ? "current" : done.has(s.id) && i < index ? "done" : i < index ? "done" : "todo";
          const bad = checked.has(s.id) && errorsIn(s) > 0 && i !== index;
          return (
            <li key={s.id} className={cn("flex min-w-0 items-center gap-2", i < sections.length - 1 && "flex-1")}>
              <button
                type="button"
                onClick={async () => {
                  if (i <= index) return goTo(i);
                  // Forward: every step up to the target must pass.
                  for (let j = index; j < i; j++) {
                    if (!(await validate(sections[j]))) {
                      setChecked((c) => new Set(c).add(sections[j].id));
                      return goTo(j);
                    }
                    setDone((d) => new Set(d).add(sections[j].id));
                  }
                  goTo(i);
                }}
                aria-current={i === index ? "step" : undefined}
                className="group flex min-w-0 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums",
                    state === "current" && "border-primary bg-primary text-primary-foreground",
                    state === "done" && "border-primary/40 bg-primary/10 text-primary",
                    state === "todo" && "bg-background text-muted-foreground",
                    bad && "border-destructive bg-destructive/10 text-destructive",
                  )}
                >
                  {state === "done" && !bad ? <CheckIcon className="size-3.5" /> : i + 1}
                </span>
                <span
                  className={cn(
                    "truncate text-sm",
                    state === "current" ? "font-semibold text-foreground" : "text-muted-foreground group-hover:text-foreground",
                  )}
                >
                  {s.title || `Step ${i + 1}`}
                </span>
              </button>
              {i < sections.length - 1 && <span className={cn("h-px min-w-4 flex-1", i < index ? "bg-primary/40" : "bg-border")} />}
            </li>
          );
        })}
      </ol>
      <section className="space-y-3" data-section={current.id}>
        {current.description && <p className="-mt-2 text-xs text-muted-foreground">{current.description}</p>}
        {!current.description && sectionHeader({ ...current, title: "" })}
        {renderFields(current)}
      </section>
      {!onStepChange && (
        <div className="flex items-center gap-2 border-t pt-3">
          <Button type="button" variant="outline" size="sm" onClick={back} disabled={index === 0}>
            <ChevronLeftIcon />
            Back
          </Button>
          <span className="flex-1 text-center text-xs text-muted-foreground tabular-nums">
            Step {index + 1} of {sections.length}
          </span>
          {!isLast ? (
            <Button type="button" size="sm" onClick={() => void next()} data-step-next>
              Next
              <ChevronRightIcon />
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">Last step</span>
          )}
        </div>
      )}
    </div>
  );
}

// ---- tabs -----------------------------------------------------------------------------------------------------

function TabsLayout({
  sections,
  renderFields,
  errorsIn,
}: {
  sections: FormSection[];
  renderFields: (s: FormSection) => React.ReactNode;
  errorsIn: (s: FormSection) => number;
}) {
  const [tab, setTab] = React.useState(sections[0]?.id ?? "");
  const active = sections.some((s) => s.id === tab) ? tab : (sections[0]?.id ?? "");
  return (
    <Tabs value={active} onValueChange={setTab} className="gap-4">
      <TabsList variant="line" className="h-8 w-full justify-start border-b p-0">
        {sections.map((s, i) => {
          const n = errorsIn(s);
          return (
            <TabsTrigger key={s.id} value={s.id} className="h-8 flex-none rounded-none border-0 border-b-2 border-transparent px-3 data-[state=active]:border-primary data-[state=active]:shadow-none">
              {s.title || `Tab ${i + 1}`}
              {n > 0 && (
                <span className="ml-1 inline-flex size-5 items-center justify-center rounded-full bg-destructive text-xs font-semibold text-white">{n}<span className="sr-only"> errors</span></span>
              )}
            </TabsTrigger>
          );
        })}
      </TabsList>
      {sections.map((s) => (
        <TabsContent key={s.id} value={s.id} forceMount className="space-y-3 data-[state=inactive]:hidden" data-section={s.id}>
          {s.description && <p className="text-xs text-muted-foreground">{s.description}</p>}
          {renderFields(s)}
        </TabsContent>
      ))}
    </Tabs>
  );
}
