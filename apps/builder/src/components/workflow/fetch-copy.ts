/**
 * A server copy that is a new object after every fetch, even when the data is unchanged (react-query then keeps the same
 * object). The save channel tells an out-of-date server copy by identity: without this a reload that returns exactly the
 * old data (another admin undid the saved change) would still look out of date, and the screen would keep showing, and
 * re-send, the value just saved.
 */
export function createCopyCache<T>(): (src: unknown, fetchedAt: number, make: () => T) => T {
  let last: { src: unknown; fetchedAt: number; value: T } | null = null;
  return (src, fetchedAt, make) => {
    if (!last || last.src !== src || last.fetchedAt !== fetchedAt) last = { src, fetchedAt, value: make() };
    return last.value;
  };
}
