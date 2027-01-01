// Copy / paste of a state or a transition inside one workspace (SP-T4). The clipboard holds a small JSON "fragment"; paste
// plans the rows to create through the normal add-state / add-transition routes. A fragment refers to ids of its own
// workspace (forms, functions, tables), so it is refused anywhere else: Export / Import is the way between workspaces.

import type { StateDTO, StateInput, TransitionDTO, TransitionInput } from "@wb/types";

export const FRAGMENT_FORMAT = "wb.workflow-fragment";

export interface Fragment {
  format: typeof FRAGMENT_FORMAT;
  formatVersion: 1;
  workspaceId: string;
  states: StateInput[];
  transitions: TransitionInput[];
}

/** What a copy of this state (with its self-loops) or this transition holds. Access rules (roles, condition, four-eyes) are not part of the input shape and are not copied. */
export function buildFragment(wsId: string, graph: { states: StateDTO[]; transitions: TransitionDTO[] }, sel: { kind: string; id: string } | null): Fragment | null {
  const base = { format: FRAGMENT_FORMAT, formatVersion: 1, workspaceId: wsId } as const;
  if (sel?.kind === "state") {
    const s = graph.states.find((x) => x.id === sel.id);
    if (!s) return null;
    return { ...base, states: [stateInput(s)], transitions: graph.transitions.filter((t) => t.fromStateKey === s.key && t.toStateKey === s.key).map(transitionInput) };
  }
  if (sel?.kind === "transition") {
    const t = graph.transitions.find((x) => x.id === sel.id);
    return t ? { ...base, states: [], transitions: [transitionInput(t)] } : null;
  }
  return null;
}

const stateInput = (s: StateInput): StateInput => ({ key: s.key, name: s.name, kind: s.kind, position: s.position, waitsForSignal: s.waitsForSignal, color: s.color });
const transitionInput = (t: TransitionInput): TransitionInput => ({
  key: t.key,
  name: t.name,
  fromStateKey: t.fromStateKey,
  toStateKey: t.toStateKey,
  formId: t.formId,
  inputSchema: t.inputSchema,
  isAutomatic: t.isAutomatic,
  priority: t.priority,
  checks: t.checks,
  preCalls: t.preCalls,
  transforms: t.transforms,
  mappings: t.mappings,
  onPrecheckFailure: t.onPrecheckFailure,
  readAs: t.readAs,
  commitEffects: t.commitEffects,
  systemOnly: t.systemOnly,
});

export type ParsedFragment = { ok: true; fragment: Fragment } | { ok: false; error: string | null };

/** `error: null` = the text is not a fragment at all (an ordinary paste: stay silent). */
export function parseFragment(text: string): ParsedFragment {
  if (!text.includes(FRAGMENT_FORMAT)) return { ok: false, error: null };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, error: null };
  }
  const o = v as Partial<Fragment> | null;
  if (!o || typeof o !== "object" || o.format !== FRAGMENT_FORMAT) return { ok: false, error: null };
  if (o.formatVersion !== 1) return { ok: false, error: `Unsupported copy format version ${String(o.formatVersion)}.` };
  if (typeof o.workspaceId !== "string" || !Array.isArray(o.states) || !Array.isArray(o.transitions)) return { ok: false, error: "This copy is damaged." };
  const num = (n: unknown) => typeof n === "number" && Number.isFinite(n);
  const row = (x: unknown) => !!x && typeof x === "object" && typeof (x as { key?: unknown }).key === "string" && typeof (x as { name?: unknown }).name === "string";
  const pos = (x: { position?: { x?: unknown; y?: unknown } }) => x.position === undefined || (!!x.position && num(x.position.x) && num(x.position.y));
  if (!o.states.every((x) => row(x) && pos(x)) || !o.transitions.every((x) => row(x) && typeof x.fromStateKey === "string" && typeof x.toStateKey === "string")) return { ok: false, error: "This copy is damaged." };
  if (o.states.length > 50 || o.transitions.length > 200) return { ok: false, error: "This copy is too large to paste." };
  return { ok: true, fragment: o as Fragment };
}

/** `key`, `key_2`, `key_3` … the first one not in `taken`. */
export function freeKey(key: string, taken: Set<string>): string {
  if (!taken.has(key)) return key;
  const stem = key.replace(/_\d+$/, "");
  for (let n = 2; ; n++) {
    const k = `${stem}_${n}`.slice(0, 63);
    if (!taken.has(k)) return k;
  }
}

export interface PastePlan {
  states: StateInput[];
  transitions: TransitionInput[];
  /** things left out, one line each */
  dropped: string[];
}

/** Rows to create in the target draft. Keys that clash get a suffix; a transition whose end is neither pasted nor already in the draft is dropped; a form id is kept only in its own workspace. */
export function planPaste(f: Fragment, wsId: string, target: { stateKeys: string[]; transitionKeys: string[]; hasInitial: boolean }): PastePlan | { error: string } {
  if (f.workspaceId !== wsId) return { error: "This was copied from another workspace. Use Export and Import to move a workflow between workspaces." };
  const stateKeys = new Set(target.stateKeys);
  const transitionKeys = new Set(target.transitionKeys);
  const renamed = new Map<string, string>();
  let initial = target.hasInitial;
  const states = f.states.map((raw): StateInput => {
    const s = stateInput(raw);
    const key = freeKey(s.key, stateKeys);
    stateKeys.add(key);
    renamed.set(s.key, key);
    const kind = s.kind === "initial" && initial ? "normal" : s.kind;
    if (kind === "initial") initial = true;
    return { ...s, key, kind, position: s.position ? { x: s.position.x + 40, y: s.position.y + 40 } : undefined };
  });
  const dropped: string[] = [];
  const known = new Set(target.stateKeys);
  // which transitions survive (both ends exist), before any key is chosen
  const alive = f.transitions.flatMap((raw) => {
    const t = transitionInput(raw);
    const from = renamed.get(t.fromStateKey) ?? (known.has(t.fromStateKey) ? t.fromStateKey : null);
    const to = renamed.get(t.toStateKey) ?? (known.has(t.toStateKey) ? t.toStateKey : null);
    if (!from || !to) {
      dropped.push(`transition '${t.key}' (state '${!from ? t.fromStateKey : t.toStateKey}' is not in this draft)`);
      return [];
    }
    const key = freeKey(t.key, transitionKeys);
    transitionKeys.add(key);
    return [{ t, key, from, to }];
  });
  const newKey = new Map(alive.map((x) => [x.t.key, x.key]));
  const existing = new Set(target.transitionKeys);
  const transitions = alive.map(({ t, key, from, to }): TransitionInput => {
    const fire = t.onPrecheckFailure?.fireTransition;
    let onPrecheckFailure = t.onPrecheckFailure;
    if (onPrecheckFailure && fire !== undefined) {
      const mapped = newKey.get(fire) ?? (existing.has(fire) ? fire : undefined);
      if (mapped === undefined) dropped.push(`the follow-up transition '${fire}' of '${t.key}'`);
      onPrecheckFailure = { ...onPrecheckFailure, fireTransition: mapped };
    }
    return { ...t, key, fromStateKey: from, toStateKey: to, onPrecheckFailure };
  });
  return { states, transitions, dropped };
}
