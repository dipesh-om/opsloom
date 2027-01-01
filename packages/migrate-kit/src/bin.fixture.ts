// Run by bin.test.ts in a child process: `migrate run` through the real `main` and the real exit path, with fakes for the parts that need a
// network, a failing stop-check, and (when LEAK is set) a timer that stays referenced, like a driver handle that did not close. All data is fictional.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBin } from './bin.ts';
import { main, type CliDeps } from './cli.ts';
import { memoryControl } from './control.ts';
import { fakeSource, fakeTarget } from './run.testkit.ts';
import { defineStep, type Step } from './step.ts';

const WS = '0b1d2c3e-1111-4222-8333-444455556666';
const TABLE = '0b1d2c3e-1111-4222-8333-444455557777';
const dir = mkdtempSync(join(tmpdir(), 'migkit-bin-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const cfg = join(dir, 'migrate.json');
writeFileSync(cfg, JSON.stringify({ target: { url: 'https://staging.example.test', apiKeyEnv: 'MIG_KEY', workspaceId: WS, tables: { customers: TABLE } }, sources: { legacy: { kind: 'postgres', urlEnv: 'MIG_LEGACY_URL' } }, control: { urlEnv: 'MIG_CONTROL_URL' }, steps: './steps.ts', concurrency: 2 }));

const rows = [1, 2, 3].map((id) => ({ id, name: `Person ${id} Test`, updated_at: `2026-03-10 10:0${id}:00+00` }));
const query = { table: 'customer', columns: ['id', 'name', 'updated_at'], id: 'id', updatedAt: 'updated_at' };
const never = { id: 'never_agrees', kind: 'count' as const, expected: async () => 1, actual: async () => 2, stop: true };
const step = defineStep({ id: 'customers', source: { source: 'legacy', sql: 'x' }, query, transform: (r: Record<string, unknown>) => ({ rows: [{ name: r.name }] }), target: { table: 'customers', legacyKey: 'id' }, checks: [never] }) as Step;
const control = memoryControl();
const deps: CliDeps = {
  env: { MIG_KEY: 'placeholder-api-key-4711', MIG_LEGACY_URL: 'postgres://u:placeholder@legacy.test/db', MIG_CONTROL_URL: 'postgres://u:placeholder@ctl.test/db', MIG_HASH_KEY: 'ab'.repeat(32) },
  openTarget: async () => fakeTarget(),
  connectControl: async () => ({ control, init: async () => undefined, close: async () => undefined }),
  openSource: async () => {
    if (process.env.LEAK === 'close') return { ...fakeSource(rows), close: () => new Promise<void>(() => undefined) }; // a close that never answers
    return fakeSource(rows);
  },
  loadSteps: async () => [step],
};
if (process.env.LEAK === 'timer') setInterval(() => undefined, 1_000); // never cleared: node cannot leave on its own

const code = await runBin(['run', '--config', cfg, '--mode', 'full'], {
  main: (argv) => main(argv, undefined, deps),
  graceMs: 300,
});
void code;
