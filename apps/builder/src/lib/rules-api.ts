"use client";

// react-query hooks over `usePlatform()` for Track R's rules routes (spec §9, `rules.controller.ts` and
// `rules-reports.controller.ts`).
import * as React from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  CompareNoteRequest,
  CompareReportDTO,
  CompareRequest,
  RuleCreateRequest,
  RuleDetailDTO,
  RuleDiffDTO,
  RuleDraftSaveDTO,
  RuleDraftSaveRequest,
  RuleDTO,
  RuleExplainDTO,
  RuleExplainRequest,
  RuleImpactDTO,
  RuleImpactRequest,
  RuleKind,
  RulePublishRequest,
  RuleTestsRunDTO,
  RuleTryDTO,
  RuleTryRequest,
  RuleUsageDTO,
  RuleVersionDTO,
  TableRulesDTO,
} from "@wb/types";
import { mergeNoteResponse } from "@/components/rules/compare-model";
import { createAutosave, type Autosave } from "./autosave";
import { usePlatform } from "./platform";
import { qk } from "./query-keys";
import { useWorkspace } from "./workspace";

/** The draft autosave debounce (Task 34). */
const RULE_AUTOSAVE_DEBOUNCE_MS = 600;

const base = (ws: string) => `/v1/workspaces/${ws}/rules`;
/** Everything cached about one rule, plus the list. */
function invalidateRule(queryClient: QueryClient, ws: string, ruleId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: qk.rulesAll(ws) }),
    queryClient.invalidateQueries({ queryKey: qk.rule(ws, ruleId) }),
    queryClient.invalidateQueries({ queryKey: ["ruleDiff", ws, ruleId] }),
    queryClient.invalidateQueries({ queryKey: qk.ruleUsages(ws, ruleId) }),
  ]);
}

const one = (ws: string, ruleId: string) => `${base(ws)}/${encodeURIComponent(ruleId)}`;

/** `GET …/rules?kind=&q=`: member. */
export function useRules(filter: { kind?: RuleKind; q?: string } = {}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.rules(wsId, filter),
    queryFn: () => platform.get<RuleDTO[]>(base(wsId), filter),
  });
}

/** `GET …/rules/:ruleId`: the rule, its versions and its draft. */
export function useRule(ruleId: string | undefined) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.rule(wsId, ruleId ?? ""),
    queryFn: () => platform.get<RuleDetailDTO>(one(wsId, ruleId as string)),
    enabled: !!ruleId,
  });
}

/** `POST …/rules` (manage_rules): 201 RuleDetailDTO; 409 `duplicate_key`, 422 `invalid_key`. */
export function useCreateRule() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: RuleCreateRequest) => platform.post<RuleDetailDTO>(base(wsId), body),
    onSuccess: (detail) => {
      queryClient.setQueryData(qk.rule(wsId, detail.rule.id), detail);
      return queryClient.invalidateQueries({ queryKey: qk.rulesAll(wsId) });
    },
  });
}

type RuleSaveResult = RuleDraftSaveDTO;

type SaveDraftOptions = { onSaveStart?: (generation: number) => void; onSaved?: (r: RuleSaveResult) => void; onFailed?: (error: unknown) => void };

/** The newest callbacks of `useSaveDraft`, and whether its rule was left (late responses must not reach a new rule's callbacks). */
class LiveDraft {
  #opts: SaveDraftOptions = {};
  #closed = false;
  setOpts(o: SaveDraftOptions) {
    this.#opts = o;
  }
  opts() {
    return this.#opts;
  }
  isClosed() {
    return this.#closed;
  }
  open() {
    this.#closed = false;
  }
  close() {
    this.#closed = true;
  }
}

/**
 * `PUT …/rules/:ruleId/draft` (manage_rules) through `createAutosave` with a 600 ms debounce: last edit wins, saves
 * run one at a time and a stale response is never reported. `push` records an edit; `flush` saves now.
 * `onSaved` receives the response of the newest save (server problems included).
 */
export function useSaveDraft(ruleId: string, opts: SaveDraftOptions = {}) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  // The newest callbacks and the `closed` flag live in a holder changed only through its methods (never during render).
  const [live] = React.useState(() => new LiveDraft());
  React.useEffect(() => {
    live.setOpts(opts);
  });
  const saver = React.useMemo(() => {
    const saver: Autosave<RuleDraftSaveRequest> = createAutosave<RuleDraftSaveRequest>(
      async (draft, generation) => {
        if (!live.isClosed()) live.opts().onSaveStart?.(generation);
        const saved = await platform.put<RuleDraftSaveDTO>(`${one(wsId, ruleId)}/draft`, draft);
        // Only the newest save's response is the saved state.
        if (!live.isClosed() && generation === saver.generation()) live.opts().onSaved?.(saved);
      },
      {
        debounceMs: RULE_AUTOSAVE_DEBOUNCE_MS,
        onResult: (r) => {
          if (r.ok) void invalidateRule(queryClient, wsId, ruleId);
          else if (!live.isClosed()) live.opts().onFailed?.(r.error);
        },
      },
    );
    return saver;
  }, [platform, wsId, ruleId, queryClient, live]);
  React.useEffect(() => {
    // Reset on (re)mount: StrictMode and Fast Refresh re-run effects on the same memoized pair.
    live.open();
    return () => {
      // Leaving the rule saves a pending edit instead of dropping it; the result is not reported to the new owner.
      // A failed flush is dropped on purpose: the page that owned the draft is gone, so there is nobody to tell.
      live.close();
      if (saver.dirty()) void saver.flush().catch(() => undefined);
      else saver.cancel();
    };
  }, [saver, live]);
  return saver;
}

/** `POST …/rules/:ruleId/draft/try` (manage_rules): the draft is not changed; 409 without a draft. */
export function useTryRule(ruleId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useMutation({ mutationFn: (body: RuleTryRequest) => platform.post<RuleTryDTO>(`${one(wsId, ruleId)}/draft/try`, body) });
}

/** `POST …/rules/:ruleId/draft/tests/run` (manage_rules). */
export function useRunTests(ruleId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useMutation({ mutationFn: () => platform.post<RuleTestsRunDTO>(`${one(wsId, ruleId)}/draft/tests/run`) });
}

/**
 * `POST …/rules/:ruleId/draft/impact` (manage_rules): the dry-run summary.
 * 409 without a draft, 422 validation_failed, 429 rate_limited (6 per minute per caller).
 */
export function useImpact(ruleId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useMutation({ mutationFn: (body: RuleImpactRequest) => platform.post<RuleImpactDTO>(`${one(wsId, ruleId)}/draft/impact`, body) });
}

/** `POST …/rules/:ruleId/publish` (publish_rules): 201 RuleVersionDTO; 403 `four_eyes`, 422 `invalid_definition` | `tests_failed` | `invalid_effective_date` | `rule_callers_break`, 409 without a draft. */
export function usePublish(ruleId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: RulePublishRequest) => platform.post<RuleVersionDTO>(`${one(wsId, ruleId)}/publish`, body),
    onSuccess: () => invalidateRule(queryClient, wsId, ruleId),
  });
}

/** `POST …/rules/:ruleId/versions/:no/retire` (publish_rules): 409 when the version is in force, past or pinned. */
export function useRetire(ruleId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (versionNo: number) => platform.post<RuleVersionDTO>(`${one(wsId, ruleId)}/versions/${versionNo}/retire`),
    onSuccess: () => invalidateRule(queryClient, wsId, ruleId),
  });
}

/** `GET …/rules/:ruleId/usages`: every caller, following or pinned. */
export function useUsages(ruleId: string | undefined) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.ruleUsages(wsId, ruleId ?? ""),
    queryFn: () => platform.get<RuleUsageDTO[]>(`${one(wsId, ruleId as string)}/usages`),
    enabled: !!ruleId,
  });
}

/** `GET …/rules/:ruleId/versions/:a/diff/:b` (`a`, `b`: a version number or `draft`). */
export function useDiff(ruleId: string, a: string | number | undefined, b: string | number | undefined) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.ruleDiff(wsId, ruleId, String(a), String(b)),
    queryFn: () => platform.get<RuleDiffDTO>(`${one(wsId, ruleId)}/versions/${encodeURIComponent(String(a))}/diff/${encodeURIComponent(String(b))}`),
    enabled: a !== undefined && b !== undefined,
  });
}

/** `POST …/rules/explain` (any member who can read the row): the trace with each input's origin; 404 unreadable row, 422 `hidden_column`. */
export function useExplain() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useMutation({ mutationFn: (body: RuleExplainRequest) => platform.post<RuleExplainDTO>(`${base(wsId)}/explain`, body) });
}

/** `GET …/rules/compare?tableId=` (publish_rules): the table's newest reports, without differences. */
export function useCompareList(tableId: string | undefined) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.compareList(wsId, tableId ?? ""),
    queryFn: () => platform.get<CompareReportDTO[]>(`${base(wsId)}/compare`, { tableId: tableId as string }),
    enabled: !!tableId,
    retry: false,
  });
}

/** `POST …/rules/compare` (publish_rules): 202 with a report in `building`; 409 `conflict` while one is building, 422 `hidden_column` | `invalid_calc` | `rule_error`. */
export function useCompare() {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CompareRequest) => platform.post<CompareReportDTO>(`${base(wsId)}/compare`, body),
    onSuccess: (report) => {
      queryClient.setQueryData(qk.compareReport(wsId, report.id), report);
      return queryClient.invalidateQueries({ queryKey: qk.compareList(wsId, report.tableId) });
    },
  });
}

/** How often a report is re-read while its job builds. */
const COMPARE_POLL_MS = 2000;

/** `GET …/rules/compare/:reportId` (publish_rules), re-read every 2 s while its status is `building`. */
export function useCompareReport(reportId: string | undefined) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  return useQuery({
    queryKey: qk.compareReport(wsId, reportId ?? ""),
    queryFn: () => platform.get<CompareReportDTO>(`${base(wsId)}/compare/${encodeURIComponent(reportId as string)}`),
    enabled: !!reportId,
    retry: false,
    refetchInterval: (q) => (q.state.status !== "error" && q.state.data?.status === "building" ? COMPARE_POLL_MS : false),
  });
}

/** `PUT …/rules/compare/:reportId/notes` (publish_rules): a note on one difference; 404 not a difference, 409 unless the report is `ready`. */
export function useCompareNote(reportId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CompareNoteRequest) => platform.put<CompareReportDTO>(`${base(wsId)}/compare/${encodeURIComponent(reportId)}/notes`, body),
    onSuccess: (report, vars) => queryClient.setQueryData<CompareReportDTO>(qk.compareReport(wsId, reportId), (old) => mergeNoteResponse(old, report, vars.rowId)),
  });
}

/** `POST …/rules/compare/:reportId/sign-off` (publish_rules, audited): 409 `conflict` unless the report is ready and every difference has a note. */
export function useSignOff(reportId: string) {
  const platform = usePlatform();
  const { wsId } = useWorkspace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => platform.post<CompareReportDTO>(`${base(wsId)}/compare/${encodeURIComponent(reportId)}/sign-off`),
    onSuccess: (report) => {
      queryClient.setQueryData(qk.compareReport(wsId, reportId), report);
      return queryClient.invalidateQueries({ queryKey: qk.compareList(wsId, report.tableId) });
    },
  });
}

/**
 * `GET /v1/tables/:id/rules` (view on the table): the published versions the table's calculated columns and checks use,
 * with the rules they call, for browser-side runs. Calculated columns hidden from the caller are left out.
 */
export function useTableRules(tableId: string | undefined) {
  const platform = usePlatform();
  return useQuery({
    queryKey: qk.tableRules(tableId ?? ""),
    queryFn: () => platform.get<TableRulesDTO>(`/v1/tables/${encodeURIComponent(tableId as string)}/rules`),
    enabled: !!tableId,
    retry: false,
  });
}
