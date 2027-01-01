// Plan, a second person's approval and apply of the Sample Ops package against a stack (cleanup-2 plan, Task 8), through the same config API
// that `wb plan` and `wb apply` call, with the request `wb` builds (the package files without `environments/` and `tests/access/`, and the
// resolved `local` environment). It is not `wb` itself because `wb` signs in with an API key and the server refuses a key any change that grants
// (`principal_cannot_grant`), which the package's table access files do. The package is copied to a temporary directory first; the checked-in
// package is not touched.

import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';

/** How often a running plan is polled (the debt seed's pace; 0.5 s starved the plan's own job on a small stack) and how long it is waited for (the CLI's `waitPlan`). */
const POLL_MS = 2500;
const PLAN_DEADLINE_MS = 30 * 60_000;

/**
 * A person's access token: a fixed string (cannot be renewed) or a provider `() => Promise<string>` that signs in again.
 * An access token lasts 15 minutes and a large package's plan, approval and deploy can outlast it (#965).
 */
function session(source) {
  let token = typeof source === 'string' ? source : null;
  return {
    get: async () => (token ??= await source()),
    /** @returns {Promise<boolean>} whether a new token was got */
    renew: async () => {
      if (typeof source === 'string') return false;
      token = await source();
      return true;
    },
  };
}

/** One call as a person; a 401 signs that person in again (when they can) and retries once. */
async function call(fetch, method, url, who, body) {
  const send = async () =>
    fetch(url, {
      method,
      headers: { authorization: `Bearer ${await who.get()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await send();
  if (res.status === 401 && (await who.renew())) res = await send();
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} answered ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** What a failed wb run says: the blocking findings of a plan (code and object, as `wb plan` prints them), else the start of the output. */
function why(stdout) {
  try {
    const out = JSON.parse(stdout);
    const blocks = (out.plan?.findings ?? []).filter((f) => f.verdict === 'blocks');
    if (blocks.length) return `blocked by ${blocks.slice(0, 12).map((f) => `${f.code} at ${f.objectId}`).join('; ')}${blocks.length > 12 ? ` (+${blocks.length - 12} more)` : ''}`;
    if (out.error?.message) return String(out.error.message).slice(0, 400);
  } catch {
    /* not JSON */
  }
  return stdout.slice(0, 600);
}

/**
 * Pauses every schedule invoker in the copy. The CLI keeps environment files local and the server gates schedules by the environment files in the
 * request, so for any environment but production a package with an enabled schedule is refused (`schedule_environment_unknown`). A seeded T1
 * workspace should not run schedules anyway: no stray digest jobs while a test runs.
 */
export function pauseSchedules(dir) {
  const wfDir = join(dir, 'workflows');
  if (!existsSync(wfDir)) return;
  for (const k of readdirSync(wfDir)) {
    const f = join(wfDir, k, 'workflow.yaml');
    if (!existsSync(f)) continue;
    const text = readFileSync(f, 'utf8');
    const next = text.replace(/(\n {4}enabled: )true(\n {4}key: [^\n]+\n {4}kind: schedule\b)/g, '$1false$2');
    if (next !== text) writeFileSync(f, next);
  }
}

/**
 * The server applies no table description (the builder keeps none: `table_description`), so the temporary copy drops the top-level
 * `description:` line of each table file. The checked-in package keeps them for readers.
 */
export function stripTableDescriptions(dir) {
  const tDir = join(dir, 'tables');
  if (!existsSync(tDir)) return;
  for (const k of readdirSync(tDir)) {
    const f = join(tDir, k, 'table.yaml');
    if (!existsSync(f)) continue;
    const text = readFileSync(f, 'utf8');
    const next = text.replace(/^description: .*\n/m, '');
    if (next !== text) writeFileSync(f, next);
  }
}

/**
 * The server takes a new rule only from today on (`rule_effective_date_past`: a rule version may not start in the past), and a package file carries a
 * fixed date. The copy starts each rule on the UTC build day. The workspace is in UTC during the apply (`useUtcTimezone`), so that day is today for the server's date check and in force for the calculated column of the second pass.
 */
export function startRulesToday(dir, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const rDir = join(dir, 'rules');
  if (!existsSync(rDir)) return;
  for (const k of readdirSync(rDir)) {
    const f = join(rDir, k, 'rule.yaml');
    if (!existsSync(f)) continue;
    const text = readFileSync(f, 'utf8');
    const next = text.replace(/^effectiveFrom: .*$/m, `effectiveFrom: "${today}"`);
    if (next !== text) writeFileSync(f, next);
  }
}

/**
 * The apply runs with the workspace in UTC (`runSampleOps` sets it, and restores Asia/Kolkata after): the server checks a new rule's date against the
 * workspace's day (`rule_effective_date_past`) but resolves "in force" for a calculated column against the UTC day, so in a Kolkata workspace no date
 * satisfies both between 18:30 and 24:00 UTC. The copy's settings file therefore does not switch the timezone either.
 */
export function useUtcTimezone(dir) {
  const f = join(dir, 'workspace', 'settings.yaml');
  if (!existsSync(f)) return;
  const text = readFileSync(f, 'utf8');
  const next = text.replace(/^timezone: .*$/m, 'timezone: UTC');
  if (next !== text) writeFileSync(f, next);
}

/**
 * The apply makes changes in key order, not file order, so a calculated column can come before an input column of its own table (`invalid_calc`:
 * `labour_cost` before `labour_hours`). The first pass leaves the calculated columns out; the second adds them. Returns the function that puts them back.
 */
export function holdBackCalcColumns(dir) {
  const held = [];
  const tDir = join(dir, 'tables');
  for (const k of existsSync(tDir) ? readdirSync(tDir) : []) {
    const f = join(tDir, k, 'table.yaml');
    if (!existsSync(f)) continue;
    const text = readFileSync(f, 'utf8');
    const doc = parse(text);
    if (!Array.isArray(doc.columns) || !doc.columns.some((c) => c.calc)) continue;
    held.push([f, text]);
    doc.columns = doc.columns.filter((c) => !c.calc);
    writeFileSync(f, stringify(doc));
  }
  return () => {
    for (const [f, text] of held) writeFileSync(f, text);
  };
}

/**
 * A report names columns, calculated ones among them (`unresolved_ref` while those are held back), so the first pass leaves the reports out too.
 */
export function holdBackReports(dir) {
  const rDir = join(dir, 'reports');
  const held = (existsSync(rDir) ? readdirSync(rDir) : []).map((f) => [join(rDir, f), readFileSync(join(rDir, f), 'utf8')]);
  for (const [f] of held) rmSync(f);
  return () => {
    for (const [f, text] of held) writeFileSync(f, text);
  };
}

/**
 * A sample whose actor names an id is refused by the server (`workflow_sample_actor_id`: the export cannot write an id back), and the package's
 * four-eyes sample does just that to stand for two different people. The copy drops such a sample; the rule it shows is still in the workflow.
 */
export function dropActorIdSamples(dir) {
  const wfDir = join(dir, 'workflows');
  if (!existsSync(wfDir)) return;
  for (const k of readdirSync(wfDir)) {
    const sDir = join(wfDir, k, 'samples');
    if (!existsSync(sDir)) continue;
    for (const f of readdirSync(sDir)) {
      const file = join(sDir, f);
      if (/^actor:\n(?:[ ]{2}.*\n)*?[ ]{2}id: /m.test(readFileSync(file, 'utf8'))) rmSync(file);
    }
  }
}

/**
 * A view that filters, sorts or groups on a status column cannot be applied in the same plan that makes the column (`column_status_used_before_binding`:
 * the workflow's binding makes it after the views). The first pass leaves those views out; the second adds them. Returns the function that puts them back.
 */
export function holdBackStatusViews(dir) {
  const held = [];
  const tDir = join(dir, 'tables');
  for (const t of existsSync(tDir) ? readdirSync(tDir) : []) {
    const vDir = join(tDir, t, 'views');
    for (const f of existsSync(vDir) ? readdirSync(vDir) : []) {
      const file = join(vDir, f);
      const text = readFileSync(file, 'utf8');
      if (/^\s*(?:- )?(?:column|groupBy): status\s*$/m.test(text) || /^groupBy: status$/m.test(text)) {
        held.push([file, text]);
        rmSync(file);
      }
    }
  }
  return () => {
    for (const [file, text] of held) writeFileSync(file, text);
  };
}

/**
 * A related view of a table that follows a status column (a `step` source, or a link view grouped by `status`) names the column before the
 * workflow's binding makes it (`column_status_used_before_binding`). The first pass leaves those entries out of `settings.relatedViews`; the
 * second puts them back. Returns the function that restores the files.
 */
export function holdBackRelatedViews(dir) {
  const held = [];
  const heldKeys = new Set();
  const tDir = join(dir, 'tables');
  for (const t of existsSync(tDir) ? readdirSync(tDir) : []) {
    const file = join(tDir, t, 'table.yaml');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (!/^ {2}relatedViews:/m.test(text)) continue;
    const doc = parse(text);
    const views = doc.settings?.relatedViews ?? [];
    const follows = (v) => v.source?.kind === 'step' || v.source?.groupBy === 'status' || (v.columns ?? []).includes('status') || (v.filters ?? []).some((f) => f.column === 'status');
    if (!views.some(follows)) continue;
    held.push([file, text]);
    const kept = views.filter((v) => !follows(v));
    if (kept.length) doc.settings.relatedViews = kept;
    else {
      delete doc.settings.relatedViews;
      if (!Object.keys(doc.settings).length) delete doc.settings;
    }
    writeFileSync(file, stringify(doc));
    for (const v of views.filter(follows)) heldKeys.add(v.key);
  }
  return Object.assign(() => {
    for (const [file, text] of held) writeFileSync(file, text);
  }, { heldKeys });
}

/**
 * The form applier publishes while the plan applies, but the table applier writes `settings.relatedViews` only in its deferred last step, so a form panel
 * that reads a held view fails the form's own check until the view exists. Those panels wait for a third pass. Returns the function that restores the files.
 */
export function holdBackViewPanels(dir, heldKeys) {
  const held = [];
  // A form panel that reads a held view fails the form's own check (the view is not there yet): leave that panel out too.
  const fDir = join(dir, 'forms');
  for (const f of heldKeys.size && existsSync(fDir) ? readdirSync(fDir) : []) {
    const file = join(fDir, f);
    const text = readFileSync(file, 'utf8');
    const doc = parse(text);
    let changed = false;
    for (const sec of doc.sections ?? []) {
      const kept = (sec.fields ?? []).filter((x) => !(x.type === 'panel' && x.rules?.source?.kind === 'view' && heldKeys.has(x.rules.source.view)));
      if (kept.length !== (sec.fields ?? []).length) {
        sec.fields = kept;
        changed = true;
      }
    }
    if (!changed) continue;
    held.push([file, text]);
    writeFileSync(file, stringify(doc));
  }
  return () => {
    for (const [file, text] of held) writeFileSync(file, text);
  };
}

/**
 * Views and related views that name a calculated column cannot be applied in the pass that holds the calculated columns back (`unresolved_ref`).
 * The first pass drops those column, sort, filter and group-by entries (and the record layout's fields); the second puts the files back. Runs before every other hold, so its
 * restore (called last) writes the original text. Returns the function that restores the files.
 */
export function holdBackCalcRefs(dir, { lateRelatedViews = false } = {}) {
  const tDir = join(dir, 'tables');
  const tables = existsSync(tDir) ? readdirSync(tDir).filter((t) => existsSync(join(tDir, t, 'table.yaml'))) : [];
  const calc = new Map(tables.map((t) => [t, new Set((parse(readFileSync(join(tDir, t, 'table.yaml'), 'utf8')).columns ?? []).filter((c) => c.calc).map((c) => c.key))]));
  const held = [];
  const save = (file, text, next) => {
    if (next === text) return;
    held.push([file, text]);
    writeFileSync(file, next);
  };
  for (const t of tables) {
    const keys = calc.get(t);
    const vDir = join(tDir, t, 'views');
    for (const f of keys.size && existsSync(vDir) ? readdirSync(vDir) : []) {
      const file = join(vDir, f);
      const text = readFileSync(file, 'utf8');
      const v = parse(text);
      if (Array.isArray(v.columns)) v.columns = v.columns.filter((c) => !keys.has(c.key));
      if (Array.isArray(v.sorts)) v.sorts = v.sorts.filter((x) => !keys.has(x.column));
      if (Array.isArray(v.filters)) v.filters = v.filters.filter((x) => !keys.has(x.column));
      if (keys.has(v.groupBy)) v.groupBy = null;
      save(file, text, stringify(v));
    }
    const file = join(tDir, t, 'table.yaml');
    const text = readFileSync(file, 'utf8');
    const doc = parse(text);
    let changed = false;
    // the record layout names fields too: a calculated column held back is not there to be named (`unresolved_ref`), so its entries wait for the
    // second pass, and a section left with no field goes with them
    const layout = doc.settings?.recordLayout;
    if (keys.size && Array.isArray(layout?.sections)) {
      for (const s of layout.sections) {
        const kept = (s.fields ?? []).filter((f) => !keys.has(f));
        if (kept.length !== (s.fields ?? []).length) {
          s.fields = kept;
          changed = true;
        }
      }
      layout.sections = layout.sections.filter((s) => (s.fields ?? []).length);
    }
    // (lateRelatedViews) a related view is checked against the saver's access to the other table, which that check cannot see in the apply that creates it:
    // every related view waits for the third pass
    if (lateRelatedViews && doc.settings?.relatedViews?.length) {
      delete doc.settings.relatedViews;
      if (!Object.keys(doc.settings).length) delete doc.settings;
      save(file, text, stringify(doc));
      continue;
    }
    for (const rv of doc.settings?.relatedViews ?? []) {
      const other = calc.get(String(rv.source?.linkColumn ?? '').split('.')[0]);
      if (!other?.size || !Array.isArray(rv.columns)) continue;
      const kept = rv.columns.filter((c) => !other.has(c));
      if (kept.length !== rv.columns.length) {
        rv.columns = kept.length ? kept : undefined;
        if (!kept.length) delete rv.columns;
        changed = true;
      }
    }
    if (changed) save(file, text, stringify(doc));
  }
  return () => {
    for (const [file, text] of held.reverse()) writeFileSync(file, text);
  };
}

/** The files `wb` sends: the package without the local-only directories and the readme. */
function packageFiles(dir, base = dir, out = {}) {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) {
      packageFiles(full, base, out);
      continue;
    }
    const rel = full.slice(base.length + 1);
    if (rel.startsWith('environments/') || rel.startsWith('tests/access/') || rel === 'README.md') continue;
    out[rel] = readFileSync(full, 'utf8');
  }
  return out;
}

/** The file an environment schedule entry (`workflow:<wf>.<invoker>`, `inflow:<key>`, `report:<key>`) is about; none for a kind this does not know. */
function scheduleObjectFile(entry) {
  const m = /^\s*(workflow|inflow|report)\s*:\s*(\S+)\s*$/.exec(entry);
  if (!m) return undefined;
  if (m[1] === 'workflow') return `workflows/${m[2].split('.')[0]}/workflow.yaml`;
  if (m[1] === 'inflow') return `inflows/${m[2]}/sync.yaml`;
  return `reports/${m[2]}.yaml`;
}

/**
 * The server checks each entry of `environment.schedules.run` against the files of the same request (`unresolved_ref`), so a pass lists only the entries whose
 * object it carries. An entry is left out only when its file is in `all` (the package before any hold-back) and not in `files` (what this pass sends): it is
 * held back, and comes with the pass that brings its file back. An entry whose object the package never had stays, so the server can refuse it.
 */
export function schedulesCarried(run, all, files) {
  return run.filter((entry) => {
    const f = scheduleObjectFile(entry);
    return f === undefined || !(f in all) || f in files;
  });
}

/** The environment as `wb` resolves it (`packages/cli/src/env.ts`): values, schedules to run, allowed hosts and operation mocks. */
function resolvedEnv(dir, mocksUrl) {
  const e = parse(readFileSync(join(dir, 'environments/local.yaml'), 'utf8'));
  return {
    name: e.key,
    // a stack's mock server has its own port: the directory connector (not in `mocks:`, it makes real calls) is pointed at it
    values: { ...(e.values ?? {}), ...(mocksUrl ? { SITE_DIRECTORY_URL: mocksUrl.replace(/\/$/, '') } : {}) },
    schedules: { run: e.schedules ?? [] },
    allowedHosts: e.allowedHosts ?? null,
    mocks: e.mocks ? Object.fromEntries(e.mocks.map((m) => [m.operation, m.response])) : null,
  };
}

/**
 * `ownerToken` and `approverToken` are a token or a provider `() => Promise<string>` that signs that person in again: a call answered 401 asks the
 * provider for a new token and is retried once. `clock` is the time the plan deadline is read from.
 * @param {{dir: string, server: string, ws: string, ownerToken: string | (() => Promise<string>), approverToken: string | (() => Promise<string>), fetch?: typeof fetch, now?: () => Date, clock?: () => number, sleep?: (ms: number) => Promise<void>}} o
 * @returns {Promise<{planId: string, deploymentId: string}>}
 */
export async function applyPackage({ dir, server, ws, ownerToken: ownerSource, approverToken: approverSource, lateRelatedViews = false, update = false, mocksUrl = undefined, fetch = globalThis.fetch, now = () => new Date(), clock = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ownerToken = session(ownerSource);
  const approverToken = session(approverSource);
  const base = `${server.replace(/\/$/, '')}/v1/workspaces/${ws}/config`;
  const tmp = mkdtempSync(join(tmpdir(), 'sample-ops-'));
  try {
    cpSync(dir, tmp, { recursive: true });
    rmSync(join(tmp, 'e2e'), { recursive: true, force: true }); // the kit's own Playwright files are not config: a plan refuses them as unknown_file
    pauseSchedules(tmp);
    stripTableDescriptions(tmp);
    dropActorIdSamples(tmp);
    startRulesToday(tmp, now());
    useUtcTimezone(tmp);
    const environment = resolvedEnv(tmp, mocksUrl);
    const all = packageFiles(tmp);
    const pass = async (what) => {
      const files = packageFiles(tmp);
      const sent = { ...environment, schedules: { run: schedulesCarried(environment.schedules.run, all, files) } };
      const accepted = await call(fetch, 'POST', `${base}/plans`, ownerToken, { files, environment: sent, minPlatformVersion: parse(readFileSync(join(tmp, 'wb.yaml'), 'utf8')).minPlatformVersion || '0.0.0' });
      const planId = accepted.planId;
      let plan;
      const until = clock() + PLAN_DEADLINE_MS;
      for (;;) {
        plan = await call(fetch, 'GET', `${base}/plans/${planId}`, ownerToken);
        if (plan.status !== 'running') break;
        if (clock() + POLL_MS > until) throw new Error(`gave up waiting for the plan (${what}): still running after 30 minutes`);
        await sleep(POLL_MS);
      }
      // update: drift (an edit made outside a deploy, such as the timezone the seed sets) is accepted by the approver; every other block stops
      const accept = update ? ['drift'] : [];
      const blocking = (plan.findings ?? []).filter((f) => f.verdict === 'blocks' && !accept.includes(f.code));
      if (plan.status !== 'ready' || (plan.blocked && (!update || blocking.length > 0))) throw new Error(`plan (${what}) is ${plan.status}: ${why(JSON.stringify({ plan }))}`);
      await call(fetch, 'POST', `${base}/plans/${planId}/approve`, approverToken, accept.length ? { accept } : {});
      const applied = await call(fetch, 'POST', `${base}/deployments`, ownerToken, accept.length ? { planId, accept } : { planId });
      return { planId, deploymentId: applied.id };
    };
    // update: the workspace already holds every object the package names, so one plan carries the whole package
    if (update) return await pass('update');
    const restoreCalcRefs = holdBackCalcRefs(tmp, { lateRelatedViews });
    const restoreViews = holdBackStatusViews(tmp);
    const restoreRelated = holdBackRelatedViews(tmp);
    const restorePanels = holdBackViewPanels(tmp, restoreRelated.heldKeys);
    const restoreCalcs = holdBackCalcColumns(tmp);
    const restoreReports = holdBackReports(tmp);
    await pass('plain columns');
    restoreViews();
    restoreCalcs(); // reverse order: each hold saved the text the one before it left
    restoreRelated();
    restoreReports();
    if (!lateRelatedViews) restoreCalcRefs(); // last: it saved the original text
    await pass('views and the rest');
    // lateRelatedViews: views and related views naming a calculated column or another table wait for the third pass, when the access check (its own
    // transaction) can see the columns and tables the earlier passes made
    if (lateRelatedViews) restoreCalcRefs();
    restorePanels();
    return await pass('panels of the related views');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
