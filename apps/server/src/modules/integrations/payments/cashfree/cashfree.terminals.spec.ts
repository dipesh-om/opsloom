import { parseTerminal, safeTerminalId } from './cashfree.terminals.service';

describe('[integrations] cashfree terminal answers', () => {
  test('an answer must name the requested terminal', () => {
    expect(parseTerminal({}, '1001')).toBeNull();
    expect(parseTerminal({ terminal_type: 'AGENT' }, '1001')).toBeNull();
    expect(parseTerminal({ cf_terminal_id: '2002', terminal_type: 'AGENT' }, '1001')).toBeNull();
    expect(parseTerminal('x', '1001')).toBeNull();
    expect(parseTerminal({ cf_terminal_id: 1001, terminal_type: 'agent', terminal_status: 'active' }, '1001')).toMatchObject({ cfTerminalId: '1001', type: 'AGENT', status: 'ACTIVE' });
  });

  test('a type the answer does not carry stays null, and an odd one is kept as named (the caller refuses it)', () => {
    expect(parseTerminal({ cf_terminal_id: '1' }, '1')).toMatchObject({ type: null, status: null });
    expect(parseTerminal({ cf_terminal_id: '1', terminal_type: 'pos' }, '1')?.type).toBe('POS');
  });

  test('terminal ids are one safe path segment and never a reserved one', () => {
    for (const ok of ['1001', 'CF_term-9', 'a'.repeat(64)]) expect(safeTerminalId(ok)).toBe(true);
    for (const bad of ['', 'qrcodes', 'QrCodes', 'transactions', '.', '..', 'a/b', 'a b', '%2e', 'a'.repeat(65)]) expect(safeTerminalId(bad)).toBe(false);
  });
});
