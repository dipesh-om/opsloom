// View model of a workflow version diff (SP-T4): `GET workflow-versions/:id/diff` turned into titled sections of rows.

export type Leaves = Record<string, { from: unknown; to: unknown }>;
export interface ItemDiffDTO {
  added: string[];
  removed: string[];
  changed: Record<string, Leaves>;
}
export interface WorkflowDiffDTO {
  from: { id: string; version: number; status: string };
  to: { id: string; version: number; status: string };
  diff: { empty: boolean; settings: Leaves; states: ItemDiffDTO; transitions: ItemDiffDTO; emitters: ItemDiffDTO; timers: ItemDiffDTO };
}

export interface DiffRow {
  kind: "added" | "removed" | "changed";
  label: string;
  /** one line per changed leaf: `path: from → to` */
  leaves: string[];
}
export interface DiffSection {
  title: string;
  rows: DiffRow[];
}

const show = (v: unknown): string => {
  const s = v === null || v === undefined ? "none" : typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
};
const leafLines = (l: Leaves): string[] => Object.entries(l).map(([path, { from, to }]) => `${path}: ${show(from)} → ${show(to)}`);

/** Emitters are keyed `emitOn|state|transition|target|position[#n]`; show it as words. */
export function emitterLabel(key: string): string {
  const [emitOn, state, transition, target, pos] = key.split("|");
  return `${(emitOn ?? "").replace(/_/g, " ")} · ${state || transition || "any"} · ${target ?? ""}${pos && pos !== "0" ? ` #${pos}` : ""}`;
}

function section(title: string, d: ItemDiffDTO, label: (k: string) => string = (k) => k): DiffSection {
  return {
    title,
    rows: [
      ...d.added.map((k): DiffRow => ({ kind: "added", label: label(k), leaves: [] })),
      ...d.removed.map((k): DiffRow => ({ kind: "removed", label: label(k), leaves: [] })),
      ...Object.entries(d.changed).map(([k, l]): DiffRow => ({ kind: "changed", label: label(k), leaves: leafLines(l) })),
    ],
  };
}

/** Sections with something in them, in reading order. */
export function diffSections(d: WorkflowDiffDTO["diff"]): DiffSection[] {
  const settings: DiffSection = { title: "Settings", rows: Object.keys(d.settings).length ? [{ kind: "changed", label: "Workflow settings", leaves: leafLines(d.settings) }] : [] };
  return [settings, section("States", d.states), section("Transitions", d.transitions), section("Emitters", d.emitters, emitterLabel), section("Timers", d.timers)].filter((s) => s.rows.length > 0);
}
