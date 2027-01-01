import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { failMessage, retryable } from './load-check.cjs';

const spec = fs.readFileSync(path.join(import.meta.dirname, 'audit.spec.ts'), 'utf8');

describe('[builder-ui] page-audit says why a page did not load', () => {
  test('5xx and 429 are retried once; a 4xx permission answer never is', () => {
    for (const s of [500, 502, 503, 429]) assert.equal(retryable(s), true, String(s));
    for (const s of [200, 302, 400, 401, 403, 404]) assert.equal(retryable(s), false, String(s));
  });

  test('the message names the url, the status and the first 200 characters of the body', () => {
    assert.equal(failMessage('http://h/account/security', 500, 'Internal   Server\nError'), 'http://h/account/security answered 500: Internal Server Error');
    assert.equal(failMessage('u', 429, 'x'.repeat(500)), `u answered 429: ${'x'.repeat(200)}`);
    assert.equal(failMessage('u', 503, undefined), 'u answered 503: ');
  });

  test('the crawl loads every page through the checked load, which retries once after 2 s and logs it', () => {
    const body = spec.slice(spec.indexOf('async function gotoChecked('), spec.indexOf('async function audit('));
    assert.match(body, /retryable\(/);
    assert.match(body, /waitForTimeout\(2_000\)/);
    assert.match(body, /console\.warn/);
    assert.match(body, /failMessage\(/);
    assert.equal(spec.slice(spec.indexOf('async function audit(')).includes('answered with an error status'), false, 'the status-less message is gone');
  });
});
