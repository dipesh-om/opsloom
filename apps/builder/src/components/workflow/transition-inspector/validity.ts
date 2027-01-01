// Bookkeeping of "this part cannot be saved yet" flags, keyed by part. Pure so the lifecycle (report, clear on
// unmount or Remove) is testable without rendering.

export type Incomplete = Record<string, boolean>;

/** The flags after `key` reports `valid`; the same object when nothing changes. A valid report drops the key. */
export function withValidity(m: Incomplete, key: string, valid: boolean): Incomplete {
  if (valid) {
    if (!(key in m)) return m;
    const { [key]: _gone, ...rest } = m;
    void _gone;
    return rest;
  }
  return m[key] === true ? m : { ...m, [key]: true };
}

/** Whether any part is still incomplete. */
export const anyIncomplete = (m: Incomplete): boolean => Object.values(m).some(Boolean);

/** The flag key of a rule transform's expression inputs. */
export const formulaKey = (uid: string | number): string => `${uid}:formula`;
