"use client";

import * as React from "react";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, Trash2Icon } from "lucide-react";
import type { EmitOn, InvokerDTO, StateDTO, StateTimer, StateTimerInput, TransitionDTO } from "@wb/types";
import { useConfirm } from "@wb/ui/blocks/confirm";
import { CommitInput } from "@wb/ui/blocks/commit-input";
import { CopyButton } from "@wb/ui/blocks/copy-button";
import { Field } from "@wb/ui/blocks/field";
import { RolePicker } from "@wb/ui/blocks/role-picker";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Label } from "@wb/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Switch } from "@wb/ui/components/switch";
import { useWorkspace } from "@/lib/workspace";
import { useBuilder } from "./context";
import { useInvokers, useRoles } from "./data";
import { EmitterList } from "./emitter-list";
import { failText, isRefusal } from "./fail-text";
import { ACTION_LABEL, describeAfter, draftOfTimer, isReservedTimerKey, newTimerDraft, timerInputOf, type TimerAction, type TimerDraft, type TimerUnit } from "./timer-form";
import { RenameKey } from "./rename-key";
import { StateName } from "./state-name";
import { kindChange } from "./kind-change";
import { colorAfterKindChange } from "./state-color";
import { StateLocks } from "./state-locks";
import { AssigneeRuleSection } from "./assignee-rule-section";
import { automaticOrder, moveAutomatic } from "./transition-order";
import { SaveHint, useGraphWrite } from "./transition-inspector/shared";
import { useRerender, useSaveChannel } from "./transition-inspector/use-serial-save";
import { sectionTitleClass } from "@wb/ui/lib/typography";

// OPEN INTERFACE QUESTIONS (semantics unchanged; for D): (1) `StateDTO.signalUrl` is `null` on D's branch ("Task 16 fills the
// URL"), so the signal URL shown is `signalUrl` when set, else the `webhookUrl` of the workflow's enabled signal invokers
// that fire one of the state's transitions; (2) timers of a from-anywhere transition (`fromStateKey: ""`) are offered
// as fireable from every state, D's rule for which transitions a timer may fire is not written down; (3) timer keys
// starting `escalate:` are reserved for publish-made escalation timers and are shown read-only.

const KIND_HINT: Record<StateDTO["kind"], string> = {
  initial: "Runs start here",
  normal: "",
  final: "The run completes here",
  error: "The run fails here",
};

const STATE_HOOKS: EmitOn[] = ["state_enter", "state_exit"];

/** The state inspector: what the state is, whether it waits for a signal, its timers and the transitions around it. */
export function StateInspector({ state }: { state: StateDTO }) {
  const b = useBuilder();
  const outgoing = b.graph.transitions.filter((t) => t.fromStateKey === state.key);
  const incoming = b.graph.transitions.filter((t) => t.toStateKey === state.key);
  const nameOf = (key: string) => b.graph.states.find((s) => s.key === key)?.name ?? (key === "" ? "Anywhere" : key);
  return (
    <div className="space-y-5" data-testid="state-inspector">
      <div>
        <h2 className="font-medium">{state.name}</h2>
        <p className="text-xs text-muted-foreground">
          <code className="font-mono">{state.key}</code> · {state.kind}
          {KIND_HINT[state.kind] && ` · ${KIND_HINT[state.kind]}`}
        </p>
        {!b.editable && <p className="mt-1 text-xs text-muted-foreground">Read-only. Create a new draft to edit.</p>}
      </div>

      <StateName key={state.id} state={state} />
      <RenameKey key={state.id + state.key} kind="state" id={state.id} current={state.key} taken={b.graph.states.map((s) => s.key)} />
      <KindColourSection state={state} />
      <WaitsSection state={state} outgoing={outgoing} />
      <AssigneeRuleSection key={state.id} state={state} />
<TimersSection state={state} />
      <StateLocks state={state} />

      <section className="space-y-2" data-testid="state-emitters">
        <h3 className={sectionTitleClass}>Emitters</h3>
        <EmitterList scope={`state:${state.id}`} on={STATE_HOOKS} stateKey={state.key} intro="When a run enters or leaves this state: publish an event, call another workflow, POST a webhook, notify people, create or update rows, or call a connector." />
      </section>

      <OutgoingSection outgoing={[...outgoing, ...b.graph.transitions.filter((t) => t.fromStateKey === "")]} nameOf={nameOf} />

      <section className="space-y-1.5" data-testid="state-incoming">
        <h3 className={sectionTitleClass}>Coming in</h3>
        {incoming.length === 0 && <p className="text-xs text-muted-foreground">None yet.</p>}
        <div className="-mx-2">
          {incoming.map((t) => (
            <button key={t.id} type="button" onClick={() => b.select({ kind: "transition", id: t.id })} className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent">
              <ArrowLeftIcon className="size-3.5 text-muted-foreground" />
              <span className="font-medium">{t.name}</span>
              <span className="truncate text-xs text-muted-foreground">from {nameOf(t.fromStateKey)}</span>
              {t.isAutomatic && <span className="ml-auto text-xs text-accent-2-foreground">auto</span>}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------------------------------- kind and colour

const KINDS: StateDTO["kind"][] = ["initial", "normal", "final", "error"];
const KIND_LABEL: Record<StateDTO["kind"], string> = { initial: "Start", normal: "Step", final: "Done", error: "Failed" };
const SWATCHES: { name: string; value: string }[] = [
  { name: "Grey", value: "#64748b" },
  { name: "Blue", value: "#2563eb" },
  { name: "Green", value: "#16a34a" },
  { name: "Amber", value: "#d97706" },
  { name: "Red", value: "#dc2626" },
  { name: "Purple", value: "#9333ea" },
];

/**
 * What the state is (start, step, done, failed) and its colour on the canvas and in the status column. Each has its own
 * save channel: a slow save never lands after a newer pick, and a refusal (a second start state, say) falls back to the
 * server's value with the reason shown.
 */
function KindColourSection({ state }: { state: StateDTO }) {
  const w = useGraphWrite();
  const kind = useSaveChannel<StateDTO["kind"]>(`kind:${state.id}`, {
    save: async (v) => {
      await w.platform.patch(`/v1/states/${state.id}`, { kind: v });
      await w.saved();
    },
    onError: w.onFailure,
    delayMs: 0,
  });
  const colour = useSaveChannel<string>(`colour:${state.id}`, {
    save: async (v) => {
      await w.platform.patch(`/v1/states/${state.id}`, { color: v });
      await w.saved();
    },
    onError: w.onFailure,
    delayMs: 0,
  });
  const rerender = useRerender();
  const b = useBuilder();
  const confirm = useConfirm();
  const [blocked, setBlocked] = React.useState<string | null>(null);
  const k = kind.channel.pendingValue() ?? state.kind;
  const c = colour.channel.pendingValue() ?? state.color;
  const pickKind = async (next: StateDTO["kind"]) => {
    const change = kindChange({ ...state, kind: k }, next, b.graph.states, b.graph.transitions);
    setBlocked(change && "block" in change ? change.block : null);
    if (change && "block" in change) return;
    if (change && !(await confirm({ title: `Change ${state.name} to ${KIND_LABEL[next]}?`, description: change.confirm, confirmLabel: "Change kind" }))) return;
    kind.channel.push(next);
    const suggested = colorAfterKindChange(k, next, c);
    if (suggested !== (c ?? "")) colour.channel.push(suggested);
    rerender();
  };
  return (
    <section className="space-y-2" data-testid="kind-colour">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={`kind-${state.id}`} className="text-sm font-medium">
          Kind
        </Label>
        <Select value={k} disabled={!w.editable} onValueChange={(v) => void pickKind(v as StateDTO["kind"])}>
          <SelectTrigger id={`kind-${state.id}`} size="sm" className="w-40" aria-label="Kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {KINDS.map((x) => (
              <SelectItem key={x} value={x}>
                {KIND_LABEL[x]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {blocked && (
        <p role="alert" data-testid="kind-blocked" className="text-xs text-destructive">
          {blocked}
        </p>
      )}
      <SaveHint snapshot={kind.snapshot} />
      <div role="radiogroup" aria-label="Colour" className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-sm font-medium">Colour</span>
        {SWATCHES.map((x) => (
          <button key={x.value} type="button" role="radio" aria-checked={c === x.value} aria-label={x.name} disabled={!w.editable} onClick={() => {
              colour.channel.push(x.value);
              rerender();
            }} className="size-6 rounded-full border-2 focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50" style={{ background: x.value, borderColor: c === x.value ? "var(--foreground)" : "transparent" }} />
        ))}
        <Button size="xs" variant="ghost" role="radio" aria-checked={c === ""} disabled={!w.editable || c === ""} onClick={() => {
            colour.channel.push("");
            rerender();
          }}>
          None
        </Button>
      </div>
      <SaveHint snapshot={colour.snapshot} />
    </section>
  );
}

// ---------------------------------------------------------------------------------------- transitions out of the state

/**
 * The transitions that leave the state. Automatic ones fire by themselves, first-listed first (priority descending, then
 * key: the engine's rule), so they are listed in that order with move buttons; the switch makes a transition automatic
 * or manual. Moving renumbers the priorities n-1..0 in one pass, so ties never decide the order.
 */
function OutgoingSection({ outgoing, nameOf }: { outgoing: TransitionDTO[]; nameOf: (key: string) => string }) {
  const w = useGraphWrite();
  const [error, setError] = React.useState<unknown>(null);
  const [busy, setBusy] = React.useState(false);
  const [said, setSaid] = React.useState("");
  // After a move the row's buttons re-render in a new place (and one may now be disabled): focus goes back to the
  // moved row's same button, else its other one, and the new place is announced.
  const refocus = React.useRef<{ id: string; dir: "earlier" | "later"; place: number } | null>(null);
  const run = async (writes: { id: string; body: Record<string, unknown> }[], after?: () => void) => {
    if (writes.length === 0) return;
    setBusy(true);
    setError(null);
    refocus.current = null;
    try {
      for (const x of writes) await w.platform.patch(`/v1/transitions/${x.id}`, x.body);
      after?.();
    } catch (e) {
      setError(e);
      w.onFailure(e);
    } finally {
      // the graph is refetched either way (a failed move shows the server's order again) before the buttons come back
      await w.saved().catch(() => {});
      setBusy(false);
    }
  };
  const move = (t: TransitionDTO, by: -1 | 1, at: number) =>
    void run(
      moveAutomatic(outgoing, t.id, by).map((p) => ({ id: p.id, body: { priority: p.priority } })),
      () => {
        refocus.current = { id: t.id, dir: by < 0 ? "earlier" : "later", place: at + by };
        setSaid(`${t.name} moved to place ${at + by + 1} of ${auto.length}`);
      },
    );
  const auto = automaticOrder([...outgoing]);
  // Focus moves only once the list on screen shows the row in its new place: the refetch that follows a save can reach the
  // screen after the buttons come back (busy false), and focusing then would land on a button that the reorder disables or
  // removes, dropping focus to the page.
  React.useEffect(() => {
    const r = refocus.current;
    if (!r || busy || auto[r.place]?.id !== r.id) return;
    refocus.current = null;
    const q = (d: string) => document.querySelector<HTMLButtonElement>(`[data-move="${r.id}:${d}"]:not(:disabled)`);
    (q(r.dir) ?? q(r.dir === "earlier" ? "later" : "earlier"))?.focus();
  });
  const manual = outgoing.filter((t) => !t.isAutomatic);
  const row = (t: TransitionDTO, at?: number) => (
    <li key={t.id} className="flex items-center gap-1.5" data-testid={`out-${t.key}`}>
      <button type="button" onClick={() => w.b.select({ kind: "transition", id: t.id })} className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent">
        <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">{t.name}</span>
        <span className="truncate text-xs text-muted-foreground">{t.fromStateKey === "" ? "from anywhere, " : ""}to {nameOf(t.toStateKey)}</span>
      </button>
      {at !== undefined && (
        <>
          <Button size="icon-xs" variant="ghost" aria-label={`Try ${t.name} earlier`} disabled={!w.editable || busy || at === 0} data-move={`${t.id}:earlier`} onClick={() => move(t, -1, at)}>
            <ArrowUpIcon />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={`Try ${t.name} later`} disabled={!w.editable || busy || at === auto.length - 1} data-move={`${t.id}:later`} onClick={() => move(t, 1, at)}>
            <ArrowDownIcon />
          </Button>
        </>
      )}
      <Switch aria-label={`${t.name}: fires automatically`} checked={t.isAutomatic} disabled={!w.editable || busy} onCheckedChange={(v) => void run([{ id: t.id, body: { isAutomatic: v } }])} />
    </li>
  );
  return (
    <section className="space-y-1.5" data-testid="state-outgoing">
      <h3 className={sectionTitleClass}>Going out</h3>
      {outgoing.length === 0 && <p className="text-xs text-muted-foreground">None yet.</p>}
      {auto.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">Automatic: tried in this order after a run enters or changes in this state; the first whose checks pass fires. &quot;From anywhere&quot; transitions are tried here too and share this order.</p>
          <ol className="-mx-2 space-y-0.5" data-testid="auto-order">
            {auto.map((t, i) => row(t, i))}
          </ol>
        </>
      )}
      {manual.length > 0 && (
        <>
          {auto.length > 0 && <p className="text-xs text-muted-foreground">Manual: a person fires them.</p>}
          <ul className="-mx-2 space-y-0.5">{manual.map((t) => row(t))}</ul>
        </>
      )}
      <p role="status" data-testid="outgoing-status" className="sr-only">
        {said}
      </p>
      {error != null && (
        <p role="alert" data-testid="outgoing-error" className="text-xs text-destructive">
          Not saved: {failText(error)}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------- waits for signal

/**
 * "Waits for a signal": a run in this state is moved on by an outside signal (a webhook or event invoker in signal
 * mode) instead of a person. The switch has its own save channel: a slow save never lands after a newer toggle, and a
 * refusal falls back to the server's value (the switch shows the value being saved only while a save is running).
 */
function WaitsSection({ state, outgoing }: { state: StateDTO; outgoing: TransitionDTO[] }) {
  const w = useGraphWrite();
  const { channel, snapshot } = useSaveChannel<boolean>(`waits:${state.id}`, {
    save: async (waitsForSignal) => {
      await w.platform.patch(`/v1/states/${state.id}`, { waitsForSignal });
      await w.saved();
    },
    onError: w.onFailure,
    delayMs: 0,
  });
  const rerender = useRerender();
  const value = channel.pendingValue() ?? state.waitsForSignal;
  return (
    <section className="space-y-2" data-testid="waits-section">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={`waits-${state.id}`} className="text-sm font-medium">
          Waits for a signal
        </Label>
        <Switch id={`waits-${state.id}`} aria-label="Waits for a signal" checked={value} disabled={!w.editable} onCheckedChange={(v) => {
            channel.push(v);
            rerender();
          }} />
      </div>
      <p className="text-xs text-muted-foreground">A run in this state waits for an outside signal (an invoker in signal mode) instead of a person.</p>
      <SaveHint snapshot={snapshot} />
      {value && <SignalInfo state={state} outgoing={outgoing} />}
    </section>
  );
}

/** Where a waiting state is signalled: `state.signalUrl` when D fills it, else the signal invokers that fire one of its transitions. */
function SignalInfo({ state, outgoing }: { state: StateDTO; outgoing: TransitionDTO[] }) {
  const b = useBuilder();
  const { canEdit } = useWorkspace();
  const canDesign = canEdit("design_workflows");
  const invokers = useInvokers(b.graph.workflow.id, canDesign);
  // A signal invoker fires a transition by key; a from-anywhere transition (no source state) counts for every state.
  const keys = new Set([...outgoing.map((t) => t.key), ...b.graph.transitions.filter((t) => t.fromStateKey === "").map((t) => t.key)]);
  const signals = (invokers.data ?? []).filter((i) => i.mode === "signal" && i.enabled !== false && i.signalTransitionKey != null && keys.has(i.signalTransitionKey));
  const url = state.signalUrl;
  return (
    <div className="space-y-2 rounded-md bg-muted/50 p-2 text-xs">
      {url && (
        <div data-testid="signal-url" className="flex items-center gap-1.5">
          <code className="min-w-0 flex-1 font-mono break-all">{url}</code>
          <CopyButton size="xs" variant="ghost" text={url} label="Copy" />
        </div>
      )}
      {signals.length > 0 && (
        <ul data-testid="signal-invokers" className="space-y-1.5">
          {signals.map((i) => (
            <SignalInvokerRow key={i.id} invoker={i} />
          ))}
        </ul>
      )}
      {!url && signals.length === 0 && !invokers.isPending && (
        <div data-testid="signal-prompt" className="space-y-1.5">
          {!canDesign ? (
            <p className="text-muted-foreground">Signal invokers are listed for people who can design workflows.</p>
          ) : invokers.isError ? (
            <p className="text-destructive">Could not load this workflow&apos;s invokers.</p>
          ) : (
            <>
              <p>No signal invoker fires a transition from this state yet. Add a webhook or event invoker in signal mode to the workflow&apos;s invokers.</p>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  // The Initiators tab of the workflow inspector (Task 11), where the signal initiator is added.
                  b.setWorkflowTab("Initiators");
                  b.select(null);
                }}
              >
                Open initiators
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SignalInvokerRow({ invoker: i }: { invoker: InvokerDTO }) {
  return (
    <li className="space-y-0.5">
      <p className="text-muted-foreground">
        {i.kind === "webhook" ? "Webhook" : i.kind === "event" ? "Event" : i.kind} · fires <code className="font-mono">{i.signalTransitionKey}</code>
      </p>
      {i.webhookUrl ? (
        <div className="flex items-center gap-1.5">
          <code className="min-w-0 flex-1 font-mono break-all">{i.webhookUrl}</code>
          <CopyButton size="xs" variant="ghost" text={i.webhookUrl} label="Copy" />
        </div>
      ) : (
        <p className="text-muted-foreground">No URL for this kind of invoker.</p>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------------------------------- timers

/**
 * Drafts a timer card holds back because they are not a valid timer yet, by timer id. A card that unmounts (another
 * state or transition selected) and comes back shows the draft again instead of the server's older values.
 */
const heldDrafts = new Map<string, TimerDraft>();

/** The last value a timer's save failed with (network, 5xx), by timer id: kept until it saves or is refused, so a remount and Retry use it. */
const failedInputs = new Map<string, StateTimerInput>();

const sameInput = (a: StateTimerInput, b: StateTimerInput) => JSON.stringify(a) === JSON.stringify(b);

function TimersSection({ state }: { state: StateDTO }) {
  const b = useBuilder();
  const timers = b.graph.timers.filter((t) => t.stateId === state.id);
  // What a timer can fire: a transition leaving this state, or one that can be fired from anywhere.
  const fireable = b.graph.transitions.filter((t) => t.fromStateKey === state.key || t.fromStateKey === "");
  return (
    <section className="space-y-2" data-testid="timers-section">
      <h3 className={sectionTitleClass}>Timers</h3>
      <p className="text-xs text-muted-foreground">Act on a run that has sat in this state for a while: notify roles, escalate, or fire a transition.</p>
      {timers.length === 0 && <p className="text-xs text-muted-foreground">No timers.</p>}
      {timers.map((t) => (isReservedTimerKey(t.key) ? <ReservedTimer key={t.id} timer={t} /> : <TimerCard key={t.id} timer={t} state={state} outgoing={fireable} />))}
      {b.editable && <NewTimerForm state={state} outgoing={fireable} />}
    </section>
  );
}

/** Timers publish makes from a transition's escalation setting: shown, never edited here. */
function ReservedTimer({ timer }: { timer: StateTimer }) {
  return (
    <div className="rounded-md border p-2 text-xs text-muted-foreground" data-testid="timer-card-reserved">
      After {describeAfter(timer.afterMinutes)}
      {timer.businessHours && " of business hours"}: {ACTION_LABEL[timer.action].toLowerCase()} ({timer.roles.join(", ") || "no roles"}). Made from the transition&apos;s escalation setting.
    </div>
  );
}

function TimerCard({ timer, state, outgoing }: { timer: StateTimer; state: StateDTO; outgoing: TransitionDTO[] }) {
  const w = useGraphWrite();
  const confirm = useConfirm();
  const { options } = useRoles();
  const { channel, snapshot } = useSaveChannel<StateTimerInput>(`timer:${timer.id}`, {
    save: async (input) => {
      // Recorded before the request: if it fails (not a refusal) this is the value Retry and a remount must use.
      failedInputs.set(timer.id, input);
      await w.platform.patch(`/v1/timers/${timer.id}`, input);
      failedInputs.delete(timer.id);
      await w.saved();
      // The graph now holds what was saved: follow it again unless a newer edit is being typed.
      setDraft((cur) => {
        if (!cur) return cur;
        const r = timerInputOf(state.key, cur);
        return r.ok && sameInput(r.value, input) ? null : cur;
      });
    },
    onError: (e) => {
      w.onFailure(e);
      if (isRefusal(e)) {
        // A refused role: drop what waits and go back to the last values the server accepted.
        channel.discard();
        heldDrafts.delete(timer.id);
        failedInputs.delete(timer.id);
        setDraft(null);
      }
    },
    delayMs: 400,
  });
  // A remount starts from the draft held back, else from the value last pushed, else from the server: never from a stale graph.
  const [draft, setDraft] = React.useState<TimerDraft | null>(() => {
    const pending = channel.pendingValue() ?? failedInputs.get(timer.id);
    return heldDrafts.get(timer.id) ?? (pending ? draftOfTimer(pending) : null);
  });
  // The unit being edited in: kept when the server's value comes back, until the card is remounted.
  const [unit, setUnit] = React.useState<TimerUnit | undefined>(() => draft?.unit);
  const shown = draft ?? draftOfTimer(timer, unit);
  const parsed = timerInputOf(state.key, shown);
  const failed = snapshot.status === "error";
  const unsaved = !parsed.ok || failed;
  const dirty = unsaved || snapshot.status === "saving";
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const edit = (patch: Partial<TimerDraft>) => {
    const next = { ...shown, ...patch };
    setDraft(next);
    setUnit(next.unit);
    const r = timerInputOf(state.key, next);
    if (r.ok) {
      heldDrafts.delete(timer.id);
      channel.push(r.value);
    } else {
      // Not a valid timer yet: hold it here, and don't let an older valid value that still waits go out behind it.
      heldDrafts.set(timer.id, next);
      channel.discard();
    }
  };
  async function remove() {
    if (!(await confirm({ title: `Delete the ${describeAfter(timer.afterMinutes)} timer?`, confirmLabel: "Delete", destructive: true }))) return;
    try {
      channel.discard();
      heldDrafts.delete(timer.id);
      await w.platform.del(`/v1/timers/${timer.id}`);
      await w.saved();
    } catch (e) {
      w.onFailure(e);
      setRemoveError(failText(e));
    }
  }
  const [removeError, setRemoveError] = React.useState<string | null>(null);
  return (
    <div className="space-y-2 rounded-md border p-2" data-testid="timer-card">
      <fieldset disabled={!w.editable} className="space-y-2">
        <TimerFields commit idPrefix={timer.id} draft={shown} onChange={edit} errors={parsed.ok ? {} : parsed.errors} outgoing={outgoing} roleOptions={options} disabled={!w.editable} />
      </fieldset>
      {!parsed.ok && (
        <p role="alert" data-testid="timer-unsaved" className="text-xs text-destructive">
          Not saved: fix the highlighted fields. Leaving now loses this edit.
        </p>
      )}
      {parsed.ok && failed ? (
        <div className="flex items-center gap-2">
          <p role="alert" data-testid="timer-unsaved" className="min-w-0 flex-1 text-xs text-destructive">
            Not saved: {failText(snapshot.error)}
            {isRefusal(snapshot.error) && ". The timer went back to its last saved values."}
          </p>
          {!isRefusal(snapshot.error) && (
            <Button size="xs" variant="outline" onClick={() => channel.push(failedInputs.get(timer.id) ?? parsed.value)}>
              Retry
            </Button>
          )}
        </div>
      ) : (
        parsed.ok && <SaveHint snapshot={snapshot} />
      )}
      {removeError && (
        <p role="alert" className="text-xs text-destructive">
          {removeError}
        </p>
      )}
      {w.editable && (
        <div className="flex justify-end">
          <Button size="xs" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void remove()}>
            <Trash2Icon />
            Delete timer
          </Button>
        </div>
      )}
    </div>
  );
}

function NewTimerForm({ state, outgoing }: { state: StateDTO; outgoing: TransitionDTO[] }) {
  const w = useGraphWrite();
  const { options } = useRoles();
  const taken = w.b.graph.timers.map((t) => t.key);
  const [draft, setDraft] = React.useState<TimerDraft>(() => newTimerDraft(taken));
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const parsed = timerInputOf(state.key, draft);
  async function add() {
    if (!parsed.ok || pending) return;
    setPending(true);
    setError(null);
    try {
      const made = await w.platform.post<StateTimer>(`/v1/workflow-versions/${w.b.graph.version.id}/timers`, parsed.value);
      await w.saved();
      setDraft(newTimerDraft([...taken, made.key]));
    } catch (e) {
      w.onFailure(e);
      setError(failText(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="space-y-2 rounded-md border border-dashed p-2" data-testid="timer-form-new">
      <p className="text-xs font-medium">New timer</p>
      <TimerFields idPrefix="new" draft={draft} onChange={(p) => setDraft({ ...draft, ...p })} errors={parsed.ok ? {} : parsed.errors} outgoing={outgoing} roleOptions={options} disabled={false} />
      {error && (
        <p role="alert" data-testid="timer-add-error" className="text-xs text-destructive">
          Not added: {error}
        </p>
      )}
      <Button size="sm" variant="outline" disabled={!parsed.ok || pending} onClick={() => void add()} aria-describedby={parsed.ok ? undefined : "timer-add-hint"}>
        Add timer
      </Button>
      {!parsed.ok && (
        <p id="timer-add-hint" className="text-xs text-muted-foreground">
          Fix the highlighted fields first.
        </p>
      )}
    </div>
  );
}

/** The fields of a timer, shared by the card and the new-timer form. Controlled; the parent decides what saving means. */
function TimerFields({
  idPrefix,
  draft,
  onChange,
  errors,
  outgoing,
  roleOptions,
  disabled,
  commit = false,
}: {
  /** A saved card: text fields save on blur / Enter, not on every keystroke. The new-timer form keeps live typing (its Add button follows the draft). */
  commit?: boolean;
  idPrefix: string;
  draft: TimerDraft;
  onChange: (patch: Partial<TimerDraft>) => void;
  errors: Partial<Record<"key" | "after" | "transition" | "roles", string>>;
  outgoing: TransitionDTO[];
  roleOptions: React.ComponentProps<typeof RolePicker>["roles"];
  disabled: boolean;
}) {
  const id = (n: string) => `${idPrefix}-${n}`;
  return (
    <>
      <div className="flex items-start gap-2">
        <Field label="After" htmlFor={id("after")} error={errors.after} className="min-w-0 flex-1">
          <TimerText commit={commit} id={id("after")} aria-label="After" aria-invalid={errors.after ? true : undefined} aria-describedby={errors.after ? `${id("after")}-error` : undefined} inputMode="numeric" value={draft.amount} disabled={disabled} onText={(t) => onChange({ amount: t })} />
        </Field>
        <Field label="Unit" className="w-28">
          <Select value={draft.unit} disabled={disabled} onValueChange={(v) => onChange({ unit: v as TimerUnit })}>
            <SelectTrigger className="w-full" aria-label="Unit">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="minutes">Minutes</SelectItem>
              <SelectItem value="hours">Hours</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <Switch id={id("bh")} aria-label="Business hours only" checked={draft.businessHours} disabled={disabled} onCheckedChange={(v) => onChange({ businessHours: v })} />
        <Label htmlFor={id("bh")} className="text-sm font-normal">
          Count business hours only
        </Label>
      </div>
      <Field label="Action">
        <Select value={draft.action} disabled={disabled} onValueChange={(v) => onChange({ action: v as TimerAction })}>
          <SelectTrigger className="w-full" aria-label="Action">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(ACTION_LABEL) as TimerAction[]).map((a) => (
              <SelectItem key={a} value={a}>
                {ACTION_LABEL[a]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {draft.action === "fire_transition" ? (
        <Field label="Transition to fire" error={errors.transition}>
          <Select value={draft.transitionKey || undefined} disabled={disabled} onValueChange={(v) => onChange({ transitionKey: v })}>
            <SelectTrigger className="w-full" aria-label="Transition to fire">
              <SelectValue placeholder="Pick a transition" />
            </SelectTrigger>
            <SelectContent>
              {outgoing.map((t) => (
                <SelectItem key={t.key} value={t.key}>
                  {t.name} ({t.key})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      ) : (
        <Field label="Roles" error={errors.roles}>
          <div data-testid="timer-roles">
            <RolePicker roles={roleOptions} value={draft.roles} onChange={(v) => onChange({ roles: v ?? [] })} disabled={disabled} />
          </div>
        </Field>
      )}
      <Field label="Key" htmlFor={id("key")} error={errors.key}>
        <TimerText commit={commit} id={id("key")} aria-label="Timer key" aria-invalid={errors.key ? true : undefined} aria-describedby={errors.key ? `${id("key")}-error` : undefined} className="font-mono text-xs md:text-xs" value={draft.key} disabled={disabled} onText={(t) => onChange({ key: t })} />
      </Field>
    </>
  );
}

type TimerTextProps = Omit<React.ComponentProps<typeof Input>, "onChange" | "value"> & { commit: boolean; value: string; onText: (t: string) => void };
function TimerText({ commit, value, onText, ...props }: TimerTextProps) {
  return commit ? <CommitInput {...props} value={value} onCommit={onText} /> : <Input {...props} value={value} onChange={(e) => onText(e.target.value)} />;
}
