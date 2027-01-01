// The height the count-pills strip had the last time it wrapped, kept in the person's browser per table and column (OPS-PILLS-REMEMBER-WRAPPED-HEIGHT),
// so the loading placeholder of the next visit reserves it and the list does not drop when the pills arrive. Plain whole numbers only; every failure
// (no storage, blocked storage, a corrupt or foreign value) behaves as "nothing remembered": the placeholder keeps its one-line height.
export type Store = Pick<Storage, "getItem" | "setItem">;

/** The height of a strip of one line with a mouse (32 px pill + 16 padding + 1 border): the placeholder has it already, so nothing at or under it is kept. */
export const ONE_LINE = 49;
/** The most that is reserved: a strip taller than this (a doctored value, or a column with a hundred statuses) shifts once. */
export const MAX_HEIGHT = 400;

const keyOf = (tableId: string, columnId: string) => `wb-pills-height:${tableId}/${columnId}`;

/** `null` unless `raw` is a whole number of px taller than one line; past the maximum it is clamped. */
export function parseHeight(raw: string | null | undefined): number | null {
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n > ONE_LINE ? Math.min(n, MAX_HEIGHT) : null;
}

export function readHeight(store: Store | null, tableId: string, columnId: string): number | null {
  if (!store) return null;
  try {
    return parseHeight(store.getItem(keyOf(tableId, columnId)));
  } catch {
    return null;
  }
}

/** Remembers the strip's border-box height (a one-line strip clears the memory, so a table that stopped wrapping stops reserving). True when stored. */
export function writeHeight(store: Store | null, tableId: string, columnId: string, height: number): boolean {
  if (!store || !Number.isFinite(height)) return false;
  try {
    store.setItem(keyOf(tableId, columnId), String(Math.min(Math.max(Math.round(height), 0), MAX_HEIGHT)));
    return true;
  } catch {
    return false;
  }
}
