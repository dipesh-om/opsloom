import type { TransitionRow } from './run-move';

export type VersionFacts = { stateKeys: Map<string, string>; transitions: TransitionRow[] };

/**
 * What one list request (My tasks, Recent runs) shares across its `available` calls: per workflow version, the state keys and the
 * transition rows. A published version does not change, and a list already reads its candidates over several transactions, so one
 * read per request is no weaker than one per run.
 *
 * Failure: the run whose load failed gets the error (as before the memo, when each run loaded alone). Runs of the same version that
 * were waiting on that load do not inherit it: each falls back to its own load, outside the memo, so a failure drops at most the runs
 * whose own load fails, never a whole version's worth. A failed load is not kept; the next run of that version loads again.
 */
export class AvailableMemo {
  readonly #versions = new Map<string, Promise<VersionFacts>>();

  version(versionId: string, load: () => Promise<VersionFacts>): Promise<VersionFacts> {
    const shared = this.#versions.get(versionId);
    if (shared) return shared.catch(() => load());
    const own = load();
    this.#versions.set(versionId, own);
    own.catch(() => {
      if (this.#versions.get(versionId) === own) this.#versions.delete(versionId);
    });
    return own;
  }

  readonly #once = new Map<string, Promise<unknown>>();

  /**
   * One answer per `key` for the whole request (the batched check keys the actor's derived lists by the rules that read them): the first
   * caller loads, later ones share it. A failed load is not kept, so the next caller tries again.
   */
  once<T>(key: string, load: () => Promise<T>): Promise<T> {
    const shared = this.#once.get(key);
    if (shared) return shared as Promise<T>;
    const own = load();
    this.#once.set(key, own);
    own.catch(() => {
      if (this.#once.get(key) === own) this.#once.delete(key);
    });
    return own;
  }
}
