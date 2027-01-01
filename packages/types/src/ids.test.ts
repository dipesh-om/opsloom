import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isUuid, uuidv5, uuidv7 } from './ids.ts';

describe('[data-model] ids', () => {
  test('uuidv7 is version 7 and time-ordered', () => {
    const a = uuidv7();
    const b = uuidv7();
    assert.equal(a[14], '7');
    assert.ok(a < b);
    assert.ok(isUuid(a));
  });
  test('isUuid rejects non-uuids', () => {
    assert.equal(isUuid('not-a-uuid'), false);
    assert.equal(isUuid(42), false);
  });
  test('uuidv5 matches the RFC vector and node:crypto, is stable and version 5', () => {
    const dns = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    assert.equal(uuidv5(dns, 'python.org'), '886313e1-3b8a-5372-9b90-0c9aee199e5d');
    assert.equal(uuidv5(dns, 'python.org'), uuidv5(dns, 'python.org'));
    assert.notEqual(uuidv5(dns, 'a'), uuidv5(dns, 'b'));
    for (const name of ['', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'ünï/çødé', 'y'.repeat(1000)]) {
      const h = createHash('sha1').update(Buffer.concat([Buffer.from(dns.replace(/-/g, ''), 'hex'), Buffer.from(name)])).digest().subarray(0, 16);
      h[6] = (h[6]! & 0x0f) | 0x50;
      h[8] = (h[8]! & 0x3f) | 0x80;
      const x = h.toString('hex');
      assert.equal(uuidv5(dns, name), `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`, name.slice(0, 10));
    }
    assert.throws(() => uuidv5('nope', 'x'));
  });
});
