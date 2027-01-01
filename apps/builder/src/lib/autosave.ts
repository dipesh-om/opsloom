// Debounced, serialized autosave where the last edit wins.
//
// Every `push` gets the next generation number. Saves run one at a time (so a slow earlier save can never land after
// a newer one) and always save the newest value. A save whose generation is no longer the latest when it settles is
// stale: it is never reported (`onResult`) as the saved state, and its failure is ignored (a newer save follows).
// A failed latest save is reported once and stays unsaved; `flush()` retries it and rejects if it fails again.
export type AutosaveResult = { generation: number; ok: boolean; error?: unknown };

export type Autosave<T> = {
  /** Records `value` as the newest edit and (re)starts the debounce. */
  push(value: T): void;
  /** Saves the newest value now (retrying a failed one) and resolves when it is saved; rejects if that save fails. */
  flush(): Promise<void>;
  /** The generation of the newest pushed value (0 before any push). */
  generation(): number;
  /** The newest generation that was saved successfully (0 = none). */
  savedGeneration(): number;
  /** Whether the newest pushed value is not saved (pending, in flight or failed). */
  dirty(): boolean;
  /** Drops the pending debounce without saving (after the owner is gone). */
  cancel(): void;
};

export function createAutosave<T>(
  save: (value: T, generation: number) => Promise<void>,
  opts: { debounceMs: number; onResult?: (r: AutosaveResult) => void },
): Autosave<T> {
  let gen = 0;
  let savedGen = 0;
  let attempted = 0;
  let latest: T | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let failure: { error: unknown } | null = null;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  async function loop(): Promise<void> {
    // A pending debounce means newer edits are still arriving: the timer starts the next save, not this loop.
    while (timer === null && attempted < gen) {
      const g = gen;
      const value = latest as T;
      attempted = g;
      try {
        await save(value, g);
        if (g === gen) {
          savedGen = g;
          failure = null;
          opts.onResult?.({ generation: g, ok: true });
        }
      } catch (error) {
        if (g === gen) {
          failure = { error };
          opts.onResult?.({ generation: g, ok: false, error });
        }
      }
    }
  }

  function kick(): Promise<void> {
    running ??= loop().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    push(value) {
      gen += 1;
      latest = value;
      // An older generation's failure says nothing about this value.
      failure = null;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void kick();
      }, opts.debounceMs);
    },
    async flush() {
      for (;;) {
        clearTimer();
        // A failed newest save is retried by an explicit flush.
        if (failure && attempted === gen && running === null) attempted = savedGen;
        await kick();
        if (running === null && timer === null && attempted >= gen) break;
        if (timer !== null) continue;
      }
      if (savedGen !== gen) throw failure?.error ?? new Error("Autosave did not complete");
    },
    generation: () => gen,
    savedGeneration: () => savedGen,
    dirty: () => savedGen !== gen,
    cancel: clearTimer,
  };
}
