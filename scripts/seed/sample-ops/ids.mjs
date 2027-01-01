// Stable identity of the Sample Ops workspace and of every generated row (cleanup-2 plan, Task 7). Pure data, no I/O.
// A row id is the uuidv5 of `<table>|<key>`, so the same key always gives the same id at every scale.

import { createHash } from 'node:crypto';

// Same RFC 4122 v5 as scripts/seed/core/data.mjs, kept here so the e2e suites can import this file without loading the whole core seed.
function uuidv5(name, ns) {
  const h = createHash('sha1').update(Buffer.from(ns.replace(/-/g, ''), 'hex')).update(name).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export const SAMPLE_OPS = Object.freeze({
  slug: 'sample-ops',
  id: '5a3b0000-0000-4000-8000-000000000001',
  emailDomain: 'sample-ops.example.test',
  ns: '5a3b0000-0000-4000-8000-00000000ffff',
});

/** The id of row `key` of `table`. */
export const rowId = (table, key) => uuidv5(`${table}|${key}`, SAMPLE_OPS.ns);
