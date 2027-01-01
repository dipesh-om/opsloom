import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { KitAssertionError, safeMessage } from './redact.ts';

describe('[testing] test-kit redact', () => {
  test('safeMessage of a Playwright expect error keeps no Expected/Received text', () => {
    const e = Object.assign(new Error('expect(locator).toHaveText(expected)\n\nExpected: "x"\nReceived: "Asha Testcase"'), { name: 'Error' });
    const out = safeMessage(e);
    assert.ok(!out.includes('Asha'));
    assert.ok(!out.includes('Received'));
    assert.match(out, /^Error/);
  });

  test('KitAssertionError message is code and keys only', () => {
    const e = new KitAssertionError('field_mismatch', { table: 'work_orders', column: 'customer_phone', row: 'wo-1' });
    assert.equal(e.message, 'field_mismatch table=work_orders column=customer_phone row=wo-1');
    assert.equal(safeMessage(e), e.message);
    assert.equal(e.code, 'field_mismatch');
  });

  test('a non-error value gives its type only', () => {
    assert.equal(safeMessage('Asha Testcase'), 'string');
    assert.equal(safeMessage(null), 'null');
  });
});
