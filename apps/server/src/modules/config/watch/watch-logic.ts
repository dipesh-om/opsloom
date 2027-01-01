import type { WatchRow } from '@wb/types';

/** Failure counts per object id (`workflow:<key>`, `transition:<wf>.<key>`, `operation:<connector>.<op>`, `inflow:<key>`, `report:<key>`, ...). */
export interface ObjectCount {
  objectId: string;
  count: number;
}

/** What the watch needs of the reference graph: the objects that use an object (`RefGraph.usedBy`). */
export interface UsedByGraph {
  usedBy(id: string): string[];
  /** Every object of the package (`RefGraph.nodes`): a changed connector reaches its operations through it. */
  nodes?: Iterable<string>;
}

/**
 * The smallest uuid a v7 id made at `at` or later can have: its 48-bit millisecond prefix with the lowest version, variant and random bits. A scan of a table whose
 * rows are ids made at insert time (all the failure sources) can start at `id >= uuidFloor(from)` and use the primary key instead of reading the history.
 */
export function uuidFloor(at: Date): string {
  const hex = Math.max(0, at.getTime()).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
}

const sum = (list: readonly ObjectCount[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const { objectId, count } of list) if (count > 0) m.set(objectId, (m.get(objectId) ?? 0) + count);
  return m;
};

/** The object that owns a part: a transition belongs to its workflow, an operation to its connector (a deploy records connectors, never operations). */
const parentOf = (id: string): string | null => {
  const kind = id.startsWith('transition:') ? 'transition' : id.startsWith('operation:') ? 'operation' : null;
  if (kind === null) return null;
  const dot = id.indexOf('.');
  return dot > 0 ? `${kind === 'transition' ? 'workflow' : 'connector'}:${id.slice(kind.length + 1, dot)}` : null;
};

/**
 * Task 26 (pure): compares the failure counts of the window before a deploy with the window after it and ties each failing object to what the deploy
 * changed. `changedByDeploy` is true when the object itself (or the workflow a failing transition belongs to) was changed, or when it uses an object the deploy
 * changed; then `via` names that changed object (the smallest id when several) unless the object itself was the changed one. Rows with no failure in
 * either window are not listed; the rows sort by failures after (most first), then id.
 */
export function tieWindow(input: { before: readonly ObjectCount[]; after: readonly ObjectCount[]; changed: readonly string[]; graph: UsedByGraph }): WatchRow[] {
  const before = sum(input.before);
  const after = sum(input.after);
  const changed = new Set(input.changed);
  // what to ask `usedBy` about for each changed object (`label` is what `via` names): a changed connector also stands for each of its operations
  const nodes = input.graph.nodes === undefined ? [] : [...input.graph.nodes];
  const through = [...changed].sort().flatMap((c) => [
    { label: c, ask: c },
    ...(c.startsWith('connector:') ? nodes.filter((n) => n.startsWith(`operation:${c.slice('connector:'.length)}.`)).sort().map((n) => ({ label: c, ask: n })) : []),
  ]);
  const rows: WatchRow[] = [];
  for (const objectId of new Set([...before.keys(), ...after.keys()])) {
    const owner = parentOf(objectId);
    const row: WatchRow = { objectId, before: before.get(objectId) ?? 0, after: after.get(objectId) ?? 0, changedByDeploy: false };
    if (changed.has(objectId) || (owner !== null && changed.has(owner))) {
      row.changedByDeploy = true;
    } else {
      const via = through.find((c) => {
        const users = input.graph.usedBy(c.ask);
        return users.includes(objectId) || (owner !== null && users.includes(owner));
      });
      if (via !== undefined) {
        row.changedByDeploy = true;
        row.via = via.label;
      }
    }
    rows.push(row);
  }
  return rows.sort((a, b) => b.after - a.after || a.objectId.localeCompare(b.objectId));
}
