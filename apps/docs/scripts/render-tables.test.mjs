import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderTables } from './render-tables.mjs';

// DOCS-T3: the data model pages. Pure input (a snapshot), so these need no database.
const snapshot = () => ({
  tables: [
    {
      schema: 'public', name: 'orders', module: 'sales',
      columns: [
        { name: 'id', type: 'uuid', nullable: false, default: null },
        { name: 'customer_id', type: 'uuid', nullable: false, default: null },
        { name: 'extra', type: 'jsonb', nullable: true, default: "'{}'::jsonb" },
      ],
      fks: [{ cols: ['customer_id'], ref: 'public.customers(id)' }],
      indexes: [{ name: 'orders_pkey', unique: true, cols: ['id'] }, { name: 'orders_customer_idx', unique: false, cols: ['customer_id'] }],
      json: ['extra'],
    },
    {
      schema: 'public', name: 'customers', module: 'sales',
      columns: [{ name: 'id', type: 'uuid', nullable: false, default: null }],
      fks: [], indexes: [{ name: 'customers_pkey', unique: true, cols: ['id'] }], json: [],
    },
    { schema: 'public', name: 'misc_things', module: 'other', columns: [{ name: 'id', type: 'uuid', nullable: false, default: null }], fks: [], indexes: [], json: [] },
  ],
  stateMachines: [{ table: 'public.orders', column: 'status', values: ['open', 'closed'] }],
  jobs: [{ kind: 'order.close', file: 'apps/server/src/x.ts', line: 3 }],
});
const render = (snap = snapshot()) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-tables-'));
  const files = renderTables(snap, out);
  return { out, files, read: (f) => fs.readFileSync(path.join(out, f), 'utf8') };
};

test('a FK renders as a link to the referenced table page', () => {
  const { read, files } = render();
  const page = files.find((f) => f.endsWith('orders.mdx'));
  assert.ok(page, files.join(','));
  assert.match(read(page), /\[public\.customers\]\(\.\/customers\.mdx\)/);
});

test('a unique index is marked unique, a plain one is not', () => {
  const { read, files } = render();
  const text = read(files.find((f) => f.endsWith('orders.mdx')));
  assert.match(text, /\| orders_pkey \| yes \|/);
  assert.match(text, /\| orders_customer_idx \| no \|/);
});

test('a jsonb column is listed under JSON columns', () => {
  const { read, files } = render();
  const text = read(files.find((f) => f.endsWith('orders.mdx')));
  const section = text.split('## JSON columns')[1] ?? '';
  assert.match(section, /`extra`/);
  const customers = read(files.find((f) => f.endsWith('customers.mdx')));
  assert.doesNotMatch(customers, /## JSON columns/);
});

test('render is deterministic: same input, same bytes, whatever the input order', () => {
  const a = render();
  const shuffled = snapshot();
  shuffled.tables.reverse();
  const b = render(shuffled);
  assert.deepEqual(a.files, b.files);
  for (const f of a.files) assert.equal(a.read(f), b.read(f), f);
});

test('every table page and the ER pages carry a Review tag; a module gets one erDiagram page', () => {
  const { read, files } = render();
  for (const f of files.filter((x) => !x.endsWith('index.mdx') && !x.includes('-er') && x.split('/').length > 2)) assert.match(read(f), /<Review id="table:public\.[a-z_]+" \/>/, f);
  const er = files.find((f) => f.endsWith('sales-er.mdx'));
  assert.ok(er, files.join(','));
  assert.match(read(er), /erDiagram/);
  assert.match(read(er), /orders }o--\|\| customers/);
});

test('output stays inside the out dir and uses only the platform schema (no unsafe names)', () => {
  const snap = snapshot();
  snap.tables[0].name = '../evil';
  assert.throws(() => render(snap), /unsafe/);
});
