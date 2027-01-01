import { GENERIC_MATCH_REASON, matchReason, redactMatchReasons } from './match-reasons';

describe('[inflow] match reasons', () => {
  test('each kind has its exact text', () => {
    expect(matchReason('none', 'Drawdowns', 'Reference', 'DD-9')).toBe('No row in "Drawdowns" has Reference "DD-9"');
    expect(matchReason('two', 'Drawdowns', 'Reference', 'DD-9')).toBe('Two rows in "Drawdowns" have Reference "DD-9"');
    expect(matchReason('archived', 'Drawdowns', 'Reference', 'DD-9')).toBe('The row in "Drawdowns" with Reference "DD-9" is archived');
    expect(matchReason('no_table', 'Drawdowns', 'Reference', 'DD-9')).toBe(`You can't see the "Drawdowns" table`);
    expect(matchReason('no_column', 'Drawdowns', 'Reference', 'DD-9')).toBe(`You can't see Reference on "Drawdowns"`);
  });

  test('a long value is cut to 64 characters with an ellipsis', () => {
    const r = matchReason('none', 'T', 'C', 'x'.repeat(100));
    expect(r).toBe(`No row in "T" has C "${'x'.repeat(64)}…"`);
  });

  const keys = ['drawdown', 'amount', 'note'];
  const stored = `drawdown: ${matchReason('none', 'Drawdowns', 'Reference', 'DD-9')}`;

  test('a stored reason (column prefix) of an unreadable link column becomes the generic text', () => {
    expect(redactMatchReasons(stored, keys, new Set(['drawdown']))).toBe(`drawdown: ${GENERIC_MATCH_REASON}`);
    for (const kind of ['two', 'archived', 'no_table', 'no_column'] as const) {
      expect(redactMatchReasons(`drawdown: ${matchReason(kind, 'Drawdowns', 'Reference', 'DD-9')}`, keys, new Set(['drawdown']))).toBe(`drawdown: ${GENERIC_MATCH_REASON}`);
    }
  });

  test('a readable column, other columns and other reasons are untouched', () => {
    expect(redactMatchReasons(stored, keys, new Set())).toBe(stored);
    expect(redactMatchReasons(stored, keys, new Set(['note']))).toBe(stored);
    expect(redactMatchReasons('drawdown: Expected a reference as text', keys, new Set(['drawdown']))).toBe('drawdown: Expected a reference as text');
  });

  test('parts are redacted one by one, and a value with quotes or "; " stays inside its part', () => {
    const value = 'a "b"; c';
    const reason = `amount: Expected a number; drawdown: ${matchReason('two', 'Drawdowns', 'Reference', value)}; note: too long`;
    expect(redactMatchReasons(reason, keys, new Set(['drawdown']))).toBe(`amount: Expected a number; drawdown: ${GENERIC_MATCH_REASON}; note: too long`);
    expect(redactMatchReasons(reason, keys, new Set(['drawdown'])).includes('"b"')).toBe(false);
  });
});
