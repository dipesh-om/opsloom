import * as React from "react";

// Which modules the sidebar shows collapsed, per workspace, in localStorage `wb.ops.nav.<workspaceId>` as
// `{ [moduleId]: false }` for a collapsed module (absent = expanded). Storage can be unavailable or hold junk: every
// access is guarded and the sidebar then shows everything expanded.

const navStorageKey = (workspaceId: string) => `wb.ops.nav.${workspaceId}`;
const CHANGED = "wb-ops-nav-changed";

function readRaw(workspaceId: string): string {
  try {
    return window.localStorage.getItem(navStorageKey(workspaceId)) ?? "";
  } catch {
    return "";
  }
}

function parseNavState(raw: string): Record<string, boolean> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "boolean"));
  } catch {
    return {};
  }
}

/** The stored open/closed flags (empty on the server and before hydration, so the first paint is fully expanded) and a setter. */
export function useNavState(workspaceId: string): [Record<string, boolean>, (moduleId: string, open: boolean) => void] {
  const subscribe = React.useCallback((onChange: () => void) => {
    window.addEventListener("storage", onChange);
    window.addEventListener(CHANGED, onChange);
    return () => {
      window.removeEventListener("storage", onChange);
      window.removeEventListener(CHANGED, onChange);
    };
  }, []);
  const raw = React.useSyncExternalStore(
    subscribe,
    () => readRaw(workspaceId),
    () => "",
  );
  const state = React.useMemo(() => parseNavState(raw), [raw]);
  const setOpen = React.useCallback(
    (moduleId: string, open: boolean) => {
      try {
        window.localStorage.setItem(navStorageKey(workspaceId), JSON.stringify({ ...parseNavState(readRaw(workspaceId)), [moduleId]: open }));
      } catch {
        // private window / blocked storage: the change just does not persist
      }
      window.dispatchEvent(new Event(CHANGED));
    },
    [workspaceId],
  );
  return [state, setOpen];
}
