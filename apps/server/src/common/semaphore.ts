/** Bounds how many tasks run at once; the rest wait in order. `run` releases on success, failure and throw alike. */
export class Semaphore {
  #free: number;
  readonly #waiting: { grant: () => void }[] = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) throw new Error('Semaphore needs at least one permit');
    this.#free = permits;
  }

  /** With a `signal`, a task still waiting for a permit when it aborts leaves the queue and `run` rejects with the signal's reason. */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#free > 0) this.#free--;
    else await this.#wait(signal); // the permit is handed over directly
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next.grant();
      else this.#free++;
    }
  }

  #wait(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        const i = this.#waiting.indexOf(entry);
        if (i >= 0) this.#waiting.splice(i, 1);
        reject(signal!.reason);
      };
      this.#waiting.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
