import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { moduleFor, checkSnapshot, parseCheck } from './gen-tables.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const gen = path.join(here, 'gen-tables.mjs');

test('a table named in one module is owned by that module; none -> other with a warning', () => {
  const sources = new Map([
    ['sales', ["selectFrom('orders')", 'from public.orders o join public.customers c']],
    ['billing', ['insert into public.invoices']],
  ]);
  const warnings = [];
  assert.equal(moduleFor('orders', sources, warnings), 'sales');
  assert.equal(moduleFor('invoices', sources, warnings), 'billing');
  assert.equal(moduleFor('nothing_here', sources, warnings), 'other');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /nothing_here/);
});

test('a tie between modules goes to the alphabetically first one', () => {
  const sources = new Map([['zeta', ['from public.t']], ['alpha', ['from public.t']]]);
  assert.equal(moduleFor('t', sources, []), 'alpha');
});

test('parseCheck reads the values of an enumerated column constraint', () => {
  assert.deepEqual(parseCheck("CHECK (((status)::text = ANY ((ARRAY['open'::character varying, 'closed'::character varying])::text[])))"), { column: 'status', values: ['open', 'closed'] });
  assert.equal(parseCheck('CHECK ((amount > 0))'), null);
});

test('checkSnapshot reports no difference for equal snapshots and the first one otherwise', () => {
  const a = { tables: [{ name: 'a' }], stateMachines: [], jobs: [] };
  assert.equal(checkSnapshot(a, structuredClone(a)), null);
  const b = { tables: [{ name: 'b' }], stateMachines: [], jobs: [] };
  assert.match(checkSnapshot(a, b), /tables/);
});

test('--check exits 1 when tables.json differs from the database', { skip: !process.env.DB_SUPERUSER_URL && 'needs a Postgres 17 (DB_SUPERUSER_URL)' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-tables-check-'));
  const file = path.join(dir, 'tables.json');
  fs.writeFileSync(file, JSON.stringify({ tables: [], stateMachines: [], jobs: [] }));
  const r = spawnSync(process.execPath, [gen, '--check', '--out', file], { encoding: 'utf8', env: process.env });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /npm run docs:gen:tables/);
});

test('--out then --check on the same file exits 0', { skip: !process.env.DB_SUPERUSER_URL && 'needs a Postgres 17 (DB_SUPERUSER_URL)' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-tables-check-'));
  const file = path.join(dir, 'tables.json');
  const w = spawnSync(process.execPath, [gen, '--out', file], { encoding: 'utf8', env: process.env });
  assert.equal(w.status, 0, w.stdout + w.stderr);
  const c = spawnSync(process.execPath, [gen, '--check', '--out', file], { encoding: 'utf8', env: process.env });
  assert.equal(c.status, 0, c.stdout + c.stderr);
});
