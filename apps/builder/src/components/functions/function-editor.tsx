"use client";

// The function editor: loads the function and its versions, shows one (`?v=N`, else the draft, else the published
// one) and edits it. Drafts autosave (`use-function-draft`); a published version is read-only and "New draft"
// creates v(n+1). Tabs: Code (Monaco + TypeScript problems), Schemas, Bindings, Tests, Versions, Used by.
// Publish and Run tests act on the saved draft: edits are locked while they run and they flush first.
import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { SaveStatus } from "../shell/save-status";
import { Loader2Icon, PlusIcon, SendIcon } from "lucide-react";
import { FUNCTION_LIMITS } from "@wb/types";
import type { Binding, FunctionDetailDTO, FunctionTestReport, FunctionVersion, ModuleDTO, RunFunctionResult } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { functionRunPath } from "../workflow/check-preview";
import { BindingsEditor, useBindings } from "./bindings-editor";
import { validateBindings } from "./bindings";
import { chooseFunctionVersion, reportFromDetails, typesRevision } from "./draft";
import { SchemaEditor } from "./schema-editor";
import { TestsPanel, type RunOutcomeState } from "./tests-panel";
import { CodeEditor } from "./code-editor";
import { TsProblems } from "./ts-problems";
import type { TsProblem } from "./ts-problems-model";
import { UsedBy } from "./used-by";
import { useFunctionDraft, type SaveState } from "./use-function-draft";
import { VersionsPanel } from "./versions-panel";

type Tab = "code" | "schemas" | "bindings" | "tests" | "versions" | "used-by";
const TAB_LABEL: Record<Tab, string> = { code: "Code", schemas: "Schemas", bindings: "Bindings", tests: "Tests", versions: "Versions", "used-by": "Used by" };
const STATE_TEXT: Record<SaveState["kind"], string> = { saved: "Saved", saving: "Saving…", unsaved: "Unsaved changes", error: "Not saved" };

export function FunctionEditor({ functionId, version }: { functionId: string; version?: number }) {
  const platform = usePlatform();
  const { base } = useWorkspace();
  const detail = useQuery({ queryKey: qk.functionDetail(functionId), queryFn: () => platform.get<FunctionDetailDTO>(`/v1/functions/${functionId}`) });
  const crumbs = (name: string) => [{ label: "Functions", href: `${base}/functions` }, { label: name }];

  if (detail.error) {
    return (
      <>
        <PageHeader crumbs={crumbs("Function")} />
        <p className="p-4 text-sm text-destructive">{describeError(detail.error).title}</p>
      </>
    );
  }
  if (!detail.data) {
    return (
      <>
        <PageHeader crumbs={[{ label: "Functions" }, { label: "…" }]} />
        <div className="space-y-2 p-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-64 w-full" />
        </div>
      </>
    );
  }
  const d = detail.data;
  const current = chooseFunctionVersion(d.versions, version, d.draftVersionId, d.function.publishedVersionId);
  if (!current) return <NoVersions detail={d} />;
  return <EditorBody key={current.id} detail={d} current={current} />;
}

function NoVersions({ detail }: { detail: FunctionDetailDTO }) {
  const platform = usePlatform();
  const { base, can } = useWorkspace();
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: () => platform.post<FunctionVersion>(`/v1/functions/${detail.function.id}/draft`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.functionDetail(detail.function.id) }),
    onError: (e) => toast.error(describeError(e).title),
  });
  return (
    <>
      <PageHeader crumbs={[{ label: "Functions", href: `${base}/functions` }, { label: detail.function.name }]} />
      <div className="space-y-3 p-4">
        <p className="text-sm text-muted-foreground">This function has no versions yet.</p>
        {can("manage_functions") && detail.function.archivedAt === null && (
          <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            <PlusIcon />
            Start a draft
          </Button>
        )}
      </div>
    </>
  );
}

function EditorBody({ detail, current }: { detail: FunctionDetailDTO; current: FunctionVersion }) {
  const platform = usePlatform();
  const { wsId, base, can } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const fn = detail.function;
  const isDraft = current.status === "draft";
  const canManage = can("manage_functions");
  const archived = fn.archivedAt !== null;
  const canEdit = isDraft && canManage && !archived;

  const [tab, setTab] = React.useState<Tab>("code");
  const [busy, setBusy] = React.useState<null | "test" | "publish" | "run">(null);
  const [report, setReport] = React.useState<FunctionTestReport | null>(null);
  const [runs, setRuns] = React.useState<Record<number, RunOutcomeState>>({});
  const [publishError, setPublishError] = React.useState<string | null>(null);
  const [problems, setProblems] = React.useState<TsProblem[] | null>(null);
  const [bindings, setBindings, ignoredBindings] = useBindings(wsId, fn.id);
  const modules = useQuery({ queryKey: qk.modules(wsId), queryFn: () => platform.get<ModuleDTO[]>(`/v1/workspaces/${wsId}/modules`), retry: false });

  // The declarations follow what the server holds: refetched when a saved draft changed the schemas.
  const [serverRev, setServerRev] = React.useState(() => typesRevision(current));
  const types = useQuery({
    queryKey: qk.functionTypes(current.id, serverRev),
    queryFn: () => platform.get<{ declarations: string }>(`/v1/function-versions/${current.id}/types`),
    placeholderData: (previous) => previous,
    retry: false,
  });

  // Editors holding edits that are not valid (broken JSON, invalid rows): they are not in the draft, so they count as unsaved.
  const [invalidBy, setInvalidBy] = React.useState<Record<string, boolean>>({});
  // Bindings are browser-only (never sent to the server): they gate Run, not what is saved, tested or published.
  const invalidPending = canEdit && Object.entries(invalidBy).some(([k, v]) => v && k !== "bindings");
  const markInvalid = React.useMemo(() => {
    const mk = (key: string) => (v: boolean) => setInvalidBy((m) => (m[key] === v ? m : { ...m, [key]: v }));
    return { input: mk("input"), output: mk("output"), bindings: mk("bindings"), tests: mk("tests") };
  }, []);

  const { draft, edit: rawEdit, state: draftState, flush } = useFunctionDraft(current, canEdit, busy !== null, (saved) => setServerRev(typesRevision(saved)), invalidPending);
  const state: SaveState = invalidPending && draftState.kind === "saved" ? { kind: "unsaved" } : draftState;

  // An edit makes the shown verdicts (test report, single runs, a publish failure) stale: clear them.
  const clearVerdicts = () => {
    setReport(null);
    setRuns({});
    setPublishError(null);
  };
  const edit = React.useCallback(
    (fnv: Parameters<typeof rawEdit>[0]) => {
      if (rawEdit(fnv)) clearVerdicts();
    },
    [rawEdit],
  );
  const changeBindings = (next: Binding[]) => {
    if (!canEdit || busy !== null) return;
    setBindings(next);
    setRuns({});
  };

  const setDetail = (fnv: (d: FunctionDetailDTO) => FunctionDetailDTO) =>
    queryClient.setQueryData<FunctionDetailDTO>(qk.functionDetail(fn.id), (old) => (old ? fnv(old) : old));

  /** Runs `op` on the saved draft: saves first and stops when that fails. Edits are locked meanwhile. */
  async function guarded(kind: "test" | "publish" | "run", op: () => Promise<void>) {
    if (busy) return;
    if (invalidPending) {
      toast.error("Fix the highlighted fields first");
      return;
    }
    if (kind === "run" && (invalidBy.bindings || Object.keys(validateBindings(bindings)).length > 0)) {
      toast.error("Fix the bindings first");
      return;
    }
    setBusy(kind);
    try {
      if (canEdit && !(await flush())) {
        toast.error("Changes not saved", { description: "Fix the problem and try again." });
        return;
      }
      await op();
    } finally {
      setBusy(null);
    }
  }

  const runTests = () =>
    guarded("test", async () => {
      setPublishError(null);
      try {
        setReport(await platform.post<FunctionTestReport>(`/v1/function-versions/${current.id}/test`));
      } catch (e) {
        toast.error(describeError(e).title);
      }
    });

  const runCase = (index: number) =>
    guarded("run", async () => {
      const t = draft.tests[index];
      if (!t) return;
      try {
        const result = await platform.post<RunFunctionResult>(functionRunPath(wsId), {
          versionId: current.id,
          bindings,
          input: t.input,
          fixtures: t.fixtures ?? {},
          context: "check",
        });
        setRuns((r) => ({ ...r, [index]: result }));
      } catch (e) {
        setRuns((r) => ({ ...r, [index]: { failure: describeError(e).title } }));
      }
    });

  const publish = () =>
    guarded("publish", async () => {
      setPublishError(null);
      try {
        const published = await platform.post<FunctionVersion>(`/v1/function-versions/${current.id}/publish`);
        setDetail((old) => ({
          ...old,
          function: { ...old.function, publishedVersionId: published.id },
          versions: old.versions.map((v) => (v.id === published.id ? published : v.status === "published" ? { ...v, status: "archived" as const } : v)),
          draftVersionId: null,
        }));
        toast.success(`v${published.version} published`);
        void queryClient.invalidateQueries({ queryKey: qk.functions(wsId) });
        void queryClient.invalidateQueries({ queryKey: qk.functionDetail(fn.id) });
      } catch (e) {
        const err = asPlatformError(e);
        const failed = err?.code === "tests_failed" ? reportFromDetails(err.details) : null;
        if (failed) setReport(failed);
        setPublishError(describeError(e).title + (err?.code === "tests_failed" && draft.tests.length === 0 ? " Add at least one test." : ""));
      }
    });

  const newDraft = useMutation({
    mutationFn: () => platform.post<FunctionVersion>(`/v1/functions/${fn.id}/draft`),
    onSuccess: async (v) => {
      await queryClient.invalidateQueries({ queryKey: qk.functionDetail(fn.id) });
      router.replace(`${pathname}?v=${v.version}`);
    },
    onError: (e) => toast.error(describeError(e).title),
  });

  const readOnlyReason = archived ? "This function is archived." : !canManage ? "You can view this function but not edit it." : !isDraft ? `v${current.version} is ${current.status} and read-only. Start a new draft to change it.` : null;
  const declarations = types.data?.declarations ?? null;
  const editable = canEdit && busy === null;
  const limits = FUNCTION_LIMITS;

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Functions", href: `${base}/functions` }, { label: fn.name }]}
        actions={
          <div className="flex items-center gap-2">
            {canEdit && (
              <SaveStatus data-testid="save-state" kind={state.kind}>
                {STATE_TEXT[state.kind]}
              </SaveStatus>
            )}
            <Badge data-testid="version-badge" variant={current.status === "published" ? "default" : "secondary"} className="rounded-sm px-1.5 font-normal max-sm:sr-only">
              {`v${current.version} · ${current.status}`}
            </Badge>
            {canManage && !archived && isDraft && (
              <Button size="sm" disabled={busy !== null} onClick={publish}>
                {busy === "publish" ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
                Publish
              </Button>
            )}
            {canManage && !archived && !isDraft && hasNoDraft(detail) && (
              <Button size="sm" variant="outline" disabled={newDraft.isPending} onClick={() => newDraft.mutate()}>
                <PlusIcon />
                New draft
              </Button>
            )}
          </div>
        }
      />
      <div className="space-y-3 p-4">
        <div className="flex items-baseline gap-3">
          <h1 className="text-base font-semibold">{fn.name}</h1>
          <code className="font-mono text-xs text-muted-foreground">{fn.key}</code>
        </div>
        {readOnlyReason && (
          <p data-testid="read-only-banner" className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">{readOnlyReason}</p>
        )}
        {publishError && (
          <p data-testid="publish-error" role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">{publishError}</p>
        )}
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            {(Object.keys(TAB_LABEL) as Tab[]).map((t) => (
              <TabsTrigger key={t} value={t}>{TAB_LABEL[t]}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {/* Panels stay mounted (hidden) so the editor and the JSON drafts keep their state across tabs. */}
        <section hidden={tab !== "code"} className="space-y-3">
          <CodeEditor key={`${current.id}:${current.status}`} value={draft.code} readOnly={!editable} declarations={declarations} onChange={(code) => edit((d) => (d.code === code ? d : { ...d, code }))} onProblems={setProblems} />
          <TsProblems problems={declarations === null ? null : problems} />
          {types.isError && <p className="text-xs text-destructive">The generated types could not be loaded: {describeError(types.error).title}</p>}
        </section>
        <section hidden={tab !== "schemas"} className="grid gap-4 md:grid-cols-2">
          <SchemaEditor label="Input" value={draft.inputSchema} editable={editable} onChange={(inputSchema) => edit((d) => ({ ...d, inputSchema }))} onInvalid={markInvalid.input} />
          <SchemaEditor label="Output" value={draft.outputSchema} editable={editable} onChange={(outputSchema) => edit((d) => ({ ...d, outputSchema }))} onInvalid={markInvalid.output} />
        </section>
        <section hidden={tab !== "bindings"}>
          <BindingsEditor bindings={bindings} ignored={ignoredBindings} modules={modules.data ?? []} editable={canEdit && busy === null} onChange={changeBindings} onInvalid={markInvalid.bindings} />
        </section>
        <section hidden={tab !== "tests"}>
          <TestsPanel
            tests={draft.tests}
            editable={editable}
            canRun={canManage}
            busy={busy !== null}
            report={report}
            runs={runs}
            onChange={(tests) => edit((d) => ({ ...d, tests }))}
            onRunTests={runTests}
            onRunCase={runCase}
            onInvalid={markInvalid.tests}
          />
        </section>
        <section hidden={tab !== "versions"} className="space-y-3">
          <VersionsPanel
            versions={[...detail.versions].sort((a, b) => b.version - a.version)}
            currentId={current.id}
            publishedId={fn.publishedVersionId}
            onView={(n) => router.replace(`${pathname}?v=${n}`)}
          />
          {canManage && !archived && hasNoDraft(detail) && (
            <Button size="sm" variant="outline" disabled={newDraft.isPending} onClick={() => newDraft.mutate()}>
              <PlusIcon />
              New draft
            </Button>
          )}
        </section>
        <section hidden={tab !== "used-by"}>
          <UsedBy usedBy={detail.usedBy} />
        </section>
        <footer data-testid="function-limits" className="border-t pt-2 text-xs text-muted-foreground">
          Limits: {limits.cpuMs} ms CPU, {limits.memoryBytes / (1024 * 1024)} MB memory, up to {limits.maxQueryBindings} query bindings of {limits.maxRows} rows each, {limits.bindingTimeoutMs / 1000} s per binding.
        </footer>
      </div>
    </>
  );
}

/** A new draft can be started when no draft exists. */
function hasNoDraft(detail: FunctionDetailDTO): boolean {
  return detail.draftVersionId === null;
}
