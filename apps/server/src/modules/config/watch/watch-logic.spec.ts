import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { buildRefGraph, parsePackage } from '@wb/config-format';
import type { WatchRow } from '@wb/types';
import { tieWindow, uuidFloor } from './watch-logic';

const counts = (o: Record<string, number>): { objectId: string; count: number }[] => Object.entries(o).map(([objectId, count]) => ({ objectId, count }));
/** `usedBy` of a tiny graph: `users[id]` are the objects that use `id`. */
const graph = (users: Record<string, string[]>) => ({ usedBy: (id: string): string[] => users[id] ?? [] });

describe('[platform] config watch: failures tied to changed objects (Task 26, pure part)', () => {
  it('9 failures of hand_over after the deploy are tied to function:odo_check, which the deploy changed and hand_over calls', () => {
    const rows = tieWindow({ before: counts({ 'workflow:hand_over': 1 }), after: counts({ 'workflow:hand_over': 9 }), changed: ['function:odo_check'], graph: graph({ 'function:odo_check': ['workflow:hand_over'] }) });
    expect(rows).toEqual<WatchRow[]>([{ objectId: 'workflow:hand_over', before: 1, after: 9, changedByDeploy: true, via: 'function:odo_check' }]);
  });

  it('an object the deploy changed itself is tied to itself (no via)', () => {
    const rows = tieWindow({ before: [], after: counts({ 'report:fleet': 2 }), changed: ['report:fleet'], graph: graph({}) });
    expect(rows).toEqual<WatchRow[]>([{ objectId: 'report:fleet', before: 0, after: 2, changedByDeploy: true }]);
  });

  it('failures with no link to a changed object are listed with changedByDeploy false and no via', () => {
    const rows = tieWindow({ before: counts({ 'inflow:crm': 3 }), after: counts({ 'inflow:crm': 4 }), changed: ['function:odo_check'], graph: graph({ 'function:odo_check': ['workflow:hand_over'] }) });
    expect(rows).toEqual<WatchRow[]>([{ objectId: 'inflow:crm', before: 3, after: 4, changedByDeploy: false }]);
  });

  it('a transition failure is tied through the workflow it belongs to', () => {
    const rows = tieWindow({ before: [], after: counts({ 'transition:hand_over.finish': 4 }), changed: ['function:odo_check'], graph: graph({ 'function:odo_check': ['workflow:hand_over'] }) });
    expect(rows).toEqual<WatchRow[]>([{ objectId: 'transition:hand_over.finish', before: 0, after: 4, changedByDeploy: true, via: 'function:odo_check' }]);
  });

  it('an object seen only before the deploy is listed with after 0; nothing failing in either window gives no row', () => {
    expect(tieWindow({ before: counts({ 'report:old': 5 }), after: [], changed: [], graph: graph({}) })).toEqual<WatchRow[]>([{ objectId: 'report:old', before: 5, after: 0, changedByDeploy: false }]);
    expect(tieWindow({ before: [], after: [], changed: ['function:odo_check'], graph: graph({}) })).toEqual([]);
  });

  it('counts of one object from several sources add up; rows sort by after (most first) then id; the choice of via is the smallest id', () => {
    const rows = tieWindow({
      before: [],
      after: [...counts({ 'workflow:a': 2 }), ...counts({ 'workflow:a': 3, 'workflow:b': 5 })],
      changed: ['function:z', 'function:f'],
      graph: graph({ 'function:z': ['workflow:a'], 'function:f': ['workflow:a'] }),
    });
    expect(rows.map((r) => [r.objectId, r.after, r.via])).toEqual([['workflow:a', 5, 'function:f'], ['workflow:b', 5, undefined]]);
  });

  it('a count of zero or less is ignored, and a workflow is not tied through itself when only it changed', () => {
    const rows = tieWindow({ before: [], after: counts({ 'workflow:a': 0, 'workflow:b': 1 }), changed: ['workflow:b'], graph: graph({}) });
    expect(rows).toEqual<WatchRow[]>([{ objectId: 'workflow:b', before: 0, after: 1, changedByDeploy: true }]);
  });
});

const FIXTURE = join(__dirname, '..', '..', '..', '..', '..', '..', 'packages', 'config-format', 'src', '__fixtures__', 'pkg');
function realGraph(): ReturnType<typeof buildRefGraph> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else files.set(relative(FIXTURE, join(dir, e.name)).split(sep).join('/'), readFileSync(join(dir, e.name), 'utf8'));
    }
  };
  walk(FIXTURE);
  return buildRefGraph(parsePackage(files).model);
}

describe('[platform] config watch: ties through the real reference graph (review 408)', () => {
  it('a changed function ties the workflows that call it, through usedBy of the real graph', () => {
    const g = realGraph();
    const user = g.usedBy('function:odo_check').find((u) => u.startsWith('workflow:'));
    expect(user).toBeDefined();
    const rows = tieWindow({ before: [], after: counts({ [user!]: 4 }), changed: ['function:odo_check'], graph: g });
    expect(rows).toEqual<WatchRow[]>([{ objectId: user!, before: 0, after: 4, changedByDeploy: true, via: 'function:odo_check' }]);
  });

  it('a changed connector ties its own operations, and the workflows that call them, via the connector', () => {
    const g = realGraph();
    expect(g.nodes.has('operation:crm.search_lead')).toBe(true);
    const caller = g.usedBy('operation:crm.search_lead').find((u) => u.startsWith('workflow:'));
    expect(caller).toBeDefined();
    const rows = tieWindow({ before: [], after: counts({ 'operation:crm.search_lead': 3, [caller!]: 2, 'operation:other.op': 1 }), changed: ['connector:crm'], graph: g });
    expect(rows).toEqual<WatchRow[]>([
      { objectId: 'operation:crm.search_lead', before: 0, after: 3, changedByDeploy: true },
      { objectId: caller!, before: 0, after: 2, changedByDeploy: true, via: 'connector:crm' },
      { objectId: 'operation:other.op', before: 0, after: 1, changedByDeploy: false },
    ]);
  });

  it('a changed operation ties its failures too, and a connector that did not change ties nothing', () => {
    const g = realGraph();
    expect(tieWindow({ before: [], after: counts({ 'operation:crm.search_lead': 1 }), changed: ['operation:crm.search_lead'], graph: g })[0]!.changedByDeploy).toBe(true);
    expect(tieWindow({ before: [], after: counts({ 'operation:crm.search_lead': 1 }), changed: ['function:odo_check'], graph: g })[0]!.changedByDeploy).toBe(false);
  });
});

describe('[platform] config watch: id floor for bounded scans (review 408)', () => {
  it('uuidFloor(t) is a uuid v7 that sorts at or below every id made at or after t', () => {
    const t = Date.UTC(2026, 9, 20, 12, 0, 0);
    const floor = uuidFloor(new Date(t));
    expect(floor).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-8000-000000000000$/);
    const hex = (ms: number): string => ms.toString(16).padStart(12, '0');
    const made = (ms: number): string => `${hex(ms).slice(0, 8)}-${hex(ms).slice(8, 12)}-7fff-bfff-ffffffffffff`;
    expect(made(t) >= floor).toBe(true);
    expect(made(t + 1000) >= floor).toBe(true);
    expect(made(t - 1) >= floor).toBe(false);
  });
});
