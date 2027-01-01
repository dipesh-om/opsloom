type Pos = { x: number; y: number };

const STEP_X = 260;
const STEP_Y = 140;

/** Where each state is drawn. A state with no stored position (created without one: API, import, config apply) used to be drawn at 0,0, so several piled up there. They go in a row below the placed ones instead. */
export function placeUnplaced(states: readonly { position: Pos | null }[]): Pos[] {
  const placed = states.flatMap((s) => (s.position ? [s.position] : []));
  const x0 = placed.length ? Math.min(...placed.map((p) => p.x)) : 0;
  const y0 = placed.length ? Math.max(...placed.map((p) => p.y)) + STEP_Y : 0;
  let n = 0;
  return states.map((s) => s.position ?? { x: x0 + STEP_X * n++, y: y0 });
}
