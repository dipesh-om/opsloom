// Optimistic edits over server state, one request at a time per key. The server is the source of truth: a refused
// request drops that key's overlay and refetches, and requests queued behind it are never sent (they were built on
// top of a value the server refused), so a cell can never keep a value the server rejected.

/** A queued edit that was not sent because an earlier one for the same key was refused. */
export class SupersededError extends Error {
  constructor(message = "An earlier change was refused, so this one was not saved") {
    super(message);
    this.name = "SupersededError";
  }
}

export class EditQueue<V> {
  private overlay = new Map<string, V>();
  private chains = new Map<string, Promise<unknown>>();
  private gens = new Map<string, number>();
  private pending = new Map<string, number>();

  private onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  has(key: string) {
    return this.overlay.has(key);
  }

  get(key: string): V | undefined {
    return this.overlay.get(key);
  }

  /** A copy of the overlay, for rendering. */
  snapshot(): Map<string, V> {
    return new Map(this.overlay);
  }

  /**
   * Sends `send` after the key's earlier requests. With a `value` (not `undefined`) it shows at once as the key's
   * overlay. On success the server is refetched (`refresh`) and the overlay dropped unless a newer edit is still
   * pending. On failure the overlay is dropped, the server refetched, later queued edits for the key are skipped
   * (`SupersededError`) and the error is rethrown. An `independent` edit (an absolute value, not built on earlier
   * edits) is never skipped because of an earlier refusal.
   */
  async run(key: string, value: V | undefined, send: () => Promise<unknown>, refresh: () => Promise<unknown>, opts: { independent?: boolean } = {}): Promise<void> {
    const gen = this.gens.get(key) ?? 0;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    if (value !== undefined) {
      this.overlay.set(key, value);
      this.onChange();
    }
    const done = () => this.pending.set(key, (this.pending.get(key) ?? 1) - 1);
    const chain = (this.chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (!opts.independent && (this.gens.get(key) ?? 0) !== gen) throw new SupersededError();
      await send();
    });
    this.chains.set(key, chain);
    try {
      await chain;
    } catch (e) {
      done();
      if (!(e instanceof SupersededError)) {
        this.gens.set(key, gen + 1);
        this.overlay.delete(key);
        this.onChange();
        await refresh().catch(() => undefined);
      } else if (this.pending.get(key) === 0) {
        this.overlay.delete(key);
        this.onChange();
      }
      throw e;
    }
    await refresh().catch(() => undefined);
    done();
    if (this.pending.get(key) === 0 && this.overlay.delete(key)) this.onChange();
  }
}
