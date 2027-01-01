"use client";

// One "a change is in flight" lock for a settings page: `run` refuses to start while another action is pending
// (checked on a ref, so two clicks in one frame cannot both start), and the controls are disabled meanwhile.
import * as React from "react";

export type RunLocked = <T>(fn: () => Promise<T>) => Promise<T | undefined>;

export function useLock(): { busy: boolean; run: RunLocked } {
  const [busy, setBusy] = React.useState(false);
  const ref = React.useRef(false);
  const run = React.useCallback<RunLocked>(async (fn) => {
    if (ref.current) return undefined;
    ref.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      ref.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, run };
}
