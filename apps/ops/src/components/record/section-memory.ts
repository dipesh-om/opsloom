// A person's open/closed choice for the record page's cards, kept in their browser (OPS-C2). Every failure (no storage,
// blocked storage, a corrupt or foreign value) behaves as "nothing remembered", so the page falls back to the layout's own
// starting state.
export type Store = Pick<Storage, "getItem" | "setItem">;

const keyOf = (tableId: string) => `wb-record-sections:${tableId}`;

function readAll(store: Store | null, tableId: string): Record<string, unknown> {
  if (!store) return {};
  try {
    const raw = store.getItem(keyOf(tableId));
    if (!raw) return {};
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The remembered state of one card: `true` open, `false` closed, `undefined` when nothing usable is remembered. */
export function readOpen(store: Store | null, tableId: string, sectionId: string): boolean | undefined {
  const v = readAll(store, tableId)[sectionId];
  return typeof v === "boolean" ? v : undefined;
}

/** True when the choice was stored. */
export function writeOpen(store: Store | null, tableId: string, sectionId: string, open: boolean): boolean {
  if (!store) return false;
  try {
    const all = readAll(store, tableId);
    // keep only booleans so a corrupt entry is repaired by the next write
    const clean: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(all)) if (typeof v === "boolean") clean[k] = v;
    clean[sectionId] = open;
    store.setItem(keyOf(tableId), JSON.stringify(clean));
    return true;
  } catch {
    return false; // storage full or blocked: the choice is simply not kept
  }
}

/** `localStorage`, or null where reaching it throws (blocked cookies, some private modes). */
export function browserStore(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
/** For `useSyncExternalStore`: re-read after this tab's own writes (`writeOpen` through `rememberOpen`) or another tab's. */
export function subscribeOpen(cb: () => void): () => void {
  listeners.add(cb);
  window.addEventListener("storage", cb);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}
/** Write through the browser's storage and tell this page's readers. */
export function rememberOpen(tableId: string, sectionId: string, open: boolean): boolean {
  const ok = writeOpen(browserStore(), tableId, sectionId, open);
  for (const cb of listeners) cb();
  return ok;
}
