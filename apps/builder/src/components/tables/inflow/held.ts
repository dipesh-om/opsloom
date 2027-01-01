"use client";

// Sync drafts that are not saved (edited, invalid, refused or failed) are kept in a module-level map above component
// unmounts, so closing the editor, switching tabs or selecting another sync does not lose what was typed. Released when
// the draft is saved, reset or discarded. Inferred record schemas (session only: the server does not store them) are
// kept the same way, keyed by editor.
import * as React from "react";
import type { InflowSyncInput, TypeSchema } from "@wb/types";
import type { SyncDraft } from "@/components/inflow/sync-form";
import { syncHeld } from "@/components/workflow/held-drafts";

export type Inferred = { key: string; schema: TypeSchema; confirmed: boolean };

/** A held draft and the server version it started from (what a PATCH is diffed against; null for a new sync). */
type Held = { draft: SyncDraft; base: InflowSyncInput | null };
const held = new Map<string, Held>();
const inferred = new Map<string, Inferred>();
const listeners = new Set<() => void>();
let version = 0;
// Leaving the page while any draft is held asks for confirmation; the listener lives as long as a draft is held, whatever
// is mounted.
const warn = (e: BeforeUnloadEvent) => e.preventDefault();
let warning = false;
const notify = () => {
  version++;
  if (typeof window !== "undefined") {
    if (held.size > 0 && !warning) window.addEventListener("beforeunload", warn);
    else if (held.size === 0 && warning) window.removeEventListener("beforeunload", warn);
    warning = held.size > 0;
  }
  for (const l of listeners) l();
};

export const heldKey = (tableId: string, syncId: string | null): string => `${tableId}:${syncId ?? "new"}`;
export const getHeld = (key: string): Held | undefined => held.get(key);

/** Hold the draft while it is unsaved, release it once saved. */
export function holdDraft(key: string, unsaved: boolean, draft: SyncDraft, base: InflowSyncInput | null): void {
  const had = held.has(key);
  syncHeld(held, key, unsaved, { draft, base });
  if (had !== held.has(key)) notify();
}

export function dropHeld(key: string): void {
  if (held.delete(key)) notify();
  inferred.delete(key);
}

/** The held drafts of one table: `[key, draft]`, the new-sync draft first. */
export function heldOf(tableId: string): { key: string; syncId: string | null; draft: SyncDraft }[] {
  const prefix = `${tableId}:`;
  return [...held.entries()]
    .filter(([k]) => k.startsWith(prefix))
    .map(([key, v]) => ({ key, syncId: key.slice(prefix.length) === "new" ? null : key.slice(prefix.length), draft: v.draft }))
    .sort((a, b) => Number(b.syncId === null) - Number(a.syncId === null));
}

export const getInferred = (key: string): Inferred | undefined => inferred.get(key);
export function setInferred(key: string, value: Inferred | null): void {
  if (value) inferred.set(key, value);
  else inferred.delete(key);
}

/** Re-renders when a draft is held or released. */
export function useHeldVersion(): number {
  return React.useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => version,
    () => version,
  );
}
