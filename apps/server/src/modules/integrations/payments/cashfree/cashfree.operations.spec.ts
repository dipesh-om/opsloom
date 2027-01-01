import { CASHFREE_OPERATION_KEYS } from '../providers';
import { SEEDED_OPERATIONS } from '../seeded-operations';
import { isDuplicateOrder, mapOrderStatus, idOf, orderAmount, orderBody, parseQrInput, qrBody } from './cashfree.operations';
import { redactProviderText } from '../operation-kit';
import { parseTerminal } from './cashfree.terminals.service';

const res = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) }) as never;
const TID = '0198f3a2-0000-7000-8000-000000000001';
const input = (over: Record<string, unknown> = {}) => ({ reference: 'r1', terminalId: TID, amountMinor: 12_345, customer: { id: 'c1', phone: '9000000019' }, ...over });

describe('[integrations] cashfree operations', () => {
  test('[integrations] registered keys equal the seeded rows', () => {
    expect([...CASHFREE_OPERATION_KEYS].sort()).toEqual(SEEDED_OPERATIONS.cashfree.map((o) => o.key).sort());
  });

  test('[integrations] maps order statuses and ids', () => {
    expect(['ACTIVE', 'PAID', 'EXPIRED', 'TERMINATED'].map(mapOrderStatus)).toEqual(['created', 'paid', 'expired', 'cancelled']);
    expect(mapOrderStatus('active')).toBe('created');
    expect(mapOrderStatus('WEIRD')).toBeNull();
    expect(mapOrderStatus(undefined)).toBeNull();
    expect([idOf('abc'), idOf(2100000001), idOf(''), idOf(-1), idOf(1.5), idOf(null)]).toEqual(['abc', '2100000001', null, null, null, null]);
  });

  test('[integrations] duplicate order detection', () => {
    expect(isDuplicateOrder(res(409, {}))).toBe(true);
    expect(isDuplicateOrder(res(400, { code: 'order_already_exists' }))).toBe(true);
    expect(isDuplicateOrder(res(400, { code: 'order_amount_invalid' }))).toBe(false);
    expect(isDuplicateOrder(res(500, { code: 'order_already_exists' }))).toBe(false);
  });

  test('[integrations] order_amount is exact rupees from paise', () => {
    expect(orderAmount(12_345)).toBe(123.45);
    expect(orderAmount(100)).toBe(1);
    expect(orderAmount(1_000_000_000_000)).toBe(10_000_000_000);
    expect(orderAmount(10)).toBe(0.1);
  });

  test('[integrations] input validation', () => {
    const ok = parseQrInput(input({ note: 'Fare 42' }));
    expect(ok).toMatchObject({ amountMinor: 12_345, expiresInMinutes: 30, note: 'Fare 42' });
    for (const bad of [{ amountMinor: 99 }, { amountMinor: 1.5 }, { amountMinor: '5' }, { terminalId: 'x' }, { expiresInMinutes: 14 }, { expiresInMinutes: 1441 }, { note: 'ab' }, { extra: 1 }, { customer: { phone: '1' } }]) {
      expect(() => parseQrInput(input(bad))).toThrow();
    }
    expect(() => parseQrInput(input({ currency: 'USD' }))).toThrow(expect.objectContaining({ code: 'unsupported_currency' }));
    expect(() => parseQrInput(input({ currency: 'INR' }))).not.toThrow();
  });

  test('[integrations] the bodies are pure functions of stored values', () => {
    const r = { providerReference: 'wb_' + 'a'.repeat(32), requestId: 'req1', amountMinor: 12_345, expiresAt: new Date('2026-10-02T10:20:12.345Z'), customer: { id: 'c1', contact: '9000000019', name: 'A' } };
    const t = { terminalRef: 'T1', cfTerminalId: 'cf1', phone: '9800000000' };
    const a = orderBody(r, t);
    expect(JSON.stringify(orderBody(r, t))).toBe(JSON.stringify(a));
    expect(a).toMatchObject({ order_id: r.providerReference, order_amount: 123.45, order_currency: 'INR', order_expiry_time: '2026-10-02T10:20:12Z', terminal: { cf_terminal_id: 'cf1', terminal_type: 'AGENT' } });
    expect(JSON.stringify(a)).not.toContain('email');
    expect(qrBody('99', 'cf1')).toEqual({ cf_order_id: '99', cf_terminal_id: 'cf1', payment_method: 'QR_CODE' });
  });

  test('[integrations] terminal parsing (A4 field names are unverified)', () => {
    expect(parseTerminal({ cf_terminal_id: 'cf1', terminal_id: 'T1', terminal_type: 'agent', terminal_status: 'active', terminal_name: 'N' }, 'cf1')).toMatchObject({ terminalRef: 'T1', type: 'AGENT', status: 'ACTIVE', name: 'N' });
    expect(parseTerminal({ cf_terminal_id: 'other' }, 'cf1')).toBeNull();
    expect(parseTerminal('x', 'cf1')).toBeNull();
    expect(parseTerminal({}, 'cf1')).toBeNull(); // an answer that names no terminal confirms nothing
    expect(parseTerminal({ cf_terminal_id: 'cf1' }, 'cf1')).toMatchObject({ terminalRef: 'cf1', type: null });
  });

  test('[integrations] provider text loses the customer id as well as the name, email and phone', () => {
    const out = redactProviderText('customer cust_SENTINELID (Zed Qwerty, zed@example.test, 9000000019) blocked', { id: 'cust_SENTINELID', name: 'Zed Qwerty', email: 'zed@example.test', contact: '9000000019' });
    for (const leak of ['SENTINELID', 'Zed', 'example.test', '9000000019']) expect(out).not.toContain(leak);
    expect(out).toContain('blocked');
  });
});
