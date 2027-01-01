"use client";

import * as React from "react";
import { createChannelRegistry, createSaveChannel, type SaveChannel, type SaveSnapshot } from "../save-queue";

// One channel per field group and transition, for the whole page: closing the inspector (or switching tabs or
// transitions) and coming back reuses the same queue, so saves stay serialised and the remount starts from the
// value last pushed, not from a graph that has not refetched yet.
const registry = createChannelRegistry();

/**
 * Debounced, serialised saving of one inspector field group (last edit wins, see `createSaveChannel`). `key` is
 * `<group>:<transitionId>`. `save` and `onError` are the latest render's closures. A value still waiting when the
 * inspector unmounts is started at once. `snapshot` follows the newest edit only.
 */
export function useSaveChannel<T>(key: string, h: { save: (value: T) => Promise<void>; onError: (e: unknown) => void; delayMs?: number }): { channel: SaveChannel<T>; snapshot: SaveSnapshot } {
  const channel = registry.get<T>(key, () => createSaveChannel<T>(h.save, { delayMs: h.delayMs ?? 400 }));
  React.useEffect(() => {
    channel.setHandlers({ save: h.save, onError: h.onError });
  });
  React.useEffect(() => () => channel.flush(), [channel]);
  const snapshot = React.useSyncExternalStore(channel.subscribe, channel.snapshot, channel.snapshot);
  return { channel, snapshot };
}

/** The channel of a field group if its tab has made one (a tab makes its channel when it first renders). */
export function peekChannel<T>(key: string): SaveChannel<T> | undefined {
  return registry.peek<T>(key);
}

/** Re-renders when any channel changes status or an unsaved flag changes. */
export function useChannelsVersion(): number {
  return React.useSyncExternalStore(registry.subscribe, registry.version, registry.version);
}

const unsaved = new Set<string>();

/** Marks the field group `key` (`<group>:<transitionId>`) as holding an edit held back by errors, for as long as `on`. */
export function useUnsavedFlag(key: string, on: boolean): void {
  React.useEffect(() => {
    if (!on) return;
    unsaved.add(key);
    registry.bump();
    return () => {
      unsaved.delete(key);
      registry.bump();
    };
  }, [key, on]);
}

export const hasUnsavedDraft = (key: string): boolean => unsaved.has(key);

/**
 * A re-render trigger for optimistic values read from a channel (`pendingValue()`): a second `push` while a save runs
 * leaves the channel's status unchanged, so nothing else would re-render and the newer value would not show.
 */
export function useRerender(): () => void {
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  return bump;
}
