"use client";

import * as React from "react";

/**
 * A card that asks for a decision (not a modal: nothing traps focus). Focus moves into it when it opens and returns to
 * the previously focused element when it closes; Escape pressed inside the card triggers `onEscape`, Escape anywhere
 * else is left alone.
 */
export function useDialogFocus<T extends HTMLElement>(open: boolean, onEscape: () => void) {
  const ref = React.useRef<T>(null);
  const escape = React.useRef(onEscape);
  escape.current = onEscape;
  React.useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && e.target instanceof Node && ref.current?.contains(e.target)) escape.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (previous?.isConnected && (!document.activeElement || document.activeElement === document.body || ref.current?.contains(document.activeElement))) previous.focus();
    };
  }, [open]);
  return ref;
}
