import type { KindApplier } from '../kind-applier';

/**
 * An access test is a check the package carries (`wb verify` runs it); the server holds no row for it. Applying one only records its hash
 * (the engine does that for every applied object), so there is nothing to write here.
 */
export const accessTestApplier: KindApplier = {
  kind: 'accessTest',
  async apply() {},
};
