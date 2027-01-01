import * as React from "react";

/**
 * Below the `lg` breakpoint (1024px, the same one the `lg:` classes switch on; keep the two together). Only for the few
 * things CSS cannot do without duplicating a control in the page (assignees, the header's actions). The panes themselves
 * switch with CSS, so crossing the breakpoint never remounts them. False on the server and until mounted.
 */
const QUERY = "(max-width: 1023.98px)";
const subscribe = (cb: () => void) => {
  const mql = window.matchMedia(QUERY);
  mql.addEventListener("change", cb);
  return () => mql.removeEventListener("change", cb);
};
export function useIsNarrow(): boolean {
  return React.useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => false);
}
