/** The most characters of a looked-up value a reason quotes. */
const MAX_QUOTED = 64;

export type MatchReasonKind = 'none' | 'two' | 'archived' | 'no_table' | 'no_column';

const quoted = (value: string): string => (value.length > MAX_QUOTED ? `${value.slice(0, MAX_QUOTED)}…` : value);

/** Why a `matchBy` reference did not resolve to one row (the texts are the spec's, see the link-match design). */
export function matchReason(kind: MatchReasonKind, table: string, column: string, value: string): string {
  switch (kind) {
    case 'none':
      return `No row in "${table}" has ${column} "${quoted(value)}"`;
    case 'two':
      return `Two rows in "${table}" have ${column} "${quoted(value)}"`;
    case 'archived':
      return `The row in "${table}" with ${column} "${quoted(value)}" is archived`;
    case 'no_table':
      return `You can't see the "${table}" table`;
    case 'no_column':
      return `You can't see ${column} on "${table}"`;
  }
}

const MATCH_REASON = /^(No row in "|Two rows in "|The row in "|You can't see )/;

/** What a reader sees instead of a match reason they may not read. */
export const GENERIC_MATCH_REASON = 'The reference could not be matched';

/**
 * A stored run error reason is `key: text; key: text` (one part per failed column). The parts of `unreadable` columns that
 * are match reasons (they quote the looked-up value and say whether a row exists, is ambiguous or archived) become one
 * generic text. A part runs to the next `; <column key>: `, so a value that contains `; ` stays inside its part.
 */
export function redactMatchReasons(reason: string, columnKeys: readonly string[], unreadable: ReadonlySet<string>): string {
  if (unreadable.size === 0) return reason;
  const starts: Array<{ at: number; key: string; bodyAt: number }> = [];
  for (const key of columnKeys) {
    const head = `${key}: `;
    for (let at = reason.indexOf(head); at !== -1; at = reason.indexOf(head, at + 1)) {
      if (at === 0 || reason.slice(at - 2, at) === '; ') starts.push({ at, key, bodyAt: at + head.length });
    }
  }
  starts.sort((a, b) => a.at - b.at);
  if (starts.length === 0) return reason;
  let out = reason.slice(0, starts[0]!.at);
  starts.forEach((st, i) => {
    const end = i + 1 < starts.length ? starts[i + 1]!.at : reason.length;
    const part = reason.slice(st.at, end);
    const body = reason.slice(st.bodyAt, end);
    out += unreadable.has(st.key) && MATCH_REASON.test(body) ? `${st.key}: ${GENERIC_MATCH_REASON}${end < reason.length ? '; ' : ''}` : part;
  });
  return out;
}
