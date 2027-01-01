const STEP = 240;

/** Where a state added without a drop point goes: 240px to the right of the right-most placed state, on that state's row; the origin when none is placed. */
export function nextFreePosition(states: readonly { position: { x: number; y: number } | null }[]): { x: number; y: number } {
  let rightMost: { x: number; y: number } | null = null;
  for (const s of states) if (s.position && (rightMost === null || s.position.x > rightMost.x)) rightMost = s.position;
  return rightMost ? { x: rightMost.x + STEP, y: rightMost.y } : { x: 0, y: 0 };
}
