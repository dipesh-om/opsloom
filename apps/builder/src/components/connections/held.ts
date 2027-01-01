"use client";

// Connection drafts that are not saved (edited, invalid, refused or failed) are kept in a module-level map above the
// dialog's unmount, so closing it with the X, Escape or a click outside does not lose what was typed. Released when the
// draft is saved, or discarded with Cancel. Only the non-secret name and config live here: the secret input is component
// state and never survives the dialog.
import { syncHeld } from "@/components/workflow/held-drafts";
import type { ConnectionDraft } from "./config-form";

const held = new Map<string, ConnectionDraft>();
// Leaving the page while any draft is held asks for confirmation; the listener lives as long as a draft is held.
const warn = (e: BeforeUnloadEvent) => e.preventDefault();
let warning = false;
const sync = () => {
  if (typeof window === "undefined") return;
  if (held.size > 0 && !warning) window.addEventListener("beforeunload", warn);
  else if (held.size === 0 && warning) window.removeEventListener("beforeunload", warn);
  warning = held.size > 0;
};

export const heldKey = (ws: string, connectionId: string | null): string => `${ws}:${connectionId ?? "new"}`;
export const getHeld = (key: string): ConnectionDraft | undefined => held.get(key);

/** Hold the draft while it is unsaved, release it once saved. */
export function holdDraft(key: string, unsaved: boolean, draft: ConnectionDraft): void {
  syncHeld(held, key, unsaved, draft);
  sync();
}

export function dropHeld(key: string): void {
  held.delete(key);
  sync();
}

/** Connection ids of this workspace that have a held draft (the new-connection draft is not among them). */
export function heldIds(ws: string): string[] {
  const prefix = `${ws}:`;
  return [...held.keys()].filter((k) => k.startsWith(prefix) && k !== `${prefix}new`).map((k) => k.slice(prefix.length));
}
