import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LedgerPostConfigSchema } from './index.ts';

const lines = [
  { account: '@pool', bucket: 'available', amount: '-500' },
  { account: 'shop', bucket: 'available', amount: '500' },
];

describe('[integrations] LedgerPostConfigSchema kind (PAY-GAP-5)', () => {
  test('kind is optional and accepts posting, transfer and down_payment', () => {
    assert.equal(LedgerPostConfigSchema.safeParse({ lines }).success, true);
    for (const kind of ['posting', 'transfer', 'down_payment']) {
      const r = LedgerPostConfigSchema.safeParse({ lines, kind });
      assert.equal(r.success, true, kind);
      if (r.success) assert.equal(r.data.kind, kind);
    }
  });
  test('refund and unknown kinds are refused', () => {
    for (const kind of ['refund', 'opening', 'Transfer', '', 1, null]) assert.equal(LedgerPostConfigSchema.safeParse({ lines, kind }).success, false, String(kind));
  });
  test('the config is still strict: other unknown fields are refused', () => {
    assert.equal(LedgerPostConfigSchema.safeParse({ lines, kind: 'transfer', transferGroup: 'x' }).success, false);
    assert.equal(LedgerPostConfigSchema.safeParse({ lines, extra: 1 }).success, false);
  });
});
