// What the input does with one device copy it reads back on restore (see pending-store.ts). Kept apart from the component
// so it runs under the plain unit-test runner.
import type { PhotoChecklistValue, PhotoRef } from "@wb/types";
import type { PendingEntry } from "./pending-store.ts";

/** skip = leave the entry alone (this input holds or removed it); drop = delete the device copy; add = put the uploaded photo back in the value; queue = upload it again. */
export type RestoreAction = { do: "skip" } | { do: "drop" } | { do: "add"; ref: PhotoRef } | { do: "queue" };

export type RestoreContext = {
  /** Device copies this input already has or removed: picked or restored here, removed by the user. */
  known: ReadonlySet<string>;
  /** Photo paths saved on the row. */
  saved: ReadonlySet<string>;
  /** Shot id -> its photo cap, for every shot of the checklist. */
  max: ReadonlyMap<string, number>;
  value: PhotoChecklistValue | null;
  /** Photos of a shot still queued or uploading. */
  queued: (shot: string) => number;
};

export function restoreAction(e: PendingEntry, ctx: RestoreContext): RestoreAction {
  if (ctx.known.has(e.uid)) return { do: "skip" };
  if (e.ref && ctx.saved.has(e.ref.path)) return { do: "drop" }; // its checklist was saved: nothing left to keep
  if (!ctx.max.has(e.key) || !(e.file instanceof Blob) || !e.name) return { do: "drop" }; // corrupt or old
  const ref = e.ref;
  const photos = ctx.value?.shots[e.key]?.photos ?? [];
  if (ref && photos.some((p) => p.path === ref.path)) return { do: "add", ref }; // already in the value: nothing to count
  if (photos.length + ctx.queued(e.key) >= (ctx.max.get(e.key) ?? 0)) return { do: "drop" }; // the shot filled up meanwhile
  return ref ? { do: "add", ref } : { do: "queue" };
}
