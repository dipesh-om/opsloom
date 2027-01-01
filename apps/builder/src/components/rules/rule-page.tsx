"use client";

// The rule page: definition form, tabs (Body, JSON) and a right-hand panel area. The draft autosaves
// (`useSaveDraft`, 600 ms debounce); `draft-state` holds the local fields, the save status and the server's problems.
// Problems from the browser's `validateRule` show at once; the server's arrive with each autosave response.
//
// Slots for later tasks: the Body tab (Tasks 36 to 39: the editor of the rule's kind) and the side panel (Tasks 40 to 41:
// Try, Tests, Impact, Versions, Where used, Publish).
import * as React from "react";
import { validateRule } from "@wb/logic";
import type { Problem, RuleDetailDTO, RuleImpactDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Badge } from "@wb/ui/components/badge";
import { Skeleton } from "@wb/ui/components/skeleton";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Tabs, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { describeError } from "@/lib/errors";
import type { TsProblem } from "../functions/monaco";
import { useRule, useSaveDraft, useTableRules } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { definitionOf, draftReducer, fieldsOfDetail, initDraft, statusText, toSaveRequest, type DraftAction, type DraftFields, type DraftState } from "./draft-state";
import { ExpressionEditor } from "./expression-editor";
import { DecisionTableEditor } from "./decision-table-editor";
import { TermListEditor } from "./term-list-editor";
import { CodeRuleEditor } from "./code-rule-editor";
import { TsProblems } from "../functions/ts-problems";
import { DefinitionForm } from "./definition-form";
import { TryPanel } from "./try-panel";
import { TestsPanel } from "./tests-panel";
import { ImpactPanel } from "./impact-panel";
import { VersionsPanel } from "./versions-panel";
import { UsagesPanel } from "./usages-panel";
import { PublishPanel } from "./publish-panel";
import { ExplainForm } from "./explain-sheet";
import { BodyBoundary } from "./rule-body-boundary";
import { JsonTab } from "./json-tab";
import { SaveStatus } from "../shell/save-status";
import { ProblemsList } from "./problems-list";
import { CalleesNote } from "./callees-note";
import { kindLabel } from "./rules-list-model";
import { ErrorState } from "@wb/ui/blocks/error-state";

type Tab = "body" | "json";
const TAB_LABEL: Record<Tab, string> = { body: "Body", json: "JSON" };

/** Browser problems first, then the server's that the browser did not already report. */
function mergeProblems(browser: Problem[], server: Problem[]): Problem[] {
  const key = (p: Problem) => `${p.level}|${p.code}|${p.path ?? ""}|${p.message}`;
  const seen = new Set(browser.map(key));
  return [...browser, ...server.filter((p) => !seen.has(key(p)))];
}

export function RulePage({ ruleId }: { ruleId: string }) {
  const { base } = useWorkspace();
  const detail = useRule(ruleId);
  const crumbs = (name: string) => [{ label: "Rules", href: `${base}/rules` }, { label: name }];
  if (detail.isError) {
    return (
      <>
        <PageHeader crumbs={crumbs("Rule")} />
        <ErrorState title="Couldn&apos;t load this rule" description={describeError(detail.error).title} onRetry={() => void detail.refetch()} retrying={detail.isRefetching} className="p-4" />
      </>
    );
  }
  if (!detail.data) {
    return (
      <>
        <PageHeader crumbs={[{ label: "Rules" }, { label: "…" }]} />
        <div className="space-y-2 p-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-64 w-full" />
        </div>
      </>
    );
  }
  // The local fields are initialised once: a refetch after a save never replaces what is being edited.
  return <RuleBody key={detail.data.rule.id} detail={detail.data} />;
}

function RuleBody({ detail }: { detail: RuleDetailDTO }) {
  const { base, can } = useWorkspace();
  const rule = detail.rule;
  const editable = can("manage_rules") && rule.archivedAt === null;
  // The tab lives in the URL (`?tab=json`) so a reload or a shared link keeps it.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tab: Tab = searchParams.get("tab") === "json" ? "json" : "body";
  const setTab = (t: Tab) => {
    const next = new URLSearchParams(searchParams.toString());
    if (t === "body") next.delete("tab");
    else next.set("tab", t);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };
  const [impactRun, setImpactRun] = React.useState<{ gen: number; r: RuleImpactDTO } | null>(null);
  const [codeProblems, setCodeProblems] = React.useState<TsProblem[] | null>(null);

  const [state, setState] = React.useState<DraftState>(() => initDraft(fieldsOfDetail(detail)));
  const stateRef = React.useRef(state);
  const apply = React.useCallback((action: DraftAction) => {
    const next = draftReducer(stateRef.current, action);
    if (next === stateRef.current) return false;
    stateRef.current = next;
    setState(next);
    return true;
  }, []);

  const saver = useSaveDraft(rule.id, {
    // Both callbacks run only for the newest save, whose generation is the autosave's own.
    onSaveStart: (gen) => apply({ type: "saving", gen }),
    onSaved: (r) => apply({ type: "saved", gen: saverRef.current.generation(), problems: r.problems }),
    onFailed: (e) => apply({ type: "failed", gen: saverRef.current.generation(), message: describeError(e).title }),
  });
  const saverRef = React.useRef(saver);
  React.useEffect(() => {
    saverRef.current = saver;
  }, [saver]);

  const edit = React.useCallback(
    (patch: Partial<DraftFields>) => {
      if (!editable) return;
      // An edit that changes nothing is not saved, so the reducer's generation stays equal to the autosave's.
      if (apply({ type: "edit", patch })) saverRef.current.push(toSaveRequest(stateRef.current.fields));
    },
    [apply, editable],
  );

  // The browser asks before leaving while an edit is not saved.
  React.useEffect(() => {
    if (state.status === "saved") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.status]);

  const { fields } = state;
  const browserProblems = React.useMemo<Problem[]>(() => {
    try {
      return validateRule(definitionOf(rule.kind, fields));
    } catch (e) {
      return [{ level: "error", code: "validate_failed", message: (e as Error).message }];
    }
  }, [rule.kind, fields]);
  const problems = mergeProblems(browserProblems, state.serverProblems);
  const bodyKey = React.useMemo(() => JSON.stringify([fields.body ?? null, fields.inputs, fields.params, fields.output]), [fields.body, fields.inputs, fields.params, fields.output]);
  const definition = React.useMemo(() => definitionOf(rule.kind, fields), [rule.kind, fields]);
  // Bodies for the local Try and Tests runs: the published versions the picked table uses (`GET /v1/tables/:id/rules`,
  // with the rules they call). `detail.callees` carries only ids and keys (no bodies), so it feeds the list, the archived
  // hint and the links below, not the local run. A rule that calls one the table does not use still reports `unknown_rule` locally.
  const [tableId, setTableId] = React.useState("");
  const tableRules = useTableRules(tableId || undefined);
  const callees = Array.isArray(tableRules.data?.rules) ? tableRules.data.rules : undefined;

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Rules", href: `${base}/rules` }, { label: fields.name }]}
        actions={
          <div className="flex items-center gap-2">
            {editable && (
              <SaveStatus data-testid="rule-save-status" data-state={state.status} kind={state.status}>
                {statusText(state)}
              </SaveStatus>
            )}
            <Badge variant="secondary" className="rounded-sm px-1.5 font-normal">
              {kindLabel(rule.kind)}
            </Badge>
          </div>
        }
      />
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4" data-testid="rule-main">
          {!editable && (
            <p data-testid="rule-read-only" className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {rule.archivedAt !== null ? "This rule is archived." : "You can view this rule but not edit it."}
            </p>
          )}
          <DefinitionForm rule={rule} fields={fields} editable={editable} onChange={edit} />
          <ProblemsList problems={problems} />
          <CalleesNote base={base} callees={detail.callees} />
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
            <TabsList>
              {(Object.keys(TAB_LABEL) as Tab[]).map((t) => (
                <TabsTrigger key={t} value={t} data-testid={`rule-tab-${t}`}>
                  {TAB_LABEL[t]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {/* Panels stay mounted (hidden) so each keeps its state across tabs. */}
          <section hidden={tab !== "body"} data-testid="rule-body-slot" data-kind={rule.kind}>
            <BodyBoundary resetKey={bodyKey}>
            {rule.kind === "expression" ? (
              <ExpressionEditor body={fields.body} inputs={fields.inputs} params={fields.params} output={fields.output} editable={editable} onChange={(body) => edit({ body })} />
            ) : rule.kind === "decision_table" ? (
              <DecisionTableEditor body={fields.body} params={fields.params} problems={problems} editable={editable} onChange={(body) => edit({ body })} />
            ) : rule.kind === "term_list" ? (
              <TermListEditor body={fields.body} params={fields.params} problems={problems} editable={editable} onChange={(body) => edit({ body })} />
            ) : (
              <div className="space-y-2">
                <CodeRuleEditor ruleId={rule.id} def={definitionOf(rule.kind, fields)} editable={editable} onChange={(body) => edit({ body })} onProblems={setCodeProblems} />
                <TsProblems problems={codeProblems} />
              </div>
            )}
            </BodyBoundary>
          </section>
          <section hidden={tab !== "json"}>
            <JsonTab fields={fields} editable={editable} onChange={edit} />
          </section>
        </div>
        <aside data-testid="rule-side-panel" aria-label="Rule tools" className="min-w-0 space-y-3">
          <TryPanel status={state.status} ruleId={rule.id} def={definition} tests={fields.tests} editable={editable} callees={callees} onTestsChange={(tests) => edit({ tests })} />
          <TestsPanel status={state.status} ruleId={rule.id} def={definition} callees={callees} />
          <ImpactPanel ruleId={rule.id} ruleKey={rule.key} draftGen={state.gen} enabled={editable && state.status === "saved" && detail.draft !== null} onResult={(r, gen) => setImpactRun(r ? { gen: gen ?? stateRef.current.gen, r } : null)} />
          <VersionsPanel ruleId={rule.id} versions={detail.versions} hasDraft={detail.draft !== null} canPublish={can("publish_rules")} archived={rule.archivedAt !== null} />
          <ExplainForm tableId={tableId} onTableChange={setTableId} />
          <UsagesPanel ruleId={rule.id} />
          <PublishPanel detail={detail} problems={problems} testsCount={fields.tests.length} draftKey={state.gen} canPublish={can("publish_rules")} canRunTests={editable} draftSaved={state.status === "saved"} impact={impactRun && impactRun.gen === state.gen ? impactRun.r : null} />
        </aside>
      </div>
    </>
  );
}
