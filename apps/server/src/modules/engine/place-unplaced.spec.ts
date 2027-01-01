import { placeUnplaced } from './place-unplaced';
import { toStateDTOs } from './graph.repo';

type P = { x: number; y: number };
const s = (position: P | null) => ({ position });

describe('[workflows] placeUnplaced: states stored without a position', () => {
  it('keeps every stored position as it is', () => {
    expect(placeUnplaced([s({ x: 10, y: 20 }), s({ x: 300, y: 20 })])).toEqual([{ x: 10, y: 20 }, { x: 300, y: 20 }]);
  });

  it('puts states with no position in a row below the placed ones, not all at 0,0', () => {
    const out = placeUnplaced([s({ x: 40, y: 100 }), s({ x: 300, y: 100 }), s(null), s(null), s(null)]);
    expect(out.slice(0, 2)).toEqual([{ x: 40, y: 100 }, { x: 300, y: 100 }]);
    expect(out[2]).toEqual({ x: 40, y: 240 });
    expect(out[3]).toEqual({ x: 300, y: 240 });
    expect(out[4]).toEqual({ x: 560, y: 240 });
  });

  it('lays out a workflow where no state has a position (an imported one) in one row from the origin', () => {
    expect(placeUnplaced([s(null), s(null), s(null)])).toEqual([{ x: 0, y: 0 }, { x: 260, y: 0 }, { x: 520, y: 0 }]);
  });

  it('gives every state its own place', () => {
    const out = placeUnplaced(Array.from({ length: 12 }, () => s(null)));
    expect(new Set(out.map((p) => `${p.x},${p.y}`)).size).toBe(12);
  });
});

describe('[workflows] toStateDTOs: the DTOs the designer receives', () => {
  const row = (id: string, position: P | null) => ({ id, version_id: 'v', key: id, name: id, kind: 'normal', position, waits_for_signal: false, color: null, assignee_rule: null }) as never;
  it('three states stored without a position do not share a position', () => {
    const out = toStateDTOs([row('a', null), row('b', null), row('c', null)]);
    expect(new Set(out.map((d) => `${d.position.x},${d.position.y}`)).size).toBe(3);
  });
});
