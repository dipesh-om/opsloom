"use client";

import * as React from "react";
import { invalidateMyTasks } from "./tasks-cache";
import { useQueryClient } from "@tanstack/react-query";
import type { UseFormReturn } from "react-hook-form";
import { toast } from "sonner";
import {
  PlatformHttpError,
  uuidv7,
  type AvailableTransitionDTO,
  type FormVersionDTO,
  type RowDetailDTO,
  type RowDTO,
  type RunSummaryDTO,
  type TransitionRequest,
  type TransitionResult,
} from "@wb/types";
import type { FormRoot } from "@wb/types";
import type { FormDefinition } from "@wb/forms/logic";
import { Button } from "@wb/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@wb/ui/components/dialog";
import { usePlatform } from "../platform/react";
import { ActionMove } from "./action-move";
import { actionReducer, canPress, confirmsWarnings, initialActionView } from "./action-outcome";
import { ActionPreview } from "./action-preview";
import { ActionProblems } from "./action-problems";
import { checklistFrom, isBlocked, type ChecklistItem } from "./checklist";
import { confirmReducer, initialConfirm, type ConfirmState } from "./confirm-guard";
import { useFormsKit } from "./forms-kit";
import { createPanelData } from "./panel-data";
import { tk } from "./keys";
import { invalidateGroups } from "./group-cache";
import { columnsGate } from "./bound-definition";
import { ColumnsGateNotice } from "./columns-error";
import { useLinkOptions } from "./use-link-options";
import { usePressArming } from "./use-press-arming";
import { latestOf, previewOutcome, fieldToRevalidate } from "./preview-state";
import { versionAfterRefusal } from "./row-version";
import { buildTransitionBody } from "./transition-body";
import { useMembers, useTableMeta } from "./use-table-query";

export interface TakeActionDialogProps {
  run: RunSummaryDTO;
  transition: AvailableTransitionDTO;
  /** The record the run is bound to; omit for a standalone run (no expectedVersion is sent, no row is refetched). */
  row?: RowDTO | null;
  /** Workspace for the member list; falls back to the table's when the run is bound. */
  workspaceId?: string;
  /** Called after a successful commit or when the dialog is dismissed (`committed` tells which). */
  onDone: (committed: boolean) => void;
}

const requestUrl = (runId: string, key: string) => `/v1/runs/${runId}/transitions/${key}`;

type MemberOption = { user_id: string; name: string; role: string; email: string };

/** What the dialog reads from its form step (the form lives in `FormStep`). */
type FormHandle = {
  form: UseFormReturn<Record<string, unknown>>;
  /** Clears server errors, then runs client validation. */
  validate: () => Promise<boolean>;
  /** Puts an `invalid_form` error's paths on the form's fields; returns the message for what no rendered field shows. */
  showErrors: (err: PlatformHttpError) => string;
  /** Focuses the first field `showErrors` marked. */
  focusFirstError: () => void;
};

/** The transition's form bound to the run's table: a column-bound field gets its type, options and link target from the column, so it waits for the table's columns (a standalone run has none to wait for). */
function FormStep({ version, run, onShown, ...rest }: { version: FormVersionDTO; run: RunSummaryDTO; row?: RowDTO | null; workspaceId: string; members: MemberOption[]; handle: React.MutableRefObject<FormHandle | null>; /** Tells the dialog whether the form is on screen (the action stays off until it is). */ onShown: (shown: boolean) => void }) {
  const { resolveDefinition } = useFormsKit();
  const meta = useTableMeta(run.tableId ?? "");
  const columns = meta.data?.columns;
  const definition = React.useMemo(
    () => (columns ? resolveDefinition(version.definition as never, [...columns]) : (version.definition as unknown as FormDefinition)),
    [resolveDefinition, version.definition, columns],
  );
  const gate = columnsGate({ tableId: run.tableId ?? "", hasColumns: !!columns, isError: meta.isError, isFetching: meta.isFetching });
  const shown = gate === "none" || gate === "ready";
  React.useEffect(() => {
    onShown(shown);
    return () => onShown(false);
  }, [shown, onShown]);
  // With no columns the form is not shown at all: a raw definition would leave a column-bound link field without its target table.
  if (gate === "loading" || gate === "error") return <ColumnsGateNotice gate={gate} onRetry={() => void meta.refetch()} />;
  return <FormStepBody definition={definition} run={run} {...rest} />;
}

function FormStepBody({
  definition,
  run,
  row,
  workspaceId,
  members,
  handle,
}: {
  definition: FormDefinition;
  run: RunSummaryDTO;
  row?: RowDTO | null;
  workspaceId: string;
  members: MemberOption[];
  handle: React.MutableRefObject<FormHandle | null>;
}) {
  const { FormRenderer, useDefinitionForm, applyServerErrors, errorIsShown, actor } = useFormsKit();
  const tableId = run.tableId ?? "";
  const columns = useTableMeta(tableId).data?.columns;
  // File fields upload to the run's row (the transition's form edits an existing row, so its files can be downloaded too).
  const files = React.useMemo(() => {
    if (!row?.id || !tableId || !columns) return undefined;
    const ids = new Map(columns.map((c) => [c.key, c.id]));
    // userId scopes a photo checklist field's device copies (form:<record scope>:<fieldPath>) to the signed-in user.
    return { tableId, rowId: row.id, persisted: true, userId: actor?.id ?? undefined, columnIdOf: (k: string) => ids.get(k) };
  }, [row?.id, tableId, columns, actor?.id]);
  // Panels and checklist compare read through the platform as the person filling the form. One object per row: the panels reload when its identity changes.
  const platform = usePlatform();
  const panelData = React.useMemo(() => (row?.id && tableId ? createPanelData({ get: (path, query) => platform.get(path, query), tableId, rowId: row.id }) : undefined), [platform, row?.id, tableId]);
  const linkOptions = useLinkOptions(workspaceId || undefined);
  const root = React.useMemo<FormRoot>(
    () => ({
      row: row?.values ?? {},
      run: { id: run.id, status: run.status, state: run.state?.key ?? null, context: (run as { context?: Record<string, unknown> }).context ?? {} },
      workflow: null,
      actor,
    }),
    [row?.values, run, actor],
  );
  const form = useDefinitionForm({ definition, root }) as unknown as UseFormReturn<Record<string, unknown>>;
  const firstErrorPath = React.useRef<string | null>(null);
  const wantFocus = React.useRef(false);
  const errorState = form.formState.errors;
  React.useEffect(() => {
    const path = firstErrorPath.current;
    if (!wantFocus.current || !path) return;
    wantFocus.current = false;
    form.setFocus(path as never);
  }, [errorState, form]);
  React.useLayoutEffect(() => {
    handle.current = {
      form,
      validate: async () => {
        form.clearErrors();
        return form.trigger();
      },
      showErrors: (err) => {
        const applied = applyServerErrors({ setError: (name, error) => form.setError(name as never, error) }, err) ?? {};
        firstErrorPath.current = Object.keys(applied)[0] ?? null;
        const values = form.getValues();
        const unshown = Object.entries(applied).filter(([path]) => !errorIsShown(definition, values, root, path));
        return [err.message, ...unshown.map(([path, m]) => `${path}: ${m}`)].filter(Boolean).join(". ");
      },
      // a closed section opens on the render that shows the error: the effect below focuses after it
      focusFirstError: () => {
        wantFocus.current = true;
      },
    };
    return () => {
      handle.current = null;
    };
  }, [handle, form, definition, root, applyServerErrors, errorIsShown]);
  return <FormRenderer form={form as never} definition={definition} root={root} mode="edit" workspaceId={workspaceId} members={members} linkOptions={linkOptions} actionsEnabled files={files} panelData={panelData} />;
}

/**
 * Take an action on a row: ONE dialog, ONE press. The press sends the real transition request; the dialog shows only
 * what the server refuses with (a field error, a warning to acknowledge, a failed check). "What will this do?" opens the
 * dry-run checklist on request. The press is single-flight (`confirmReducer`, kept in a ref so a fast double click cannot send twice).
 */
export function TakeActionDialog({ run, transition, row, workspaceId: workspaceIdProp, onDone }: TakeActionDialogProps) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const tableId = run.tableId ?? "";
  const meta = useTableMeta(tableId);
  const workspaceId = workspaceIdProp ?? meta.data?.workspaceId ?? "";
  const rowId = row?.id ?? "";
  const members = useMembers(workspaceId || undefined);
  const column = meta.data?.columns.find((c) => c.id === run.statusColumnId);

  const hasForm = transition.formVersionId !== null;
  const [version, setVersion] = React.useState<FormVersionDTO | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [formShown, setFormShown] = React.useState(false);
  const handle = React.useRef<FormHandle | null>(null);

  const [view, dispatch] = React.useReducer(actionReducer, initialActionView);
  const viewRef = React.useRef(view);
  viewRef.current = view;
  /** What no rendered field shows of an `invalid_form` answer. */
  const [serverMessage, setServerMessage] = React.useState<string | undefined>(undefined);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [items, setItems] = React.useState<ChecklistItem[] | null>(null);
  const [checking, setChecking] = React.useState(false);

  // Refs: the row version the request is made against, the synchronous press guard, a token so a late dry run is dropped.
  const versionRef = React.useRef<number | undefined>(row ? row.version : undefined);
  const guard = React.useRef<ConfirmState>(initialConfirm);
  const dryToken = React.useRef(latestOf());
  const submitRef = React.useRef<HTMLButtonElement>(null);
  // a key already down when the dialog opened (held Enter or Space on the menu item) must not press the action
  const armed = usePressArming();
  const previewRef = React.useRef<HTMLDivElement>(null);
  const formBox = React.useRef<HTMLDivElement>(null);

  // Focus goes back to what opened the dialog when it closes (the dialog is unmounted by its owner, so Radix cannot do it).
  React.useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  // "What will this do?" is replaced by the result: move focus to it so a keyboard user is not dropped.
  React.useEffect(() => {
    if (previewOpen) previewRef.current?.focus();
  }, [previewOpen]);

  // The first thing focused is the first field, or the action button when there is no form, never "What will this do?"
  // (one Enter there would run the dry run, which can call other systems).
  React.useEffect(() => {
    if (version) formBox.current?.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select, [role=combobox]")?.focus();
  }, [version]);

  // Load the transition's form.
  React.useEffect(() => {
    if (!transition.formVersionId) return;
    let live = true;
    platform
      .get<FormVersionDTO>(`/v1/form-versions/${transition.formVersionId}`)
      .then((v) => live && setVersion(v))
      .catch((e: unknown) => live && setFormError(e instanceof Error ? e.message : "The form could not be loaded"));
    return () => {
      live = false;
    };
  }, [platform, transition.formVersionId]);

  // Changing a field clears the warnings and failures shown: they described the earlier values.
  React.useEffect(() => {
    const form = handle.current?.form;
    if (!form) return;
    const sub = form.watch((_values, { name }) => {
      // a field that shows an error is checked again at once, so "Required" goes as soon as the value is valid
      const again = fieldToRevalidate(name, !!name && !!form.getFieldState(name as never).error);
      if (again) void form.trigger(again as never);
      dispatch({ type: "form_changed" });
      setServerMessage(undefined);
    });
    return () => sub.unsubscribe();
  }, [version]);

  const body = React.useCallback(
    (extra: Partial<TransitionRequest>): TransitionRequest => buildTransitionBody(handle.current?.form.getValues() ?? {}, versionRef.current, extra),
    [],
  );

  /** After `row_changed`: take the row's current version so the next press is accepted. It never resubmits by itself. */
  const fetchVersion = React.useCallback(async (): Promise<number | undefined> => {
    if (!rowId || !tableId) return undefined;
    const detail = await queryClient.fetchQuery({
      queryKey: tk.row(tableId, rowId),
      queryFn: () => platform.get<RowDetailDTO>(`/v1/tables/${tableId}/rows/${rowId}`),
      staleTime: 0,
    });
    return detail.row.version;
  }, [platform, queryClient, rowId, tableId]);

  /** The server refused: show what it asks (the reducer reads the code), and for `invalid_form` put the errors on the fields. */
  const refuse = React.useCallback(
    async (err: unknown) => {
      versionRef.current = await versionAfterRefusal(err, versionRef.current, fetchVersion);
      dispatch({ type: "refused", error: err });
      if (err instanceof PlatformHttpError && err.code === "invalid_form") {
        setServerMessage(handle.current?.showErrors(err) ?? err.message);
        handle.current?.focusFirstError();
      }
    },
    [fetchVersion],
  );

  const runDry = React.useCallback(async () => {
    const token = dryToken.current.next();
    setChecking(true);
    setPreviewOpen(true);
    try {
      const result = await platform.post<TransitionResult>(requestUrl(run.id, transition.key), body({ dryRun: true }));
      if (!dryToken.current.isCurrent(token)) return;
      const list = checklistFrom(result);
      setItems(list);
      if (!isBlocked(list)) dispatch({ type: "preview_clean" });
    } catch (err) {
      // A refused preview is shown in the preview only: it never changes what the action button can do (the press asks the server afresh).
      versionRef.current = await versionAfterRefusal(err, versionRef.current, fetchVersion);
      if (!dryToken.current.isCurrent(token)) return;
      setItems(previewOutcome(viewRef.current, err).items);
    } finally {
      if (dryToken.current.isCurrent(token)) setChecking(false);
    }
  }, [platform, run.id, transition.key, body, fetchVersion]);

  const settle = () => {
    guard.current = confirmReducer(guard.current, { type: "settled" }).state;
  };

  const onPress = async () => {
    const decision = confirmReducer(guard.current, { type: "click" });
    guard.current = decision.state;
    if (!decision.start) return;
    // what the person saw and ticked is what this press confirms, even if the view moves while the form validates
    if (hasForm && !handle.current) return; // the form is not on screen (still loading, or its table failed to load): nothing to submit
    const confirmWarnings = confirmsWarnings(view);
    dispatch({ type: "press" });
    setServerMessage(undefined);
    // a preview started before this press must not answer into the view after it
    dryToken.current.invalidate();
    setChecking(false);
    let committed = false;
    try {
      if (handle.current && !(await handle.current.validate())) {
        dispatch({ type: "validation_failed" });
        return;
      }
      try {
        await platform.post<TransitionResult>(requestUrl(run.id, transition.key), body({ confirmWarnings }), { idempotencyKey: uuidv7() });
        committed = true;
      } catch (err) {
        await refuse(err);
      }
    } catch {
      // a throw from validation or from showing the refusal must not leave the dialog stuck on "Working…"
      dispatch({ type: "validation_failed" });
    } finally {
      settle();
    }
    if (!committed) return;
    toast.success(`${transition.name} done`);
    void queryClient.invalidateQueries({ queryKey: tk.rows(tableId) });
    invalidateGroups(queryClient, tableId);
    if (rowId) void queryClient.invalidateQueries({ queryKey: tk.row(tableId, rowId) });
    void invalidateMyTasks(queryClient, workspaceId || undefined);
    onDone(true);
  };

  const memberOptions = React.useMemo(
    () => (members.data ?? []).filter((m) => m.status === "active").map((m) => ({ user_id: m.userId, name: m.fullName || m.email, role: m.role, email: m.email })),
    [members.data],
  );

  return (
    // The dialog is portalled but React events (overlay clicks included) still bubble to the grid cell it was opened
    // from: this wrapper contains them.
    <span onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <Dialog open onOpenChange={(open) => !open && !view.pending && onDone(false)}>
        <DialogContent
          aria-label={transition.name}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            if (!hasForm) submitRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{transition.name}</DialogTitle>
            <DialogDescription>
              {row?.displayId ? `${row.displayId} · ` : ""}
              {run.workflowName}
            </DialogDescription>
          </DialogHeader>

          <ActionMove run={run} transition={transition} column={column} displayId={row?.displayId ?? undefined} labelsPending={!!tableId && !column} />

          <ActionProblems view={view} onReview={(checked) => dispatch({ type: "review", checked })} serverMessage={serverMessage} />

          {version && (
            <div ref={formBox}>
              <FormStep version={version} run={run} row={row} workspaceId={workspaceId} members={memberOptions} handle={handle} onShown={setFormShown} />
            </div>
          )}
          {hasForm && !version && (formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : <p className="text-sm text-muted-foreground">Loading form…</p>)}

          {previewOpen ? (
            <ActionPreview ref={previewRef} items={items} checking={checking} disabled={view.pending} onCheck={() => void runDry()} />
          ) : (
            <Button type="button" variant="link" className="h-auto justify-start p-0 text-sm" disabled={view.pending} onClick={() => void runDry()}>
              What will this do?
            </Button>
          )}
          {view.pending && <p className="sr-only" aria-live="polite">Working…</p>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onDone(false)} disabled={view.pending}>
              Cancel
            </Button>
            <Button type="button" ref={submitRef} className="min-w-28" aria-busy={view.pending} data-testid="action-submit" disabled={!canPress(view, !hasForm || (version !== null && formShown))} {...armed(() => void onPress())}>
              {view.pending ? "Working…" : transition.name}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  );
}
