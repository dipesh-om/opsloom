/** A random UUID (the linked row's id, shown in a link cell whose title is hidden from the reader). */
export const UUID_CELL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LeakCheck {
  /** Columns whose cell must match its pattern in full and is NOT substring-scanned: random ids, which contain digit runs like `600` by chance. A value that does not match fails, so a secret cannot hide there. */
  generated?: Record<string, RegExp>;
  /** Columns whose cell must match its pattern AND is still substring-scanned (a sequential row code holds no secret digits). */
  pinned?: Record<string, RegExp>;
}

/**
 * Leak check for a parsed CSV export. Every row must be as wide as the header (a shifted column cannot hide a leak). Then no
 * secret may appear, as a substring, in ANY cell (the header row included) except the `generated` columns, and a `generated`
 * or `pinned` cell must match its pattern. A random UUID in a link column used to fail a whole-text `not.toContain('600')`
 * by chance. Pure: no DB, no app. Returns the problems found (empty when clean).
 */
export function cellsLeaking(rows: string[][], secrets: string[], { generated = {}, pinned = {} }: LeakCheck = {}): string[] {
  const [head, ...body] = rows;
  if (!head) throw new Error('cellsLeaking: the CSV has no header row');
  const patterns = { ...pinned, ...generated };
  for (const c of Object.keys(patterns)) if (!head.includes(c)) throw new Error(`cellsLeaking: the column ${c} is not in the header ${JSON.stringify(head)}`);
  const found: string[] = [];
  [head, ...body].forEach((row, r) => {
    if (row.length !== head.length) found.push(`row ${r} has ${row.length} cells, the header has ${head.length}`);
    row.forEach((cell, c) => {
      const name = head[c] ?? String(c);
      if (r > 0 && patterns[name] && !patterns[name].test(cell)) found.push(`row ${r}, column ${name}: ${JSON.stringify(cell)} does not match ${patterns[name]}`);
      if (name in generated) return;
      for (const s of secrets) if (cell.includes(s)) found.push(`row ${r}, column ${name}: ${JSON.stringify(cell)} contains ${JSON.stringify(s)}`);
    });
  });
  return found;
}

/** Throws (naming every problem cell) when a row is ragged, an id cell is off-pattern, or a secret is in any scanned cell. */
export function expectNoSecretInCells(rows: string[][], secrets: string[], check: LeakCheck = {}): void {
  const found = cellsLeaking(rows, secrets, check);
  if (found.length > 0) throw new Error(`a secret value leaked into the export, or its shape is wrong:\n${found.join('\n')}`);
}
