/**
 * A dependency bound once, after construction, by the module that owns the implementation (so the module that needs it
 * never imports that one: no cycle). A second `bind` throws: it is bound exactly once app-wide.
 */
export class LateBinding<T> {
  #impl: T | null = null;

  constructor(private readonly name: string) {}

  bind(impl: T): void {
    if (this.#impl !== null) throw new Error(`${this.name} is already bound: it is bound exactly once`);
    this.#impl = impl;
  }

  isBound(): boolean {
    return this.#impl !== null;
  }

  get impl(): T | null {
    return this.#impl;
  }

  /** The bound implementation, or `fallback` until one is bound. */
  get(fallback: T): T {
    return this.#impl ?? fallback;
  }
}
