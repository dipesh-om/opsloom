// Checks of lib/core-wire.mjs and of the rule that the core seed stands alone: it must not import the removed demo world (parts/, bulk/, demo.mjs).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OperationInputSchema } from '@wb/types';
import { baseUrl, MOCK_OPERATIONS, transitionBody, accessBody } from './core-wire.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const seedDir = path.resolve(here, '..');

describe('[platform] core seed wiring', () => {
  test('baseUrl: MOCKS_URL wins and loses its trailing slash, else the local mocks port, default 3004', () => {
    assert.equal(baseUrl({ MOCKS_URL: 'https://mocks.example.com/' }), 'https://mocks.example.com');
    assert.equal(baseUrl({ MOCKS_PORT: '57904' }), 'http://127.0.0.1:57904');
    assert.equal(baseUrl({}), 'http://127.0.0.1:3004');
  });

  test('MOCK_OPERATIONS: pincode and dl_verify parse as operation inputs', () => {
    assert.deepEqual(MOCK_OPERATIONS.map((o) => o.key), ['pincode', 'dl_verify']);
    for (const o of MOCK_OPERATIONS) OperationInputSchema.parse(structuredClone(o));
  });

  test('transitionBody drops the access, accessBody copies it', () => {
    const t = { key: 'go', fromStateKey: 'a', toStateKey: 'b', access: { roles: ['x'] } };
    assert.deepEqual(transitionBody(t), { key: 'go', fromStateKey: 'a', toStateKey: 'b' });
    const a = accessBody(t);
    assert.deepEqual(a, { roles: ['x'] });
    assert.notEqual(a, t.access);
  });

  test('the core seed and lib/core-wire import nothing from the removed demo world, and carry no customer name', () => {
    const files = [...fs.readdirSync(path.join(seedDir, 'core')).filter((f) => f.endsWith('.mjs')).map((f) => path.join(seedDir, 'core', f)), path.join(seedDir, 'core.mjs'), path.join(here, 'core-wire.mjs'), path.join(here, 'globex.mjs')];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      const bad = [...src.matchAll(/(?:import|from)\s*\(?\s*['"]([^'"]*)['"]/g)].map((m) => m[1]).filter((spec) => /(^|\/)(parts|bulk)\//.test(spec) || /\/demo(\.mjs)?$/.test(spec));
      assert.deepEqual(bad, [], `${path.relative(seedDir, f)} imports the demo world`);
      assert.doesNotMatch(src, new RegExp(['car', 'rum'].join(''), 'i'), `${path.relative(seedDir, f)} names a customer`);
    }
  });
});
