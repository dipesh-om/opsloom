"use client";

import * as React from "react";
import { RenameKey } from "../rename-key";
import { ArrowRightIcon, FlaskConicalIcon } from "lucide-react";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import type { PreCall, Transform, TransitionDTO } from "@wb/types";
import { Switch } from "@wb/ui/components/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@wb/ui/components/tabs";
import { useBuilder } from "../context";
import { systemOnlyProblems } from "../effects-form";
import { tabSeverity } from "../problems";
import { escalationSummary } from "./escalation";
import { sectionTitleClass } from "@wb/ui/lib/typography";
import { AccessTab } from "./access-tab";
import { AfterTab } from "./after-tab";
import { ApiChecksTab } from "./api-checks-tab";
import { ChecksTab } from "./checks-tab";
import { MustBeTrueStep } from "./must-be-true";
import { EffectsTab } from "./effects-tab";
import { FormTab } from "./form-tab";
import { SaveHint, useInspector } from "./shared";
import { AfterStep } from "./after-step";
import { TransformsTab } from "./transforms-tab";
import { WhatChangesStep } from "./what-changes";
import type { SaveSnapshot } from "../save-queue";
import { hasUnsavedDraft, peekChannel, useChannelsVersion, useSaveChannel } from "./use-serial-save";
import { STEPS, SYSTEM_ONLY_OFF_TABS, TAB_STEP, TRANSITION_TABS, inputFieldCount, stepCounts, stepOf, stepVerdicts, whoSummary, type StepVerdict, type TabName } from "./steps";

const SYSTEM_ONLY_NOTE = "System-only transitions run without a form, API checks or transforms";

type SystemOnly = { value: boolean; push: (next: boolean) => void; snapshot: SaveSnapshot; blockedBy: string | null };

/**
 * The System-only state: its own save channel (a slow save never lands after a newer toggle; a refusal falls back to the
 * server's value) and what the pipeline holds right now. `value` follows the switch's own pending value; the form, API
 * checks and transforms are read from their pending channel values first, then from the graph, so nothing here lags
 * behind an edit still being saved. Turning it on is refused while any of them is still saving or holds an unsaved
 * draft, so a draft is never hidden behind a disabled tab.
 */
function useSystemOnly(transition: TransitionDTO): SystemOnly {
  const i = useInspector(transition);
  useChannelsVersion();
  const { channel, snapshot } = useSaveChannel<boolean>(`systemOnly:${transition.id}`, {
    save: async (systemOnly) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { systemOnly });
      await i.saved();
    },
    onError: i.onFailure,
    delayMs: 0,
  });
  const value = snapshot.status === "saving" ? (channel.pendingValue() ?? transition.systemOnly) : transition.systemOnly;
  const id = transition.id;
  const form = peekChannel<{ formId: string | null }>(`form:${id}`)?.pendingValue();
  const preCalls = peekChannel<PreCall[]>(`precalls:${id}`)?.pendingValue() ?? transition.preCalls;
  const transforms = peekChannel<Transform[]>(`transforms:${id}`)?.pendingValue() ?? transition.transforms;
  const holds = (form ? form.formId : transition.formId) !== null || preCalls.length > 0 || transforms.length > 0;
  const saving = ["form", "precalls", "transforms"].some((g) => peekChannel(`${g}:${id}`)?.busy());
  const draft = hasUnsavedDraft(`precalls:${id}`) || hasUnsavedDraft(`transforms:${id}`);
  const blockedBy = holds
    ? "Remove the form, API checks and transforms first to make this transition system-only."
    : saving
      ? "Wait for the form, API checks and transforms to finish saving first."
      : draft
        ? "Fix or remove the unsaved API check or transform draft first."
        : null;
  return { value, push: (next) => channel.push(next), snapshot, blockedBy };
}

/** The System-only switch. Only the system fires such a transition (an in-commit effect of another workflow, a timer, an automatic step). */
function SystemOnlyToggle({ transition, state }: { transition: TransitionDTO; state: SystemOnly }) {
  const i = useInspector(transition);
  const { value, snapshot, blockedBy } = state;
  const problems = systemOnlyProblems(i.b.problems, transition.key);
  return (
    <div className="space-y-1 rounded-md border p-2" data-testid="system-only">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`system-only-${transition.id}`} className="text-xs font-medium">
          System-only
        </label>
        <Switch id={`system-only-${transition.id}`} aria-label="System-only" checked={value} disabled={!i.editable || (!value && blockedBy !== null)} onCheckedChange={state.push} />
      </div>
      {value ? (
        <p data-testid="system-only-note" className="text-xs text-muted-foreground">
          {SYSTEM_ONLY_NOTE}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">{blockedBy ?? "Lets another workflow fire this transition from its in-commit effects; people can't."}</p>
      )}
      {problems.map((p) => (
        <p key={p.message} role="alert" data-testid="effect-problem" data-code={p.code} className="text-xs text-destructive">
          {p.message}
        </p>
      ))}
      {snapshot.status === "error" ? (
        <SaveHint snapshot={snapshot} />
      ) : (
        <p data-testid="system-only-status" className="text-xs text-muted-foreground">
          {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
        </p>
      )}
    </div>
  );
}

/**
 * The Bulk-capable switch. A bulk-capable transition is offered in the bulk bar with its form shown once; the values go to every
 * selected row. The server refuses the switch while the form has a per-row field (file, photo, location, verification, computed)
 * and names the fields; the refusal shows here and the switch falls back to the saved value.
 */
function BulkCapableToggle({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const { channel, snapshot } = useSaveChannel<boolean>(`bulkCapable:${transition.id}`, {
    save: async (bulkCapable) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { bulkCapable });
      await i.saved();
    },
    onError: i.onFailure,
    delayMs: 0,
  });
  const value = snapshot.status === "saving" ? (channel.pendingValue() ?? transition.bulkCapable) : transition.bulkCapable;
  return (
    <div className="space-y-1 rounded-md border p-2" data-testid="bulk-capable">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`bulk-capable-${transition.id}`} className="text-xs font-medium">
          Bulk-capable
        </label>
        <Switch id={`bulk-capable-${transition.id}`} aria-label="Bulk-capable" checked={value} disabled={!i.editable} onCheckedChange={(next) => channel.push(next)} />
      </div>
      <p className="text-xs text-muted-foreground">
        Offered when several rows are selected. Its form is filled once and the same values go to every row. Not possible while the form has a file, photo, location, verification or computed field.
      </p>
      {snapshot.status === "error" ? (
        <SaveHint snapshot={snapshot} />
      ) : (
        <p data-testid="bulk-capable-status" className="text-xs text-muted-foreground">
          {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
        </p>
      )}
    </div>
  );
}

/**
 * The Optional checkbox. An optional transition is offered everywhere (the record page, the Status cell menu, the bulk bar where it
 * is bulk-capable) but does not on its own make the record a task: a record counts in My tasks, the counts and "Waiting on me"
 * only while at least one of its available transitions is not optional.
 */
function OptionalToggle({ transition }: { transition: TransitionDTO }) {
  const i = useInspector(transition);
  const { channel, snapshot } = useSaveChannel<boolean>(`optional:${transition.id}`, {
    save: async (optional) => {
      await i.platform.patch(`/v1/transitions/${transition.id}`, { optional });
      await i.saved();
    },
    onError: i.onFailure,
    delayMs: 0,
  });
  const value = snapshot.status === "saving" ? (channel.pendingValue() ?? transition.optional) : transition.optional;
  return (
    <div className="space-y-1 rounded-md border p-2" data-testid="optional-transition">
      <div className="flex items-center gap-2">
        <Checkbox id={`optional-${transition.id}`} aria-label="Optional" checked={value} disabled={!i.editable} onCheckedChange={(next) => channel.push(next === true)} />
        <label htmlFor={`optional-${transition.id}`} className="text-xs font-medium">
          Optional: offered, but doesn&apos;t make the record a task
        </label>
      </div>
      {snapshot.status === "error" ? (
        <SaveHint snapshot={snapshot} />
      ) : (
        <p data-testid="optional-transition-status" className="text-xs text-muted-foreground">
          {snapshot.status === "saving" ? "Saving…" : snapshot.status === "saved" ? "Saved" : ""}
        </p>
      )}
    </div>
  );
}

const CLASSIC_KEY = "wb.classic-transition-tabs";

/** A tab value that is a valid id part (Radix builds element ids from it, and a space would split `aria-controls` in two). */
const slug = (item: string) => item.toLowerCase().replace(/[^a-z0-9]+/g, "-");

const classicListeners = new Set<() => void>();
const readClassic = () => {
  try {
    return window.localStorage.getItem(CLASSIC_KEY) === "1";
  } catch {
    return false;
  }
};

/** The one-release fallback: the old seven tabs instead of the five steps, remembered in this browser. */
function useClassicTabs(): [boolean, (v: boolean) => void] {
  const classic = React.useSyncExternalStore(
    (cb) => {
      classicListeners.add(cb);
      return () => classicListeners.delete(cb);
    },
    readClassic,
    () => false,
  );
  return [
    classic,
    (v) => {
      try {
        window.localStorage.setItem(CLASSIC_KEY, v ? "1" : "0");
      } catch {}
      classicListeners.forEach((cb) => cb());
    },
  ];
}

const PANEL_TITLE: Partial<Record<TabName, string>> = { Checks: "Checks", "API checks": "API checks", Transforms: "Transforms", "In-commit effects": "In-commit effects" };

/** The transition inspector: its endpoints, then one step per stage (who, what they fill, what must be true, what changes, after). Read-only unless the version is an editable draft. */
// The editors stay mounted (hidden when their step is inactive): each keeps its own unsaved draft, which a remount from a
// not-yet-refetched graph would replace with stale values.
/** What the last dry run of this move said about a step: a chip on the step's trigger (and its message inside the step). */
function VerdictChip({ item, verdict }: { item: string; verdict: StepVerdict }) {
  return (
    <Badge variant={verdict.status === "failed" ? "destructive" : "outline"} data-testid={`step-verdict-${slug(item)}`} data-status={verdict.status} className="h-4 px-1.5 text-[10px]">
      <span className="sr-only">, last test: </span>
      {verdict.label}
    </Badge>
  );
}

export function TransitionInspector({ transition }: { transition: TransitionDTO }) {
  const b = useBuilder();
  const from = b.graph.states.find((s) => s.key === transition.fromStateKey);
  const to = b.graph.states.find((s) => s.key === transition.toStateKey);
  const inspector = useInspector(transition);
  const [classic, setClassic] = useClassicTabs();
  const items: readonly string[] = classic ? TRANSITION_TABS : STEPS;
  const tabsOf = (item: string): readonly TabName[] => (classic ? [item as TabName] : TRANSITION_TABS.filter((t) => TAB_STEP[t] === item));
  // A tab or step name from a problem link, as an item of the shown layout.
  const itemOf = (name: string): string | null => (classic ? ((TRANSITION_TABS as readonly string[]).includes(name) ? name : null) : stepOf(name));
  const [tab, setTab] = React.useState<string>("Access");
  const system = useSystemOnly(transition);
  const off = (item: string) => system.value && tabsOf(item).every((t) => SYSTEM_ONLY_OFF_TABS.includes(t));
  // A problem link asked for a tab of this transition: open it (state adjusted while rendering, once per request), then focus it.
  const request = b.tabRequest?.id === transition.id ? b.tabRequest : null;
  const [seenRequest, setSeenRequest] = React.useState(0);
  if (request && request.n !== seenRequest) {
    setSeenRequest(request.n);
    const wanted = itemOf(request.tab);
    if (wanted && !off(wanted)) setTab(wanted);
  }
  const requestN = request?.n;
  const requestTab = request?.tab ?? null;
  const focused = React.useRef(0);
  React.useEffect(() => {
    if (requestN === undefined || focused.current === requestN) return;
    focused.current = requestN;
    // The problem's own section (the old tab it names, or the first of the step), not the first control of the whole step.
    const name = requestTab ?? "";
    const tabName = (TRANSITION_TABS as readonly string[]).includes(name) ? name : TRANSITION_TABS.find((t) => TAB_STEP[t] === name);
    const active = document.querySelector<HTMLElement>('[data-testid="transition-inspector"] [role="tabpanel"][data-state="active"]');
    const section = (tabName && active?.querySelector<HTMLElement>(`[data-testid="panel-${tabName}"]`)) || active;
    section?.scrollIntoView({ block: "nearest" });
    const usable = (el: HTMLElement) => !(el as HTMLButtonElement).disabled && el.getAttribute("aria-disabled") !== "true" && el.offsetParent !== null;
    [...(section?.querySelectorAll<HTMLElement>("input, select, textarea, button, [role=combobox], [tabindex]:not([tabindex='-1'])") ?? [])].find(usable)?.focus();
  }, [requestN, requestTab]);
  // A step that a system-only switch just turned off, or a name the other layout used, gives way to the first.
  const shown = items.includes(tab) && !off(tab) ? tab : items[0]!;
  const tabSev = tabSeverity(b.problems, transition.key, b.graph.emitters);
  const severity = (item: string): "error" | "warning" | undefined => {
    const all = tabsOf(item).map((t) => tabSev[t]);
    return all.includes("error") ? "error" : all.includes("warning") ? "warning" : undefined;
  };
  const afterEmitters = b.graph.emitters.filter((e) => e.transitionKey === transition.key && (e.emitOn ?? "transition") === "transition" && (e.target ?? "connector") === "connector").length;
  // An input schema still waiting to be saved counts too.
  const schemaNow = peekChannel<{ properties?: Record<string, unknown> }>(`input-schema:${transition.id}`)?.pendingValue() ?? transition.inputSchema;
  const unsavedDraft = ["checks", "precalls", "transforms", "input-schema"].some((g) => hasUnsavedDraft(`${g}:${transition.id}`));
  const counts: Record<string, number> = classic
    ? { Access: transition.allowedRoles.length, Form: transition.formId ? 1 : 0, Checks: transition.checks.length, "API checks": transition.preCalls.length, Transforms: transition.transforms.length, "In-commit effects": transition.commitEffects.length, After: afterEmitters }
    : stepCounts(transition, afterEmitters, inputFieldCount(schemaNow));
  const panel = (t: TabName): React.ReactNode => {
    switch (t) {
      case "Access":
        return <AccessTab transition={transition} />;
      case "Form":
        return <FormTab transition={transition} />;
      case "Checks":
        return <ChecksTab transition={transition} />;
      case "API checks":
        return <ApiChecksTab transition={transition} />;
      case "Transforms":
        return <TransformsTab transition={transition} />;
      case "In-commit effects":
        return <EffectsTab transition={transition} />;
      case "After":
        return <AfterTab transition={transition} />;
    }
  };
  // The last Test of this move (published versions only): per step, passed / failed / warning / not applied.
  const verdicts = classic ? {} : stepVerdicts(b.testSteps(transition.key) ?? []);
  const roleNames = Object.fromEntries(inspector.roleOptions.map((r) => [r.key, r.name]));
  const escalation = escalationSummary(transition, from?.id ?? null, b.graph.timers, roleNames);
  return (
    <div className="space-y-3" data-testid="transition-inspector">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">{transition.name}</h2>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <code className="font-mono">{transition.key}</code> · {from?.name ?? "Anywhere"}
            <ArrowRightIcon className="size-3" />
            {to?.name ?? transition.toStateKey}
          </p>
        </div>
        {/* A dry run runs a live run through the published definition, so it is offered on a published version only. */}
        {b.graph.version.status === "published" && (
          <Button size="sm" variant="outline" onClick={() => b.testMove(transition.key)} data-testid="test-this-move">
            <FlaskConicalIcon />
            Test this move
          </Button>
        )}
      </div>
      {!b.editable && <p className="text-xs text-muted-foreground">Read-only. Create a new draft to edit.</p>}
      <RenameKey key={transition.id + transition.key} kind="transition" id={transition.id} current={transition.key} taken={b.graph.transitions.map((t) => t.key)} />
      {classic && <SystemOnlyToggle transition={transition} state={system} />}
      {classic && <BulkCapableToggle transition={transition} />}
      {classic && <OptionalToggle transition={transition} />}
      <Tabs value={slug(shown)} onValueChange={(v) => setTab(items.find((t) => slug(t) === v) ?? items[0]!)}>
        <TabsList className="h-auto w-full flex-wrap justify-start group-data-[orientation=horizontal]/tabs:h-auto">
          {items.map((t) => (
            <TabsTrigger key={t} value={slug(t)} className="h-7 text-xs" disabled={off(t)} title={off(t) ? SYSTEM_ONLY_NOTE : undefined}>
              {t}
              {counts[t] ? (
                <span data-testid={`count-${t}`} className="text-muted-foreground">
                  {counts[t]}
                  <span className="sr-only">{counts[t] === 1 ? " item" : " items"}</span>
                </span>
              ) : null}
              {verdicts[t as keyof typeof verdicts] && <VerdictChip item={t} verdict={verdicts[t as keyof typeof verdicts]!} />}
              {severity(t) && (
                <>
                  <span aria-hidden className={`size-1.5 rounded-full ${severity(t) === "error" ? "bg-destructive" : "bg-warning-foreground"}`} />
                  <span className="sr-only">{severity(t) === "error" ? ", has errors" : ", has warnings"}</span>
                </>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
        {items.map((item) => {
          const tabs = tabsOf(item);
          return (
            <TabsContent key={item} value={slug(item)} forceMount className="space-y-4 pt-3 data-[state=inactive]:hidden">
              {verdicts[item as keyof typeof verdicts]?.message && (
                <p role="status" data-testid={`step-verdict-message-${slug(item)}`} className={`text-xs ${verdicts[item as keyof typeof verdicts]!.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                  Last test: {verdicts[item as keyof typeof verdicts]!.message}
                </p>
              )}
              {!classic && item === "Who" && (
                <>
                  <p data-testid="who-summary" className="text-xs text-muted-foreground">
                    {whoSummary(transition, roleNames)}
                  </p>
                  {escalation && (
                    <div data-testid="escalation-summary" className="space-y-1 text-xs text-muted-foreground">
                      <h3 className={sectionTitleClass}>Escalation</h3>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {escalation.lines.map((l) => (
                          <li key={l.text} data-kind={l.kind}>
                            {l.text}
                          </li>
                        ))}
                      </ul>
                      {escalation.both && (
                        <p role="status" data-testid="escalation-both" className="text-warning-foreground">
                          Two clocks escalate this move, its own hours and the state&apos;s timer, so people may be notified twice. Keep the one you want.
                        </p>
                      )}
                    </div>
                  )}
                  <SystemOnlyToggle transition={transition} state={system} />
                  <BulkCapableToggle transition={transition} />
                  <OptionalToggle transition={transition} />
                </>
              )}
              {!classic && item === "What changes" && <WhatChangesStep transition={transition} systemOnly={system.value} />}
              {!classic && item === "What must be true" && <MustBeTrueStep transition={transition} systemOnly={system.value} />}
              {!classic && item === "After" && <AfterStep transition={transition} />}
              {!(!classic && (item === "What changes" || item === "What must be true" || item === "After")) && tabs.map((t) => (
                <section key={t} className="space-y-2" data-testid={`panel-${t}`} hidden={off(t)}>
                  {!classic && tabs.length > 1 && <h3 className={sectionTitleClass}>{PANEL_TITLE[t] ?? t}</h3>}
                  {panel(t)}
                </section>
              ))}
            </TabsContent>
          );
        })}
      </Tabs>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Switch aria-label="Classic tabs" checked={classic} disabled={unsavedDraft} onCheckedChange={setClassic} />
        {unsavedDraft ? "Classic tabs (fix or remove the unsaved draft first)" : "Classic tabs (the old layout)"}
      </label>
    </div>
  );
}
