"use client";

// Settings drafts that are not saved (edited, invalid, refused or failed) are kept in module-level maps above the
// component's unmount, so closing a dialog with the X or Escape, or moving between pages, does not lose what was typed.
// Released when saved, or discarded with Cancel/Reset. Only non-secret form values live here: invitation links are
// results, never drafts, and are never held anywhere.
import { syncHeld } from "@/components/workflow/held-drafts";
import type { AttributeValues } from "./attribute-values";
import type { WorkspaceDraft } from "./forms";
import type { MemberDraft } from "./member-draft";

export type { MemberDraft };
/** A held draft remembers the baseline it was seeded from, so a restore can follow what was saved meanwhile. */
export type Held<T> = { base: T; draft: T };
export type RoleDraft = { key: string; name: string; description: string };
export type AttributeFormDraft = { key: string; label: string; type: string; options: { value: string; label: string }[]; source: { table: string; labelColumn: string } | null };
export type InviteDraft = { emails: string; role: "admin" | "member"; roleKeys: string[]; attributes: AttributeValues };

/** A keyed map of held drafts that asks the browser to confirm leaving the page while any is held. */
function createStore<T>() {
  const held = new Map<string, T>();
  const warn = (e: BeforeUnloadEvent) => e.preventDefault();
  let warning = false;
  const sync = () => {
    if (typeof window === "undefined") return;
    if (held.size > 0 && !warning) window.addEventListener("beforeunload", warn);
    else if (held.size === 0 && warning) window.removeEventListener("beforeunload", warn);
    warning = held.size > 0;
  };
  return {
    get: (key: string): T | undefined => held.get(key),
    /** Hold the draft while it is unsaved, release it once saved. */
    hold(key: string, unsaved: boolean, draft: T) {
      syncHeld(held, key, unsaved, draft);
      sync();
    },
    keys: (): string[] => [...held.keys()],
    drop(key: string) {
      held.delete(key);
      sync();
    },
  };
}

export const heldWorkspace = createStore<Held<WorkspaceDraft>>();
export const heldMember = createStore<Held<MemberDraft>>();
export const heldInvite = createStore<InviteDraft>();
export const heldRole = createStore<Held<RoleDraft>>();
export const heldAttribute = createStore<Held<AttributeFormDraft>>();

export const memberKey = (ws: string, userId: string) => `${ws}:${userId}`;
