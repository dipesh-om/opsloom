"use client";

import * as React from "react";
import { PALETTE_STORAGE_KEY, type Palette, otherPalette, parsePalette } from "./palette-model";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function apply(p: Palette) {
  if (p === "violet") document.documentElement.dataset.palette = "violet";
  else delete document.documentElement.dataset.palette;
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    // key === null is localStorage.clear() in another tab
    if (e.key !== null && e.key !== PALETTE_STORAGE_KEY) return;
    apply(parsePalette(e.newValue));
    notify();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

const snapshot = (): Palette => parsePalette(document.documentElement.dataset.palette);
const serverSnapshot = (): Palette => "graphite";

/** The person's colour choice, kept in this browser (like dark mode); not sent to or stored on the server. */
export function usePalette() {
  const palette = React.useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const setPalette = React.useCallback((p: Palette) => {
    apply(p);
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, p);
    } catch {
      // storage blocked: the choice holds for this page only
    }
    notify();
  }, []);
  const toggle = React.useCallback(() => setPalette(otherPalette(snapshot())), [setPalette]);
  return { palette, setPalette, toggle };
}
