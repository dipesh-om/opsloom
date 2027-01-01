import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { assertNotProd, assertTestHost, prodServerOf } from './guard.ts';

const pkg = mkdtempSync(join(tmpdir(), 'kit-guard-'));
mkdirSync(join(pkg, 'environments'));
writeFileSync(join(pkg, 'environments', 'prod.yaml'), 'key: prod\nserver: https://wb.prod.example.test/api\nworkspace: main\n');
after(() => rmSync(pkg, { recursive: true, force: true }));

const code = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

describe('[testing] test-kit guard', () => {
  test('credentials are never sent to a host outside loopback and WB_TEST_ALLOWED_HOSTS', () => {
    assert.equal(code(() => assertTestHost('https://qa.example.test', { allowedHosts: [] })), 'host_refused');
    assert.equal(code(() => assertTestHost('https://qa.example.test/v1', { allowedHosts: ['qa.example.test'] })), undefined);
    for (const u of ['http://127.0.0.1:55501', 'http://localhost:3000', 'http://[::1]:8080']) assert.equal(code(() => assertTestHost(u, { allowedHosts: [] })), undefined);
    assert.equal(code(() => assertTestHost('not a url', { allowedHosts: [] })), 'host_refused');
    // a look-alike host is not the listed one
    assert.equal(code(() => assertTestHost('https://qa.example.test.evil.test', { allowedHosts: ['qa.example.test'] })), 'host_refused');
  });

  test('prodServerOf is the origin of environments/prod.yaml, or null', () => {
    assert.equal(prodServerOf(pkg), 'https://wb.prod.example.test');
    assert.equal(prodServerOf(join(pkg, 'missing')), null);
  });

  test('assertNotProd refuses env prod and a server equal to prod\'s', () => {
    assert.equal(code(() => assertNotProd('prod', 'http://127.0.0.1:1', pkg)), 'prod_refused');
    assert.equal(code(() => assertNotProd('qa', 'https://wb.prod.example.test/other', pkg)), 'prod_refused');
    assert.equal(code(() => assertNotProd('qa', 'https://wb.qa.example.test', pkg)), undefined);
  });

  test('hardening: case, scheme, userinfo, same prod host on another port', () => {
    assert.equal(code(() => assertNotProd('Prod', 'http://127.0.0.1:1', pkg)), 'prod_refused');
    assert.equal(code(() => assertNotProd('qa', 'http://WB.PROD.example.test:8080', pkg)), 'prod_refused');
    assert.equal(code(() => assertTestHost('ftp://localhost/x', { allowedHosts: [] })), 'host_refused');
    assert.equal(code(() => assertTestHost('https://qa.example.test@evil.test', { allowedHosts: ['qa.example.test'] })), 'host_refused');
    assert.equal(code(() => assertTestHost('https://QA.Example.test', { allowedHosts: ['qa.example.test'] })), undefined);
  });
});
