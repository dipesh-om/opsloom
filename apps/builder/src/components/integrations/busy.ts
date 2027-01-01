"use client";

// One "something is being saved or tested" flag for the connector page. `run` refuses to start while another operation
// is pending (checked on a ref, so two clicks in one frame cannot both start), and the editors are locked meanwhile.
import * as React from "react";

export type BusyKind = "save" | "test" | "secret" | "delete";
export type RunBusy = <T>(kind: BusyKind, fn: () => Promise<T>) => Promise<T | undefined>;

export function useBusy(): { busy: BusyKind | null; run: RunBusy } {
  const [busy, setBusy] = React.useState<BusyKind | null>(null);
  const ref = React.useRef<BusyKind | null>(null);
  const run = React.useCallback<RunBusy>(async (kind, fn) => {
    if (ref.current) return undefined;
    ref.current = kind;
    setBusy(kind);
    try {
      return await fn();
    } finally {
      ref.current = null;
      setBusy(null);
    }
  }, []);
  return { busy, run };
}
