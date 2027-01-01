// Diff of two workflow export documents (SP-T4): states, transitions, emitters and timers are matched by their key (the
// document has no ids), everything else is a settings leaf. Both sides are already masked documents (`export-mask.ts`), so
// a changed secret never shows and a diff cannot leak one. Leaves come from `jsonDiff` (dot paths, `{from, to}`).

import { jsonDiff, type JsonDiff } from './json-diff';
import type { WorkflowExportDoc } from './workflow-export';

export interface ItemDiff {
  added: string[];
  removed: string[];
  changed: Record<string, JsonDiff>;
}
export interface WorkflowDiff {
  /** true when no visible difference: masked values (secrets, URL tokens) and function version pins are not compared */
  empty: boolean;
  /** `workflow.*` and `version.*` leaves */
  settings: JsonDiff;
  states: ItemDiff;
  transitions: ItemDiff;
  emitters: ItemDiff;
  timers: ItemDiff;
}

/** Emitters have no key: state, transition, target and position name one; a repeat gets `#n`. Reordering emitters therefore shows as removed + added. */
const emitterKeys = (es: WorkflowExportDoc['emitters']): [string, unknown][] => {
  const seen = new Map<string, number>();
  return es.map((e) => {
    const base = `${e.emitOn}|${e.stateKey ?? ''}|${e.transitionKey ?? ''}|${e.target}|${e.position}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return [n === 0 ? base : `${base}#${n}`, e];
  });
};

function items(a: [string, unknown][], b: [string, unknown][]): ItemDiff {
  const ma = new Map(a);
  const mb = new Map(b);
  const changed: Record<string, JsonDiff> = Object.create(null) as Record<string, JsonDiff>;
  for (const [k, va] of ma) {
    const vb = mb.get(k);
    if (vb === undefined) continue;
    const d = jsonDiff(va, vb);
    if (Object.keys(d).length > 0) changed[k] = d;
  }
  return { added: [...mb.keys()].filter((k) => !ma.has(k)), removed: [...ma.keys()].filter((k) => !mb.has(k)), changed: { ...changed } };
}

const pairs = <T extends { key: string }>(xs: T[]): [string, unknown][] => xs.map((x) => [x.key, x]);

export function diffDocs(a: WorkflowExportDoc, b: WorkflowExportDoc): WorkflowDiff {
  const settings = jsonDiff({ workflow: a.workflow, version: a.version }, { workflow: b.workflow, version: b.version });
  const states = items(pairs(a.states), pairs(b.states));
  const transitions = items(pairs(a.transitions), pairs(b.transitions));
  const emitters = items(emitterKeys(a.emitters), emitterKeys(b.emitters));
  const timers = items(a.timers.map((t) => [`${t.stateKey}/${t.key}`, t]), b.timers.map((t) => [`${t.stateKey}/${t.key}`, t]));
  const none = (i: ItemDiff) => i.added.length === 0 && i.removed.length === 0 && Object.keys(i.changed).length === 0;
  return { empty: Object.keys(settings).length === 0 && [states, transitions, emitters, timers].every(none), settings, states, transitions, emitters, timers };
}
