// A person's own width for the Action column, per table, kept in their browser (like the record page's open cards). It is deliberately
// not part of UserTableState or a view: the column is not in the schema, so a saved layout, a shared view, the Columns chooser and an
// export never see it. Every failure (no storage, blocked, junk) behaves as "nothing kept": the default width stands.
import { clampActionWidth } from "./action-column.ts";

export type Store = Pick<Storage, "getItem" | "setItem">;

export const actionWidthKey = (tableId: string) => `wb-action-width:${tableId}`;

/** The kept width (clamped), or undefined when nothing usable is kept. */
export function readActionWidth(store: Store | null, tableId: string): number | undefined {
  if (!store) return undefined;
  try {
    const raw = store.getItem(actionWidthKey(tableId));
    if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return undefined;
    return clampActionWidth(Number(raw));
  } catch {
    return undefined;
  }
}

/** True when the width was kept. */
export function writeActionWidth(store: Store | null, tableId: string, width: number): boolean {
  if (!store) return false;
  try {
    store.setItem(actionWidthKey(tableId), String(clampActionWidth(width)));
    return true;
  } catch {
    return false;
  }
}

/** `localStorage`, or null where reaching it throws. */
export function browserStore(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
