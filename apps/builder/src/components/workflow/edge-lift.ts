/** Nodes sit 260 apart in a row; a transition longer than this passes over at least one state between its ends. */
const SKIPS_A_STATE = 330;
/** Half a node (32) plus half a label (~20), with room: the label rides this far above the row. */
const LIFT = -64;

/** How far (in flow px, negative = up) to lift a transition's label so it is not drawn on a state it runs behind. */
export function edgeLabelLift(p: { sourceX: number; sourceY: number; targetX: number; targetY: number }): number {
  return Math.abs(p.targetX - p.sourceX) > SKIPS_A_STATE && Math.abs(p.targetY - p.sourceY) < 60 ? LIFT : 0;
}

export type Rect = { x: number; y: number; w: number; h: number };
export type LabelBox = { id: string; x: number; y: number; w: number; h: number };

const CLEAR = 6;
const LABEL_GAP = 4;
/** A label never moves further than this from its place on the edge: past it, it reads as another edge's. */
const MAX_NUDGE = 180;

const cut = (a: Rect, b: Rect, gap: number) => a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

/**
 * Where each transition label sits, as how far (flow px, up negative) it moves from the place on its edge, so that no label is drawn over a state or over another label.
 * Labels are placed in order; each takes the nearest place (straight up or down, never sideways, so it stays on its own edge) that is clear of the states and of the labels
 * placed before it. A label with no clear place within MAX_NUDGE stays where it is. `labels` are centred on x, y.
 */
export function placeLabels(labels: LabelBox[], nodes: Rect[]): Map<string, number> {
  const out = new Map<string, number>();
  const placed: Rect[] = [];
  for (const l of labels) {
    const at = (dy: number): Rect => ({ x: l.x - l.w / 2, y: l.y + dy - l.h / 2, w: l.w, h: l.h });
    const free = (dy: number) => {
      const r = at(dy);
      return !nodes.some((n) => cut(r, n, CLEAR)) && !placed.some((q) => cut(r, q, LABEL_GAP));
    };
    // the natural place, steps of a label's height, and just above and below each state it could be moved past
    const steps = [0, ...[1, 2, 3, 4, 5, 6, 7].flatMap((k) => [k * (l.h + LABEL_GAP), -k * (l.h + LABEL_GAP)])];
    const past = nodes.flatMap((n) => [n.y - CLEAR - l.h / 2 - l.y, n.y + n.h + CLEAR + l.h / 2 - l.y]);
    const dy = [...steps, ...past].filter((d) => Math.abs(d) <= MAX_NUDGE).sort((a, b) => Math.abs(a) - Math.abs(b)).find(free) ?? 0;
    out.set(l.id, dy);
    placed.push(at(dy));
  }
  return out;
}

/** Where a label sits: moved (flow px) from its place on its edge. A label that is not on its edge any more gets a leader line back to it. */
export type LabelPlace = { dx: number; dy: number; leader: boolean };
/** A label further than this from its edge point is tied back to the edge by a leader line. */
const LEADER_FROM = 48;
/** How far a label may be moved sideways or up and down when no place on its own edge is free: past this it is another edge's neighbourhood, not its own. */
const MAX_FREE = 420;

/**
 * placeLabels, then for a label that has no clear place straight up or down (a dense graph: many transitions over a few states) the nearest clear place in any direction.
 * A label that moved far, or sideways, keeps its edge by a leader line the edge draws from its own point on the edge to the label. Labels still never sit on a state or on another label;
 * only a label with no clear place at all stays where it is.
 */
export function placeLabelsWithLeaders(labels: LabelBox[], nodes: Rect[]): Map<string, LabelPlace> {
  const out = new Map<string, LabelPlace>();
  const placed: Rect[] = [];
  const vertical = placeLabels(labels, nodes);
  for (const l of labels) {
    const at = (dx: number, dy: number): Rect => ({ x: l.x + dx - l.w / 2, y: l.y + dy - l.h / 2, w: l.w, h: l.h });
    const free = (dx: number, dy: number) => {
      const r = at(dx, dy);
      return !nodes.some((n) => cut(r, n, CLEAR)) && !placed.some((q) => cut(r, q, LABEL_GAP));
    };
    const dy0 = vertical.get(l.id) ?? 0;
    let best: LabelPlace = { dx: 0, dy: dy0, leader: Math.abs(dy0) > LEADER_FROM };
    if (!free(0, dy0)) {
      // nothing clear on its own edge: the nearest clear place around it, on a grid of a label's size
      const sx = l.w / 2 + LABEL_GAP;
      const sy = l.h + LABEL_GAP;
      let found: { dx: number; dy: number } | null = null;
      let dist = Infinity;
      for (let i = -Math.ceil(MAX_FREE / sx); i <= Math.ceil(MAX_FREE / sx); i++) {
        for (let j = -Math.ceil(MAX_FREE / sy); j <= Math.ceil(MAX_FREE / sy); j++) {
          const dx = i * sx;
          const dy = j * sy;
          const d = Math.hypot(dx, dy);
          if (d <= MAX_FREE && d < dist && free(dx, dy)) {
            found = { dx, dy };
            dist = d;
          }
        }
      }
      best = found ? { ...found, leader: true } : { dx: 0, dy: 0, leader: false };
    }
    out.set(l.id, best);
    placed.push(at(best.dx, best.dy));
  }
  return out;
}
