// Save on change (Track R Task 58): the pure controller behind `settings.save === "change"` on an edit form. It only ever calls the
// host's `save` (the row form PATCH): nothing here submits, starts or transitions anything.
//
// Rules it keeps (spec rules-engine §7.4):
//  - a save runs ACTION_DEBOUNCE_MS (400 ms) after the last change, with the latest values;
//  - one save is in flight at a time; a debounce that fires meanwhile waits for the answer;
//  - latest wins: an answer for values the user has since edited is dropped (the next save answers for the newer ones), so recomputed
//    values never overwrite in-flight edits;
//  - the values the host sets from an answer (`apply`) become the new baseline, so setting them does not save again (no loop);
//  - `onSaved` sees EVERY successful answer, applied or dropped, so the host always learns the newest row version (the next save must
//    carry it; a dropped answer still moved the row on the server);
//  - `flush` fires a pending save now (blur, before the page goes away); `dispose` flushes best effort and ignores the response;
//  - a failed save is reported and not retried by itself (the next change saves again).
import type { FormDefinition } from "../logic/types.ts";
import { ACTION_DEBOUNCE_MS } from "./runtime.ts";

export const AUTOSAVE_DEBOUNCE_MS = ACTION_DEBOUNCE_MS;

/** Whether a form definition saves on change (the default is on submit). */
export function autosaveOn(definition: Pick<FormDefinition, "settings">): boolean {
  return definition.settings?.save === "change";
}

export type Autosave<V> = {
  /** The form's values changed (call on every change event). */
  change: (values: V) => void;
  /** Fires the pending save now (no wait for the debounce); nothing when there is nothing unsaved. */
  flush: () => void;
  /** Flushes an unsaved edit best effort (its answer is ignored), then stops the timer and ignores any answer still on its way. */
  dispose: () => void;
};

export function createAutosave<V, R>(options: {
  /** The row form save; resolves with the server's answer. */
  save: (values: V) => Promise<R>;
  /**
   * Called with the answer when no edit was made since the save left. Returns the values the form holds after applying the answer
   * (so they become the baseline), or nothing when the sent values are still what the form holds.
   */
  apply: (answer: R, sent: V) => V | void;
  /** Called with every successful answer, even one `apply` does not get (newer edits exist): record the row version here. */
  onSaved?: (answer: R) => void;
  /** True while a save is out, false when it has answered (a refetch of our own save must not look like someone else's change). */
  onBusy?: (busy: boolean) => void;
  onError?: (error: unknown) => void;
  /** The values the form starts with (nothing to save until they change). */
  initial: V;
  delayMs?: number;
}): Autosave<V> {
  const delay = options.delayMs ?? AUTOSAVE_DEBOUNCE_MS;
  const sig = (v: V): string => JSON.stringify(v);
  let baseline = sig(options.initial);
  let latest = options.initial;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight = false;
  let waiting = false;
  let disposed = false;
  let closing = false; // disposed with an edit still unsaved behind an in-flight save: that save goes out when the answer is in

  const run = (): void => {
    if (disposed) return;
    if (inflight) {
      waiting = true;
      return;
    }
    const sent = latest;
    const sentSig = sig(sent);
    if (sentSig === baseline) return;
    inflight = true;
    if (!disposed) options.onBusy?.(true);
    options.save(sent).then(
      (answer) => {
        inflight = false;
        if (disposed) {
          if (closing) {
            closing = false;
            // the page is going away: the saved version is only known here, so the host's `save` reads it; the answer is ignored
            if (sig(latest) !== sentSig) void options.save(latest).catch(() => undefined);
          }
          return;
        }
        options.onBusy?.(false);
        options.onSaved?.(answer);
        if (sig(latest) === sentSig) {
          const held = options.apply(answer, sent);
          baseline = sig(held === undefined ? sent : held);
          latest = held === undefined ? sent : held;
        } else {
          baseline = sentSig; // saved, but the user has typed since: their newer values win and are saved next
        }
        if (waiting) {
          waiting = false;
          run();
        }
      },
      (error: unknown) => {
        inflight = false;
        waiting = false;
        closing = false;
        if (!disposed) {
          options.onBusy?.(false);
          options.onError?.(error);
        }
      },
    );
  };

  return {
    change(values) {
      if (disposed) return;
      latest = values;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (sig(values) === baseline && !inflight) return;
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delay);
    },
    flush() {
      if (disposed) return;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      run();
    },
    dispose() {
      if (disposed) return;
      if (timer !== null) clearTimeout(timer);
      const unsaved = timer !== null || waiting || sig(latest) !== baseline;
      timer = null;
      if (unsaved) {
        if (inflight) closing = true;
        else void options.save(latest).catch(() => undefined);
      }
      disposed = true;
    },
  };
}
