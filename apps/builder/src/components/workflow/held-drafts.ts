import * as React from "react";

// Drafts that are not saved (invalid, refused or failed) are kept in a module-level map above component unmounts, so a
// card that unmounts and comes back (another selection, another tab) shows what the person typed instead of the server's
// older value. `syncHeld` is called on every render outcome: hold while unsaved, release once saved.
export function syncHeld<T>(held: Map<string, T>, key: string, unsaved: boolean, value: T): void {
  if (unsaved) held.set(key, value);
  else held.delete(key);
}

/** A draft that starts from the one held under `key` (an unmount while unsaved), else from `init()`. Pair it with `useSyncHeld`. */
export function useHeldDraft<T>(store: Map<string, T>, key: string, init: () => T): [T, React.Dispatch<React.SetStateAction<T>>] {
  return React.useState<T>(() => store.get(key) ?? init());
}

/** Holds `draft` under `key` while it is `unsaved`, releases it once saved. `store` is a module-level map, one per kind of card. */
export function useSyncHeld<T>(store: Map<string, T>, key: string, unsaved: boolean, draft: T): void {
  React.useEffect(() => {
    syncHeld(store, key, unsaved, draft);
  }, [store, key, unsaved, draft]);
}
