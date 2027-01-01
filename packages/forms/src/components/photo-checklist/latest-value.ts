/**
 * The newest checklist value for handlers that run later (an upload finishing). The parent's value prop can lag behind: a
 * render that shows the prop from before the last change must not roll the value back, or the next photo is added to a
 * draft without the one before it. So the prop only replaces the value when the prop itself is a different value than the
 * last one seen.
 */
export function createLatestValue<T>(initial: T) {
  let seen = initial;
  let latest = initial;
  return {
    current: () => latest,
    /** A change made here (told to the parent next). Returns it. */
    emit(next: T): T {
      latest = next;
      return next;
    },
    /** Called on every render with the value prop. */
    sync(prop: T): void {
      if (Object.is(prop, seen)) return;
      seen = prop;
      latest = prop;
    },
  };
}
