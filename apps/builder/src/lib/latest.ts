// The URL state a screen has asked for, ahead of the address bar. `router.replace` answers after a server round trip,
// so a second change made before it lands must build on the FIRST change, not on the props the page still has.
// `observe` takes what the address says: while requests are outstanding, older answers are ignored; once the newest
// request has landed the address is authoritative again (back button, links). Pure.
export function createLatest<T>(initial: T, key: (v: T) => string) {
  let current = initial;
  let pending: string | null = null;
  return {
    get: () => current,
    /** Applies a change to the latest requested state and returns the state to write to the URL. */
    update(change: (cur: T) => T): T {
      current = change(current);
      pending = key(current);
      return current;
    },
    /** What the address (props) says now. */
    observe(fromAddress: T) {
      if (pending !== null) {
        if (key(fromAddress) === pending) pending = null;
        return;
      }
      current = fromAddress;
    },
  };
}
