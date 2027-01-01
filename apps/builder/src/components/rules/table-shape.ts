// Shape check for a decision-table body (pure: imported by the editor and `node --test`).
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);

/** True when the body has the structure the grid edits: named input and output columns and rows with test and output arrays. */
export function isTableShape(body: unknown): boolean {
  if (!isObj(body)) return false;
  const { inputs, outputs, rows, default: d } = body;
  if (!Array.isArray(inputs) || !Array.isArray(outputs) || !Array.isArray(rows)) return false;
  if (!inputs.every((c) => isObj(c) && typeof c.name === "string")) return false;
  if (!outputs.every((c) => isObj(c) && typeof c.name === "string")) return false;
  if (!rows.every((r) => isObj(r) && Array.isArray(r.tests) && Array.isArray(r.outputs) && r.tests.every((c) => c === null || isObj(c)))) return false;
  return d === undefined || d === null || Array.isArray(d);
}

/** A copy of `list` padded with `fill` to `length` (never shorter than it was). */
export function padTo<T>(list: readonly T[], length: number, fill: T): T[] {
  const out = [...list];
  while (out.length < length) out.push(fill);
  return out;
}
