import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { FormSummaryDTO, ModuleDTO } from '@wb/types';
import { apiAs, WORKSPACE } from './api.ts';
import { cleanupWarning } from './cleanup-errors.ts';
import { fixtureModuleKey, isRunFixtureKey, isStaleFixtureKey } from './fixture-keys.ts';
import { ledgerName, otherRunLedgers, parseLedger, partitionStale, removeLines, type LedgerLine } from './ledger.ts';

// Fixture hygiene for the shared e2e workspace. This database is shared by several worktrees and developers, so
// cleanup only ever touches what it can prove is its own or abandoned:
//  - every fixture module key is `e2e_<epochSec>_<runId>_<rand>` (fixture-keys.ts); the run id is set by global set-up
//    in `WB_E2E_RUN_ID` (workers inherit it);
//  - each test archives its own tables (archived tables leave search and the module list; Track B's global search has a
//    5 s budget, so piled-up fixtures would push new ones out);
//  - global set-up removes only modules older than 2 h (a crashed run); global tear-down removes only this run's.
// Staleness is judged from the epoch in the key, which the creating machine's clock wrote: it assumes the machines that
// share this database have roughly synchronised clocks (a skew far below the 2 h threshold is harmless).
// Workspaces: access-fixtures.ts creates 'E2E access …' workspaces; the platform has no workspace delete or archive
// endpoint (apps/server workspaces.controller: create, get, update, transfer-ownership, quotas), so there is nothing
// to sweep: they stay (recognisable by the name prefix) and are cleared with the e2e database.
// Removing = archive its forms, archive and purge the tables (items before vendors: `vendors` is the link target), delete the module.
// Failures are logged. Known limit: a table whose workflow started a run cannot be purged (cleanup-errors.ts), so it and its module stay;
// that is said once per process, not on every sweep.

const root = path.resolve(__dirname, '../../..');
const ledgerDir = path.join(root, '.test-results/e2e-fixtures');

const RUN_ID_RE = /^[0-9a-f]{8}$/;

/** Global set-up only: a fresh run id, always (a stale value inherited from the shell must not be reused). */
export function initRunId(): string {
  return (process.env.WB_E2E_RUN_ID = randomBytes(4).toString('hex'));
}

/** The id of this Playwright run (set by `initRunId` in global set-up; the workers inherit it). */
export function runId(): string {
  const id = process.env.WB_E2E_RUN_ID;
  return id && RUN_ID_RE.test(id) ? id : initRunId();
}

export function newFixtureModuleKey(): string {
  return fixtureModuleKey(runId(), randomBytes(3).toString('hex'));
}

const ledgerFile = () => path.join(ledgerDir, ledgerName(runId()));

/** Table ids made by this process's fixtures and not yet archived. */
const made: string[] = [];

/**
 * Records a fixture module and its tables (purge order: link sources first) so this run's tear-down can remove them,
 * and remembers the tables for the test's own `archiveFixtures`.
 */
export function trackFixture(moduleId: string, moduleKey: string, tableIds: string[]): void {
  made.push(...tableIds);
  mkdirSync(ledgerDir, { recursive: true });
  appendFileSync(ledgerFile(), `${JSON.stringify({ moduleId, moduleKey, tableIds })}\n`);
}

function warn(what: string, err: unknown): void {
  console.warn(`e2e cleanup: ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
}

/** Archives the tables this process created (call from `test.afterEach`). */
export async function archiveFixtures(): Promise<void> {
  const api = await apiAs('alice');
  const ids = made.splice(0);
  await Promise.all(ids.map((id) => api.post(`/v1/tables/${id}/archive`).catch((err) => warn(`archive table ${id}`, err))));
}

const said = new Set<string>();
const warnOnce = (step: 'purge' | 'delete-module', what: string, err: unknown): void => {
  const msg = cleanupWarning(step, err, said);
  if (msg) console.warn(`e2e cleanup: ${what}: ${msg}`);
};

async function removeModule(moduleId: string, tableIds: string[]): Promise<void> {
  const api = await apiAs('alice');
  // Forms of these tables (they are workspace-level, so the table purge does not take them): archived, there is no delete.
  if (tableIds.length) {
    const forms = await api.get<FormSummaryDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/forms`).catch((err) => (warn('list forms', err), [] as FormSummaryDTO[]));
    for (const f of forms.filter((x) => x.tableId && tableIds.includes(x.tableId) && !x.archivedAt)) {
      await api.post(`/v1/forms/${f.id}/archive`).catch((err) => warn(`archive form ${f.id}`, err));
    }
  }
  for (const id of tableIds) {
    await api.post(`/v1/tables/${id}/archive`).catch((err) => warn(`archive table ${id}`, err));
    await api.post(`/v1/tables/${id}/purge`).catch((err) => warnOnce('purge', `table ${id}`, err));
  }
  await api.del(`/v1/modules/${moduleId}`).catch((err) => warnOnce('delete-module', `module ${moduleId}`, err));
}

function readLedger(file: string): LedgerLine[] {
  return parseLedger(readFileSync(file, 'utf8'), (err) => warn(`read ledger line of ${path.basename(file)}`, err));
}

/** The module fixtures live in the demo/core workspace; a Sample Ops stack (E2E_WORLD=sample-ops) has neither, and its specs make no module fixtures. */
const hasFixtureWorkspace = (): boolean => process.env.E2E_WORLD !== 'sample-ops';

/**
 * Removes modules of earlier runs that are older than the threshold. Two sources: other runs' ledgers (they know the
 * table ids of tables that were already archived, which the module list no longer shows, so those can be purged and the
 * module deleted) and live modules in the module list (a crash before the ledger line was written).
 */
export async function removeStaleFixtures(now: number = Date.now()): Promise<void> {
  if (existsSync(ledgerDir)) {
    for (const name of otherRunLedgers(readdirSync(ledgerDir), runId())) {
      const file = path.join(ledgerDir, name);
      const { stale, kept } = partitionStale(readLedger(file), now);
      await removeLines(stale, (l) => removeModule(l.moduleId, l.tableIds), (l, err) => warn(`remove module ${l.moduleId}`, err));
      if (kept.length === 0) rmSync(file, { force: true });
    }
  }
  if (!hasFixtureWorkspace()) return;
  const api = await apiAs('alice');
  const modules = await api.get<ModuleDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/modules`);
  for (const m of modules.filter((x) => isStaleFixtureKey(x.key, now))) {
    // live tables in reverse creation order: items (created last) before vendors
    await removeModule(m.id, m.tables.map((t) => t.id).reverse());
  }
}

/** Removes what this run made, from the run's ledger; then the ledger. One bad line does not stop the rest. */
export async function removeRunFixtures(): Promise<void> {
  const file = ledgerFile();
  if (existsSync(file)) {
    await removeLines(readLedger(file), (l) => removeModule(l.moduleId, l.tableIds), (l, err) => warn(`remove module ${l.moduleId}`, err));
    rmSync(file, { force: true });
  }
  // anything of this run that never reached the ledger (a crash mid-fixture) but is still listed
  if (!hasFixtureWorkspace()) return;
  const api = await apiAs('alice');
  const modules = await api.get<ModuleDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/modules`);
  for (const m of modules.filter((x) => isRunFixtureKey(x.key, runId()))) await removeModule(m.id, m.tables.map((t) => t.id).reverse());
}
