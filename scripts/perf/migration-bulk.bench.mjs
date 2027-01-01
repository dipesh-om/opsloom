#!/usr/bin/env node
// MIG1-T1/T2: throughput of the bulk rows route (`POST /v1/workspaces/:ws/migration/batches/:id/rows/bulk`) and, with --runs, of the
// bulk run adoption route (`.../runs/bulk`).
//
//   node scripts/perf/migration-bulk.bench.mjs --rows 50000
//   node scripts/perf/migration-bulk.bench.mjs --runs 20000      (rows are imported first, untimed; then the runs are adopted, timed)
//
// Signs in as the seeded user alice, creates a fresh workspace, module and table of synthetic columns, opens the migration window, mints
// a `migration:write` key, opens one rows batch and posts N synthetic rows in chunks of MIGRATION_BULK_MAX_ROWS (each with a legacy id).
// Prints the rows per second over all chunks. Local stacks only: PLATFORM_URL (or PORT) must be 127.0.0.1/localhost on an explicit
// port that is not a shared one (3001-3005 refused). Env: PLATFORM_URL or PORT, BUILDER_URL (the sign-in origin), SEED_PASSWORD (optional).
// The workspace is left behind on the scratch stack (it is named `bench-bulk-<time>`).

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { MIGRATION_BULK_MAX_ROWS, MIGRATION_BULK_RUNS_MAX_ITEMS } from '../../packages/types/src/migration.ts';
import { signInForToken } from '../lib/better-auth-token.mjs';
import { assertLocalUrl } from '../stress/lib/env.mjs';

const { values: args } = parseArgs({ options: { rows: { type: 'string' }, runs: { type: 'string' } } });
if (args.rows !== undefined && args.runs !== undefined) throw new Error('give --rows or --runs, not both');
const RUNS = args.runs !== undefined;
const N = Number(RUNS ? args.runs : (args.rows ?? '50000'));
if (!Number.isInteger(N) || N < 1) throw new Error(`--${RUNS ? 'runs' : 'rows'} must be a positive integer`);

const baseUrl = (process.env.PLATFORM_URL || (process.env.PORT ? `http://127.0.0.1:${process.env.PORT}` : '')).replace(/\/$/, '');
assertLocalUrl('PLATFORM_URL', baseUrl);
if (new URL(baseUrl).port === '3005') throw new Error('PLATFORM_URL port 3005 belongs to a shared stack; refusing');
const origin = process.env.BUILDER_URL;
if (!origin) throw new Error('BUILDER_URL (the sign-in origin of your stack) is required');

async function call(method, path, body, headers) {
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${parsed?.code ?? ''} ${parsed?.message ?? ''}`.trim());
  return parsed;
}

const token = await signInForToken(baseUrl, 'alice@example.com', process.env.SEED_PASSWORD || 'password123', { origin });
const asAlice = { authorization: `Bearer ${token}` };
const stamp = Date.now().toString(36);

const ws = (await call('POST', '/v1/workspaces', { name: `bench-bulk-${stamp}` }, asAlice)).id;
const moduleId = (await call('POST', `/v1/workspaces/${ws}/modules`, { key: `bench_${stamp}`, name: 'bench' }, asAlice)).id;
const tableId = (await call('POST', `/v1/modules/${moduleId}/tables`, { key: `bulk_${stamp}`, name: 'bulk' }, asAlice)).id;
const choices = { choices: ['a', 'b', 'c'].map((v) => ({ value: v, label: v.toUpperCase() })) };
for (const col of [
  { key: 'name', label: 'name', type: 'text', required: true },
  { key: 'tier', label: 'tier', type: 'single_select', options: choices },
  { key: 'qty', label: 'qty', type: 'number' },
  { key: 'due', label: 'due', type: 'date' },
  { key: 'done', label: 'done', type: 'checkbox' },
  { key: 'note', label: 'note', type: 'long_text' },
]) {
  await call('POST', `/v1/tables/${tableId}/columns`, col, asAlice);
}
await call('POST', `/v1/workspaces/${ws}/migration/window`, { hours: 2 }, asAlice);
const key = (await call('POST', `/v1/workspaces/${ws}/api-keys`, { name: 'bench-import', scopes: ['migration:write'] }, asAlice)).key;
const asKey = { authorization: `Bearer ${key}` };
const root = `/v1/workspaces/${ws}/migration/batches`;
const batchId = (await call('POST', root, { key: `bench-${stamp}`, kind: 'rows', tableId, source: 'bench-synth' }, asKey)).id;

const row = (i) => ({
  id: randomUUID(),
  values: { name: `item-${i}`, tier: ['a', 'b', 'c'][i % 3], qty: i % 1000, due: `2024-0${(i % 9) + 1}-1${i % 10}`, done: i % 5 === 0, note: `synthetic note ${i}` },
  legacy: { source: 'bench-synth', id: `SYN-${i}` },
});

/** Posts `n` synthetic rows in chunks of the route's maximum; returns the ids, the totals and the seconds spent. */
async function importRows(n, quiet) {
  const totals = { inserted: 0, updated: 0, unchanged: 0, refused: 0 };
  const ids = [];
  const started = performance.now();
  for (let from = 0; from < n; from += MIGRATION_BULK_MAX_ROWS) {
    const size = Math.min(MIGRATION_BULK_MAX_ROWS, n - from);
    const rows = Array.from({ length: size }, (_, j) => row(from + j));
    ids.push(...rows.map((r) => r.id));
    const t0 = performance.now();
    const r = await call('POST', `${root}/${batchId}/rows/bulk`, { rows }, asKey);
    const ms = performance.now() - t0;
    for (const k of Object.keys(totals)) totals[k] += r[k];
    if (!quiet) console.log(`chunk ${from / MIGRATION_BULK_MAX_ROWS + 1}: ${size} rows in ${(ms / 1000).toFixed(2)} s (${Math.round(size / (ms / 1000))} rows/s)`);
  }
  return { ids, totals, secs: (performance.now() - started) / 1000 };
}

if (!RUNS) {
  const { totals, secs } = await importRows(N, false);
  console.log(`total: ${N} rows in ${secs.toFixed(1)} s = ${Math.round(N / secs)} rows/s; ${JSON.stringify(totals)}`);
  if (totals.inserted !== N) process.exitCode = 1;
} else {
  // a published workflow bound to the table (the binding makes the status column), then rows, then the timed adoption; runs are spread over its states
  const binding = await call('POST', `/v1/tables/${tableId}/workflows`, { workflowKey: `bench_${stamp}`, workflowName: 'bench flow', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' }, asAlice);
  const wf = { id: binding.workflowId };
  const versionId = (await call('GET', `/v1/workflows/${wf.id}`, undefined, asAlice)).draftVersionId;
  const states = (await call('GET', `/v1/workflow-versions/${versionId}`, undefined, asAlice)).states.filter((x) => x.kind !== 'error');
  if (states.length === 0) throw new Error('the new workflow has no state to adopt runs into');
  await call('POST', `/v1/workflow-versions/${versionId}/publish`, undefined, asAlice);
  const { ids } = await importRows(N, true);
  const runsBatch = (await call('POST', root, { key: `bench-runs-${stamp}`, kind: 'runs', tableId, source: 'bench-synth' }, asKey)).id;
  const startedAt = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const totals = { adopted: 0, unchanged: 0, refused: 0 };
  const started = performance.now();
  for (let from = 0; from < N; from += MIGRATION_BULK_RUNS_MAX_ITEMS) {
    const chunk = ids.slice(from, from + MIGRATION_BULK_RUNS_MAX_ITEMS);
    const items = chunk.map((rowId, j) => ({ workflowId: wf.id, rowId, stateKey: states[(from + j) % states.length].key, startedAt }));
    const t0 = performance.now();
    const r = await call('POST', `${root}/${runsBatch}/runs/bulk`, { items }, asKey);
    const ms = performance.now() - t0;
    for (const k of Object.keys(totals)) totals[k] += r[k];
    console.log(`chunk ${from / MIGRATION_BULK_RUNS_MAX_ITEMS + 1}: ${chunk.length} runs in ${(ms / 1000).toFixed(2)} s (${Math.round(chunk.length / (ms / 1000))} runs/s)`);
  }
  const secs = (performance.now() - started) / 1000;
  console.log(`total: ${N} runs in ${secs.toFixed(1)} s = ${Math.round(N / secs)} runs/s; ${JSON.stringify(totals)}`);
  if (totals.adopted !== N) process.exitCode = 1;
}
