import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { allowedMimes, FILE_LIMITS, isMimeAllowed, safeName } from './rows.ts';

describe('[security] file allow-list', () => {
  test('mime and extension must both match the allow-list', () => {
    assert.equal(isMimeAllowed('application/pdf', 'invoice.PDF'), true);
    assert.equal(isMimeAllowed('Image/JPEG; charset=binary', 'photo.jpeg'), true);
    assert.equal(isMimeAllowed('image/png', 'photo.jpg'), false);
    assert.equal(isMimeAllowed('text/html', 'page.html'), false);
    assert.equal(isMimeAllowed('image/svg+xml', 'logo.svg'), false);
    assert.equal(isMimeAllowed('application/pdf', 'noext'), false);
    assert.equal(isMimeAllowed('', ''), false);
  });
  test('allowedMimes lists the allow-list keys', () => assert.deepEqual(allowedMimes(), Object.keys(FILE_LIMITS.allowed)));
  test('safeName keeps [A-Za-z0-9._-], replaces the rest and caps at 120 chars', () => {
    assert.equal(safeName('Q3 report (final)/ü.pdf'), 'Q3-report--final---.pdf');
    assert.equal(safeName('a'.repeat(200)).length, 120);
  });
});
