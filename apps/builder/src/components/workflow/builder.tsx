"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangleIcon, BookmarkPlusIcon, CheckCircle2Icon, ClipboardPasteIcon, CopyIcon, DownloadIcon, FlaskConicalIcon, HistoryIcon, ListIcon, Loader2Icon, PencilIcon, PlusIcon, TimerIcon, UploadIcon, WorkflowIcon } from "lucide-react";
import type {
  PipelineStepResult,
  StateDTO,
  StateInput,
  StateKind,
  TransitionDTO,
  TransitionInput,
  ValidationReport,
  WorkflowDTO,
  WorkflowGraphDTO,
  WorkflowVersionDTO,
} from "@wb/types";
import { DesignerShell } from "@wb/ui/blocks/designer-shell";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { workflowTabParam } from "@/lib/access-overview";
import { asPlatformError, describeError } from "@/lib/errors";
import { suggestKey } from "@/lib/keys";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { failText } from "./fail-text";
import { suggestedStateColor } from "./state-color";
import { cn } from "@wb/ui/lib/utils";
import { useIsMobile } from "@wb/ui/hooks/use-mobile";
import { exportFileName } from "./workflow-file";
import { DryRunPanel } from "./dry-run-panel";
import { buildFragment, parseFragment, planPaste } from "./fragment";
import { HistoryDialog } from "./history-dialog";
import { SaveTemplateDialog } from "./template-dialogs";
import { AddStateDialog, AddTransitionDialog } from "./add-dialogs";
import { HEADER_COLLAPSE_BELOW, headerPriority, testPriority } from "./header-actions";
import { canAddKind, nextStateName } from "./add-state";
import { nextFreePosition } from "./free-position";
import { StatePalette } from "./state-palette";
import { InspectorPanel } from "./inspector-panel";
import { BuilderContext, type BuilderApi, type Selection, type WorkflowTab } from "./context";
import { useBoundTable, useGraph, useWorkflow, useWorkflowAccess } from "./data";
import { FlowCanvas } from "./flow-canvas";
import { displayedLocks, lockCounts } from "./locks";
import { Outline } from "./outline";
import { groupProblems } from "./problems";
import { publishConfirmText, statusSync } from "./status-sync";
import { StateInspector } from "./state-inspector";
import { TransitionInspector } from "./transition-inspector";
import { ValidationPanel } from "./validation-panel";
import { WorkflowInspector } from "./workflow-inspector";
import { ErrorState } from "@wb/ui/blocks/error-state";

/** `base`, `base_2`, `base_3`… — the first key not in `taken`. */
function uniqueKey(base: string, taken: string[]): string {
  let key = base;
  for (let n = 2; taken.includes(key); n++) key = `${base.slice(0, 60)}_${n}`;
  return key;
}

/** How long edits must pause before the draft is validated again. */
const LIVE_VALIDATE_MS = 800;

export function WorkflowBuilder({ workflowId }: { workflowId: string }) {
  const { base } = useWorkspace();
  const v = useSearchParams().get("v");
  const workflow = useWorkflow(workflowId);
  const crumbs = [{ label: "Workflows", href: `${base}/workflows` }];

  if (workflow.isPending) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: <Skeleton className="h-4 w-32" /> }]} />
        <div className="flex flex-1 gap-4 p-4">
          <Skeleton className="h-full flex-1" />
          <Skeleton className="h-full w-[360px]" />
        </div>
      </>
    );
  }
  const wf = workflow.data;
  if (!wf || wf.versions.length === 0) {
    return (
      <>
        <PageHeader crumbs={[...crumbs, { label: "Not found" }]} />
        <EmptyState className="py-24" icon={<WorkflowIcon />} title="Workflow not found" description="It may have been archived, or you don't have access." />
      </>
    );
  }
  // Which version to show: ?v=N, else the draft, else the published one, else the newest.
  const version =
    wf.versions.find((x) => String(x.version) === v) ??
    wf.versions.find((x) => x.status === "draft") ??
    wf.versions.find((x) => x.id === wf.publishedVersionId) ??
    [...wf.versions].sort((a, b) => b.version - a.version)[0];
  return <BuilderInner key={version.id} workflow={wf} version={version} />;
}

function BuilderInner({ workflow, version }: { workflow: WorkflowDTO; version: WorkflowVersionDTO }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const router = useRouter();
  const isMobile = useIsMobile();
  const pathname = usePathname();
  const confirm = useConfirm();
  const { wsId, base, can, canEdit } = useWorkspace();

  const graphQuery = useGraph(version.id);
  const table = useBoundTable(workflow.tableId);
  // Locks belong to the workflow (all versions); only `manage_access` may read them, others see no lock badges.
  const access = useWorkflowAccess(workflow.id, can("manage_access"));
  const locksByState = React.useMemo(() => lockCounts(displayedLocks(access.data?.stateLocks ?? [], graphQuery.data?.states ?? [], table.data?.columns ?? null)), [access.data, graphQuery.data, table.data]);
  const graph = graphQuery.data;
  const statusColumn = table.data?.columns.find((c) => c.id === workflow.statusColumnId) ?? null;

  // The selected state/transition lives in the URL (`?sel=state:<id>`) so a reload or a shared link lands on it.
  const searchParams = useSearchParams();
  const sel = searchParams.get("sel");
  const urlSelection = React.useMemo<Selection | null>(() => {
    const [kind, ...rest] = (sel ?? "").split(":");
    return (kind === "state" || kind === "transition") && rest.length ? { kind, id: rest.join(":") } : null;
  }, [sel]);
  // The URL follows a pick a moment later (a route transition); until it does the pick is held here, so a canvas
  // re-render in between (a key move) cannot hand React Flow the old selection back and drop it.
  const [pending, setPending] = React.useState<{ from: string | null; to: Selection | null } | null>(null);
  const selection = pending && pending.from === sel ? pending.to : urlSelection;
  // The URL caught up (or moved elsewhere): it is the truth again. Reset while rendering, not in an effect.
  const [seenSel, setSeenSel] = React.useState(sel);
  if (seenSel !== sel) {
    setSeenSel(sel);
    setPending(null);
  }
  const setSelection = (s: Selection | null) => {
    setPending({ from: sel, to: s });
    setTabRequest(null); // a tab asked for by a problem link belongs to that one jump
    // Read the live URL: this also runs after awaits (add/delete), when a version switch may have replaced the render's params.
    const next = new URLSearchParams(window.location.search);
    if (s) next.set("sel", `${s.kind}:${s.id}`);
    else next.delete("sel");
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };
  const [workflowTab, setWorkflowTab] = React.useState<WorkflowTab>(() => workflowTabParam(searchParams.get("tab"))); // `?tab=access` (the access overview links here)
  const [paletteCollapsed, setPaletteCollapsed] = React.useState(false); // the canvas asked for room: the palette is an overlay from here on
  const [covered, setCovered] = React.useState(0); // px of the canvas the inspector overlay covers on its right
  const [grabHint, setGrabHint] = React.useState(""); // what the canvas says while a state is grabbed from the keyboard
  const [report, setReport] = React.useState<ValidationReport | null>(null);
  // Bumped by every edit: the report on screen is out of date, and a new one is fetched once edits pause (live validation).
  const [revision, setRevision] = React.useState(0);
  // Counts results the user asked for (Validate, a publish refusal): a quiet check that started before one must not overwrite it.
  const askedReports = React.useRef(0);
  const [gotoN, setGotoN] = React.useState(0); // bumps on every problem link: the inspector opens even when the target is already selected
  const tabCounter = React.useRef(0); // monotonic: a repeated request for the same tab still counts as new
  const [tabRequest, setTabRequest] = React.useState<{ id: string; tab: string; n: number } | null>(null);
  const [dialog, setDialog] = React.useState<"state" | "transition" | null>(null);
  // The control that opened the Add state / Add transition dialog gets focus back when it closes. From the More menu that is the More button (the menu item is gone by then).
  const dialogOpener = React.useRef<HTMLElement | null>(null);
  const openDialog = (kind: "state" | "transition") => {
    const a = document.activeElement;
    dialogOpener.current =
      a instanceof HTMLElement && a !== document.body && !a.closest("[role=menu]")
        ? a
        : ([...document.querySelectorAll<HTMLElement>('header button[aria-label="More actions"]')].find((b) => b.offsetParent !== null) ?? null);
    setDialog(kind);
  };
  /** Said politely to a screen reader after a state is added from the palette (focus stays on the palette item). */
  const [announcement, setAnnouncement] = React.useState("");

  const canDesign = canEdit("design_workflows");
  const editable = canDesign && version.status === "draft";
  const draft = workflow.versions.find((x) => x.status === "draft");
  const errors = report ? groupProblems(report.problems).errors : [];
  const sync = statusSync(graph?.states ?? [], statusColumn);

  const graphKey = qk.graph(version.id);
  // Any edit makes the last report stale.
  const changed = () => {
    setRevision((r) => r + 1);
    return queryClient.invalidateQueries({ queryKey: graphKey });
  };
  const failed = (e: unknown, inDialog = false) => {
    if (!inDialog) toast.error(failText(e));
    // The version was locked under us (published elsewhere): reload so the page flips to read-only.
    if (asPlatformError(e)?.code === "workflow_locked") {
      void queryClient.invalidateQueries({ queryKey: qk.workflow(workflow.id) });
      void queryClient.invalidateQueries({ queryKey: graphKey });
    }
    return failText(e);
  };
  // Keys of transitions being created, so two quick drags never pick the same key.
  const pendingKeys = React.useRef(new Set<string>());
  const refreshLists = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.workflow(workflow.id) }),
      queryClient.invalidateQueries({ queryKey: qk.workflows(wsId) }),
      workflow.tableId ? queryClient.invalidateQueries({ queryKey: qk.table(workflow.tableId) }) : Promise.resolve(),
    ]);
  };
  const show = (n: number) => router.replace(`${pathname}?v=${n}`);

  /** Resolves to null once added, else the error to show in the dialog. */
  async function addState(name: string): Promise<string | null> {
    if (!graph) return "The workflow is still loading";
    const xs = graph.states.map((s) => s.position.x);
    const ys = graph.states.map((s) => s.position.y);
    const kind = graph.states.some((s) => s.kind === "initial") ? "normal" : "initial";
    const body: StateInput = {
      key: uniqueKey(suggestKey(name), graph.states.map((s) => s.key)),
      name,
      kind,
      color: suggestedStateColor(kind),
      position: { x: Math.min(...xs, 40), y: graph.states.length ? Math.max(...ys, 0) + 140 : 160 },
    };
    try {
      const s = await platform.post<StateDTO>(`/v1/workflow-versions/${version.id}/states`, body);
      setDialog(null);
      await changed();
      setSelection({ kind: "state", id: s.id });
      return null;
    } catch (e) {
      return failed(e, true);
    }
  }

  const addingState = React.useRef(false);
  /** Adds a state of a kind from the palette: at the drop point, or at the next free spot when clicked. */
  async function addStateOfKind(kind: StateKind, at?: { x: number; y: number }) {
    if (!editable || !graph || addingState.current) return;
    if (!canAddKind(kind, graph.states)) return;
    const name = nextStateName(kind, graph.states.map((s) => s.name));
    const body: StateInput = {
      key: uniqueKey(suggestKey(name), graph.states.map((s) => s.key)),
      name,
      kind,
      color: suggestedStateColor(kind),
      position: at ?? nextFreePosition(graph.states),
    };
    addingState.current = true;
    try {
      const s = await platform.post<StateDTO>(`/v1/workflow-versions/${version.id}/states`, body);
      await changed();
      setSelection({ kind: "state", id: s.id });
      setAnnouncement(`${name} added`);
    } catch (e) {
      failed(e);
    } finally {
      addingState.current = false;
    }
  }

  async function addTransition(name: string, fromStateKey: string, toStateKey: string): Promise<string | null> {
    if (!graph) return "The workflow is still loading";
    const key = uniqueKey(suggestKey(name), [...graph.transitions.map((t) => t.key), ...pendingKeys.current]);
    pendingKeys.current.add(key);
    const body: TransitionInput = { key, name, fromStateKey, toStateKey };
    try {
      const t = await platform.post<TransitionDTO>(`/v1/workflow-versions/${version.id}/transitions`, body);
      setDialog(null);
      await changed();
      setSelection({ kind: "transition", id: t.id });
      return null;
    } catch (e) {
      return failed(e, dialog === "transition");
    } finally {
      pendingKeys.current.delete(key);
    }
  }

  function connect(fromKey: string, toKey: string) {
    if (!editable || !graph) return;
    const to = graph.states.find((s) => s.key === toKey);
    void addTransition(to ? `To ${to.name}` : "Go", fromKey, toKey);
  }

  async function moveState(id: string, x: number, y: number) {
    if (!editable) return;
    queryClient.setQueryData<WorkflowGraphDTO>(graphKey, (g) => g && { ...g, states: g.states.map((s) => (s.id === id ? { ...s, position: { x, y } } : s)) });
    try {
      await platform.patch(`/v1/states/${id}`, { position: { x, y } });
    } catch (e) {
      failed(e);
      await queryClient.invalidateQueries({ queryKey: graphKey });
    }
  }

  async function remove(sel: Selection) {
    if (!editable || !graph || sel.kind === "workflow") return;
    try {
      if (sel.kind === "state") {
        const s = graph.states.find((x) => x.id === sel.id);
        if (!s || !(await confirm({ title: `Delete state "${s.name}"?`, description: "Its transitions and emitters go too.", confirmLabel: "Delete", destructive: true }))) return;
        await platform.del(`/v1/states/${sel.id}`);
      } else {
        const t = graph.transitions.find((x) => x.id === sel.id);
        if (!t || !(await confirm({ title: `Delete transition "${t.name}"?`, confirmLabel: "Delete", destructive: true }))) return;
        await platform.del(`/v1/transitions/${sel.id}`);
      }
      setSelection(null);
      await changed();
    } catch (e) {
      failed(e);
    }
  }

  /** Copy the selected state (with its self-loops) or transition as a fragment; `write` puts it on the clipboard. */
  function fragmentText(): string | null {
    const f = graph && buildFragment(wsId, graph, selection);
    return f ? JSON.stringify(f) : null;
  }
  async function copySelection() {
    const text = fragmentText();
    if (!text) return toast.error("Select a state or a transition to copy");
    try {
      await navigator.clipboard.writeText(text);
      toast.success(selection?.kind === "state" ? "State copied. Paste it here or in another draft of this workspace." : "Transition copied. Paste it into a draft that has its states.");
    } catch {
      toast.error("The browser blocked clipboard access");
    }
  }
  const pasting = React.useRef(false);
  /** Create the copied rows in this draft. `quiet`: text that is not a fragment is an ordinary paste and says nothing. */
  async function pasteText(text: string, quiet: boolean) {
    if (!editable || !graph || pasting.current) return;
    const parsed = parseFragment(text);
    if (!parsed.ok) {
      if (parsed.error || !quiet) toast.error(parsed.error ?? "Nothing to paste: copy a state or a transition first");
      return;
    }
    const plan = planPaste(parsed.fragment, wsId, { stateKeys: graph.states.map((s) => s.key), transitionKeys: graph.transitions.map((t) => t.key), hasInitial: graph.states.some((s) => s.kind === "initial") });
    if ("error" in plan) return void toast.error(plan.error);
    pasting.current = true;
    let last: Selection | null = null;
    let states = 0;
    let transitions = 0;
    let stoppedAt: string | null = null;
    try {
      for (const s of plan.states) {
        stoppedAt = `state '${s.key}'`;
        last = { kind: "state", id: (await platform.post<StateDTO>(`/v1/workflow-versions/${version.id}/states`, s)).id };
        states += 1;
      }
      for (const t of plan.transitions) {
        stoppedAt = `transition '${t.key}'`;
        last = { kind: "transition", id: (await platform.post<TransitionDTO>(`/v1/workflow-versions/${version.id}/transitions`, t)).id };
        transitions += 1;
      }
      stoppedAt = null;
    } catch (e) {
      failed(e);
    }
    await changed();
    pasting.current = false;
    if (last) setSelection(last);
    const left = [...plan.dropped, ...(stoppedAt ? [`${stoppedAt} and what followed (paste stopped)`] : [])];
    const said = [states && `${states} state${states === 1 ? "" : "s"}`, transitions && `${transitions} transition${transitions === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    if (said) toast.success(`Pasted ${said}${left.length ? `. Left out: ${left.join("; ")}` : ""}. Access rules, emitters and timers are not copied.`);
    else if (left.length && !stoppedAt) toast.error(`Nothing pasted. Left out: ${left.join("; ")}`);
  }
  async function pasteFromClipboard() {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return void toast.error("The browser blocked clipboard access");
    }
    await pasteText(text, false);
  }
  // Ctrl/Cmd+C and +V on the canvas. Typing in a field, a text selection and open dialogs keep the browser's own copy and paste.
  const copyPasteRef = React.useRef({ copy: fragmentText, paste: pasteText });
  React.useEffect(() => {
    copyPasteRef.current = { copy: fragmentText, paste: pasteText };
  });
  React.useEffect(() => {
    const plain = (e: Event) => {
      const t = e.target as HTMLElement | null;
      return !!t?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role=textbox], [role=menu], [role=listbox], [role=dialog], [role=alertdialog]") || !!window.getSelection()?.toString();
    };
    const onCopy = (e: ClipboardEvent) => {
      if (plain(e) || e.defaultPrevented) return;
      const text = copyPasteRef.current.copy();
      if (!text) return;
      e.clipboardData?.setData("text/plain", text);
      e.preventDefault();
      toast.success("Copied");
    };
    const onPaste = (e: ClipboardEvent) => {
      if (plain(e)) return;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.includes("wb.workflow-fragment")) return;
      e.preventDefault();
      void copyPasteRef.current.paste(text, true);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("paste", onPaste);
    };
  }, []);

  const validate = useMutation({
    mutationFn: () => platform.post<ValidationReport>(`/v1/workflow-versions/${version.id}/validate`),
    onSuccess: (r) => {
      askedReports.current += 1;
      setReport(r);
    },
    onError: failed,
  });

  // Live validation: after edits pause, validate the draft quietly. Problems stay on the canvas; a clean result clears them
  // (the panel's "No errors" confirmation is for the Validate button). A failed quiet check changes nothing.
  React.useEffect(() => {
    if (!editable) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const asked = askedReports.current;
      platform
        .post<ValidationReport>(`/v1/workflow-versions/${version.id}/validate`)
        .then((r) => {
          if (!cancelled && asked === askedReports.current) setReport(r.problems.length ? r : null);
        })
        .catch(() => {});
    }, LIVE_VALIDATE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [editable, revision, version.id, platform]);

  const publish = useMutation({
    mutationFn: () => platform.post<WorkflowVersionDTO>(`/v1/workflow-versions/${version.id}/publish`),
    onSuccess: async (v) => {
      toast.success(`v${v.version} is published. New runs use it; running ones stay on their version.`);
      setReport(null);
      await Promise.all([refreshLists(), queryClient.invalidateQueries({ queryKey: graphKey })]);
      show(v.version);
    },
    onError: (e) => {
      // A refused publish carries the definition's problems: show them in the panel, keep the toast short.
      const problems = asPlatformError(e)?.code === "invalid_definition" ? describeError(e).problems : undefined;
      if (problems) {
        askedReports.current += 1;
        setReport({ ok: false, problems: problems.map((p) => ({ level: "error" as const, code: p.code ?? "invalid_definition", message: p.message, path: p.path })) });
        toast.error("Publish refused: fix the errors listed on the canvas");
      } else failed(e);
    },
  });

  // Publishing is a change to live data (new runs switch version, the status column's options are rewritten): confirm first.
  async function confirmPublish() {
    const ok = await confirm({ title: `Publish v${version.version}?`, description: publishConfirmText(version.version, sync), confirmLabel: "Publish" });
    if (ok) publish.mutate();
  }

  const exportDoc = useMutation({
    mutationFn: () => platform.get<unknown>(`/v1/workflow-versions/${version.id}/export`),
    onSuccess: (doc) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = exportFileName(workflow.key, version.version);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success("Exported. Secrets and tokens are masked; fill them in after import.");
    },
    onError: failed,
  });

  const newDraft = useMutation({
    mutationFn: () => platform.post<WorkflowVersionDTO>(`/v1/workflows/${workflow.id}/draft`),
    onSuccess: async (d) => {
      await refreshLists();
      toast.success(`Draft v${d.version} created`);
      show(d.version);
    },
    onError: failed,
  });

  const rollback = useMutation({
    mutationFn: (v: { id: string; version: number }) => platform.post<WorkflowVersionDTO>(`/v1/workflow-versions/${v.id}/rollback`).then((d) => ({ d, from: v.version })),
    onSuccess: async ({ d, from }) => {
      setHistoryOpen(false);
      await refreshLists();
      toast.success(`Draft v${d.version} created from v${from}. Publish it to make it live.`);
      show(d.version);
    },
    onError: (e) => failed(e),
  });
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [templateOpen, setTemplateOpen] = React.useState(false);
  const [testOpen, setTestOpen] = React.useState(false);
  const [testKey, setTestKey] = React.useState("");
  // The last dry run, for the step chips of that move. A published version never changes, so only another version outdates it.
  const [lastTest, setLastTest] = React.useState<{ versionId: string; key: string; steps: PipelineStepResult[] } | null>(null);
  const busy = validate.isPending || publish.isPending || newDraft.isPending;
  const api: BuilderApi | null = graph ? { wsId, base, graph, editable, statusColumn, sync, selection, select: setSelection, workflowTab, setWorkflowTab, problems: report?.problems ?? [], reportStale: () => setRevision((r) => r + 1), tabRequest, testMove: (key) => { setTestKey(key); setTestOpen(true); }, testSteps: (key) => (lastTest && lastTest.versionId === graph.version.id && lastTest.key === key ? lastTest.steps : null) } : null;
  const selectedState = graph && selection?.kind === "state" ? graph.states.find((s) => s.id === selection.id) : undefined;
  const selectedTransition = graph && selection?.kind === "transition" ? graph.transitions.find((t) => t.id === selection.id) : undefined;

  return (
    <BuilderContext.Provider value={api}>
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          crumbs={[{ label: "Workflows", href: `${base}/workflows` }, { label: workflow.name }]}
          compactCrumbs
          // Test, Validate, Publish and the draft action stay; every other action is under More at any width.
          actionsCollapseBelow={HEADER_COLLAPSE_BELOW}
          actionItems={[
            ...(editable
              ? [
                  {
                    id: "add-state",
                    priority: headerPriority("add-state"),
                    label: "Add state",
                    icon: <PlusIcon />,
                    onSelect: () => openDialog("state"),
                    content: (
                      <Button size="sm" variant="outline" onClick={() => openDialog("state")}>
                        <PlusIcon />
                        Add state
                      </Button>
                    ),
                  },
                  {
                    id: "add-transition",
                    priority: headerPriority("add-transition"),
                    label: "Add transition",
                    icon: <PlusIcon />,
                    disabled: (graph?.states.length ?? 0) < 1,
                    onSelect: () => openDialog("transition"),
                    content: (
                      <Button size="sm" variant="outline" onClick={() => openDialog("transition")} disabled={(graph?.states.length ?? 0) < 1}>
                        <PlusIcon />
                        Add transition
                      </Button>
                    ),
                  },
                  {
                    id: "copy",
                    priority: headerPriority("copy"),
                    label: "Copy",
                    icon: <CopyIcon />,
                    disabled: !graph || !buildFragment(wsId, graph, selection),
                    onSelect: () => void copySelection(),
                    content: (
                      <Button size="sm" variant="outline" onClick={() => void copySelection()} disabled={!graph || !buildFragment(wsId, graph, selection)} data-testid="copy-selection">
                        <CopyIcon />
                        Copy
                      </Button>
                    ),
                  },
                  {
                    id: "paste",
                    priority: headerPriority("paste"),
                    label: "Paste",
                    icon: <ClipboardPasteIcon />,
                    onSelect: () => void pasteFromClipboard(),
                    content: (
                      <Button size="sm" variant="outline" onClick={() => void pasteFromClipboard()} data-testid="paste-selection">
                        <ClipboardPasteIcon />
                        Paste
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(canDesign && version.status === "draft"
              ? [
                  {
                    id: "validate",
                    priority: headerPriority("validate"),
                    label: "Validate",
                    icon: validate.isPending ? <Loader2Icon className="animate-spin" /> : <CheckCircle2Icon />,
                    disabled: busy,
                    onSelect: () => validate.mutate(),
                    content: (
                      <Button size="sm" variant="outline" onClick={() => validate.mutate()} disabled={busy}>
                        {validate.isPending ? <Loader2Icon className="animate-spin" /> : <CheckCircle2Icon />}
                        Validate
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(version.status === "draft" && canEdit("publish_workflows")
              ? [
                  {
                    id: "publish",
                    priority: headerPriority("publish"),
                    label: "Publish",
                    content: (
                      <>
                        {errors.length > 0 && (
                          <span id="publish-hint" data-testid="publish-hint" className="text-xs text-destructive">
                            <span className="max-[1024px]:sr-only">{errors.length === 1 ? "1 error blocks publishing" : `${errors.length} errors block publishing`}</span>
                            {/* on a phone the sentence is for assistive tech; sighted users (a tooltip does not work on touch) see the count */}
                            <span aria-hidden="true" data-testid="publish-hint-count" title={`${errors.length} ${errors.length === 1 ? "problem" : "problems"}: open them`} className="mr-1 inline-flex items-center gap-0.5 min-[1024px]:hidden"><AlertTriangleIcon className="size-3.5" /><span className="max-[360px]:sr-only">{errors.length}</span></span>
                          </span>
                        )}
                        <Button size="sm" onClick={() => void confirmPublish()} disabled={busy || errors.length > 0} aria-describedby={errors.length > 0 ? "publish-hint" : undefined} aria-label="Publish" title={errors.length ? undefined : "New runs will use this version"}>
                          {publish.isPending ? <Loader2Icon className="animate-spin" /> : <UploadIcon />}
                          <span className="max-[600px]:hidden">Publish</span>
                        </Button>
                      </>
                    ),
                  },
                ]
              : []),
            ...(canDesign && version.status !== "draft"
              ? [
                  {
                    id: "draft",
                    priority: headerPriority("draft"),
                    label: draft ? `Open draft v${draft.version}` : "New draft",
                    content: (
                      // Below 1024px the label collapses to the icon (the name keeps its room: it was cut to "Work or..." at 820); 1024 and up keep the label; the name stays on the button for assistive tech and as a tooltip.
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => (draft ? show(draft.version) : newDraft.mutate())} aria-label={draft ? `Open draft v${draft.version}` : "New draft"} title={draft ? `Open draft v${draft.version}` : "New draft"}>
                        <PencilIcon />
                        <span className="max-[1023px]:hidden">{draft ? `Open draft v${draft.version}` : "New draft"}</span>
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(version.status === "published"
              ? [
                  {
                    id: "test",
                    priority: testPriority(isMobile),
                    label: "Test",
                    icon: <FlaskConicalIcon />,
                    onSelect: () => { setTestKey(""); setTestOpen(true); },
                    content: (
                      <Button size="sm" variant="outline" onClick={() => { setTestKey(""); setTestOpen(true); }} data-testid="open-dry-run">
                        <FlaskConicalIcon />
                        Test
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(canDesign && workflow.versions.length > 1
              ? [
                  {
                    id: "history",
                    priority: headerPriority("history"),
                    label: "History",
                    icon: <HistoryIcon />,
                    onSelect: () => setHistoryOpen(true),
                    content: (
                      <Button size="sm" variant="ghost" onClick={() => setHistoryOpen(true)} data-testid="open-history">
                        <HistoryIcon />
                        History
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(canDesign
              ? [
                  {
                    id: "export",
                    priority: headerPriority("export"),
                    label: "Export",
                    icon: <DownloadIcon />,
                    disabled: exportDoc.isPending,
                    onSelect: () => exportDoc.mutate(),
                    content: (
                      <Button size="sm" variant="ghost" disabled={exportDoc.isPending} onClick={() => exportDoc.mutate()} data-testid="export-workflow">
                        {exportDoc.isPending ? <Loader2Icon className="animate-spin" /> : <DownloadIcon />}
                        Export
                      </Button>
                    ),
                  },
                ]
              : []),
            ...(canDesign && canEdit("design_workflows")
              ? [
                  {
                    id: "save-template",
                    priority: headerPriority("save-template"),
                    label: "Save as template",
                    icon: <BookmarkPlusIcon />,
                    onSelect: () => setTemplateOpen(true),
                    content: (
                      <Button size="sm" variant="ghost" onClick={() => setTemplateOpen(true)} data-testid="save-template">
                        <BookmarkPlusIcon />
                        Save as template
                      </Button>
                    ),
                  },
                ]
              : []),
            {
              id: "runs",
              priority: headerPriority("runs"),
              label: "Runs",
              icon: <ListIcon />,
              onSelect: () => router.push(`${base}/runs?workflow=${workflow.id}`),
              content: (
                <Button size="sm" variant="ghost" asChild>
                  <Link href={`${base}/runs?workflow=${workflow.id}`}>
                    <ListIcon />
                    Runs
                  </Link>
                </Button>
              ),
            },
            {
              id: "sla",
              priority: headerPriority("sla"),
              label: "SLA",
              icon: <TimerIcon />,
              onSelect: () => router.push(`${base}/workflows/${workflow.id}/sla`),
              content: (
                <Button size="sm" variant="ghost" asChild>
                  <Link href={`${base}/workflows/${workflow.id}/sla`}>
                    <TimerIcon />
                    SLA
                  </Link>
                </Button>
              ),
            },
          ]}
        >
          <Select value={String(version.version)} onValueChange={(val) => router.replace(`${pathname}?v=${val}`)}>
            <SelectTrigger size="sm" className="ml-1 h-7 text-xs max-[380px]:gap-0 max-[380px]:px-1.5 max-[380px]:[&>svg]:hidden" aria-label={`Version: v${version.version} · ${version.status}`} title={`v${version.version} · ${version.status}`}>
              {/* On a phone the trigger shows the version and a status dot (draft amber, published green; the status is in the label, the title and the menu): the name needs the ~70px. */}
              <SelectValue>
                <span className="inline-flex items-center gap-1 min-[600px]:hidden">
                  <span className="max-[360px]:sr-only">v{version.version}</span>
                  <span aria-hidden="true" data-testid="version-dot" className={cn("size-1.5 rounded-full", version.status === "draft" ? "bg-warning" : version.status === "published" ? "bg-success" : "bg-muted-foreground")} />
                </span>
                <span className="max-[600px]:hidden">v{version.version} · {version.status}</span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {[...workflow.versions]
                .sort((a, b) => b.version - a.version)
                .map((x) => (
                  <SelectItem key={x.id} value={String(x.version)}>
                    v{x.version} · {x.status}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          {/* the picker above already shows the version and status; this stays for assistive tech and tests */}
          <span data-testid="version-status" className="sr-only">
            v{version.version} · {version.status}
          </span>
        </PageHeader>

        {canDesign && canEdit("design_workflows") && <SaveTemplateDialog versionId={version.id} defaultName={workflow.name} open={templateOpen} onOpenChange={setTemplateOpen} />}
        {canDesign && (
          <HistoryDialog
            key={version.id}
            workflow={workflow}
            currentId={version.id}
            open={historyOpen}
            onOpenChange={setHistoryOpen}
            rollingBack={rollback.isPending}
            onRollback={async (id, n) => {
              if (await confirm({ title: `Roll back to v${n}?`, description: `Creates a new draft with v${n}'s graph. Running work and the published version are not touched until you publish it.`, confirmLabel: "Create draft" })) rollback.mutate({ id, version: n });
            }}
          />
        )}
        <DryRunPanel workflowId={workflow.id} canDesign={canDesign} open={testOpen} onOpenChange={setTestOpen} presetKey={testKey} onResult={(r) => setLastTest(r && graph ? { versionId: graph.version.id, key: r.key, steps: r.steps } : null)} />
        {version.status !== "draft" && (
          <p className="border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
            {canDesign ? "This version is read-only. Create a new draft to edit." : "This version is read-only."}
          </p>
        )}
        {graph && editable && workflow.tableId && !sync.inSync && (
          <p data-testid="status-sync" className="border-b bg-warning-subtle px-4 py-1.5 text-xs text-warning-foreground">
            {statusColumn ? `Status column ${statusColumn.label}` : "The status column"}
            {sync.missing.length > 0 && ` will get: ${sync.missing.join(", ")}`}
            {sync.missing.length > 0 && sync.extra.length > 0 && " · "}
            {sync.extra.length > 0 && `will lose: ${sync.extra.join(", ")}`}
            {" "}when you publish.
          </p>
        )}

        <DesignerShell
          paletteCollapsed={paletteCollapsed}
          palette={!editable ? undefined : <StatePalette hasStart={!!graph?.states.some((s) => s.kind === "initial")} onAdd={(k) => void addStateOfKind(k)} />}
          paletteLabel="State palette"
          inspector={
            <InspectorPanel selectionKey={sel} openRequest={gotoN} onCover={setCovered}>
              {graph && <Outline />}
              {selectedState ? (
                <StateInspector key={selectedState.id} state={selectedState} />
              ) : selectedTransition ? (
                <TransitionInspector key={selectedTransition.id} transition={selectedTransition} />
              ) : null}
              {/* Always mounted (hidden while a state or transition is selected): unsaved start-check drafts and the tab live in it. */}
              {graph && (
                <div hidden={!!(selectedState || selectedTransition)}>
                  <WorkflowInspector key={graph.version.id} />
                </div>
              )}
            </InspectorPanel>
          }
        >
          <div className="relative min-w-0 flex-1">
            {!graph ? (
              graphQuery.isError ? (
                <ErrorState title="Couldn&apos;t load this workflow" description={describeError(graphQuery.error).title} onRetry={() => void graphQuery.refetch()} retrying={graphQuery.isRefetching} className="p-4" />
              ) : (
                <Skeleton className="m-4 h-[calc(100%-2rem)]" />
              )
            ) : (
              <FlowCanvas
                states={graph.states}
                transitions={graph.transitions}
                emitters={graph.emitters}
                timers={graph.timers}
                lockCounts={locksByState}
                statusColumn={statusColumn}
                readOnly={!editable}
                selection={selection}
                onSelect={setSelection}
                onNeedRoom={() => setPaletteCollapsed(true)}
                onMoveState={moveState}
                onConnect={connect}
                onDelete={(s) => void remove(s)}
                onDropState={(k, x, y) => void addStateOfKind(k, { x, y })}
                onHint={setGrabHint}
                coveredRight={covered}
              />
            )}
            {editable && graph && graph.states.length > 0 && (
              <p
                data-testid={grabHint ? "canvas-hint" : "canvas-help"}
                style={covered ? { maxWidth: `calc(100% - ${covered}px - 4rem)` } : undefined}
                aria-hidden={grabHint ? true : undefined}
                className={`pointer-events-none absolute top-2 left-2 rounded-md border bg-background/90 px-2 py-1 text-xs shadow-xs ${grabHint ? "border-primary text-foreground" : "text-muted-foreground"} ${paletteCollapsed ? "left-12 max-w-[calc(100%-6rem)] pointer-coarse:left-16" : "max-xl:left-12 max-xl:max-w-[calc(100%-6rem)] pointer-coarse:max-xl:left-16"}`}
              >
                {/* While a state is grabbed from the keyboard its hint takes the help bar's place: two boxes at one spot were unreadable. */}
                {grabHint || <>Drag from a state&apos;s right dot to another state to add a transition · Delete removes the selection · Ctrl+C and Ctrl+V copy and paste it</>}
              </p>
            )}
            <ValidationPanel
              report={report}
              emitters={graph?.emitters ?? []}
              onGoto={(plan) => {
                const t = plan.target;
                const hit = t.kind === "state" ? graph?.states.find((x) => x.key === t.key) : graph?.transitions.find((x) => x.key === t.key);
                if (!hit) return;
                setSelection({ kind: t.kind, id: hit.id });
                setGotoN((n) => n + 1);
                if (plan.tab) setTabRequest({ id: hit.id, tab: plan.tab, n: ++tabCounter.current });
              }}
            />
          </div>
        </DesignerShell>
        <div role="status" aria-live="polite" className="sr-only" data-testid="state-announcement">{announcement}</div>
        <AddStateDialog open={dialog === "state"} onOpenChange={(o) => setDialog(o ? "state" : null)} onAdd={addState} returnFocus={dialogOpener} />
        <AddTransitionDialog open={dialog === "transition"} onOpenChange={(o) => setDialog(o ? "transition" : null)} states={graph?.states ?? []} onAdd={addTransition} returnFocus={dialogOpener} />
      </div>
    </BuilderContext.Provider>
  );
}
