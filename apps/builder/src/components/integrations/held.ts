"use client";

// Operation and connector drafts that are not saved (edited, invalid or refused) are kept in a module-level map above
// the editors' unmount, so switching operations or tabs does not lose what was typed. Released on save, Discard or
// delete. The connector secret is never part of a draft: it is component state of the write-only secret box.
import { syncHeld } from "@/components/workflow/held-drafts";
import { dropInvalidTexts } from "./invalid-text";

const held = new Map<string, unknown>();
// Leaving the page while any draft is held asks for confirmation; the listener lives as long as a draft is held.
const warn = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = "";
};
let warning = false;
const sync = () => {
  if (typeof window === "undefined") return;
  if (held.size > 0 && !warning) window.addEventListener("beforeunload", warn);
  else if (held.size === 0 && warning) window.removeEventListener("beforeunload", warn);
  warning = held.size > 0;
};

export const opKey = (operationId: string) => `op:${operationId}`;
export const connectorKey = (connectorId: string) => `connector:${connectorId}`;

export const getHeld = <T,>(key: string): T | undefined => held.get(key) as T | undefined;

/** Hold the draft while it is unsaved, release it once saved. */
export function holdDraft<T>(key: string, unsaved: boolean, draft: T): void {
  syncHeld(held, key, unsaved, draft);
  sync();
}

export function dropHeld(key: string): void {
  held.delete(key);
  dropInvalidTexts(key);
  sync();
}
