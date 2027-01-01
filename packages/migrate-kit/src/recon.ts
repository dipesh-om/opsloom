import { closeSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { ControlError, type Control, type ReconRow } from './control.ts';
import { validateChecks, type Check, type Step } from './step.ts';

// Reconciliation: after a load, each step's checks compare two numbers (counts, orphans, sums). A failed check that is set to `stop` stops
// the run. What comes out is counts, ids and codes: a check's own error text is never kept, and a report never holds a row's values.

export class ReconError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReconError';
  }
}

export interface CheckOutcome {
  ok: boolean;
  /** the checks that failed and were set to stop the run (the run is `stopped` when this is not empty) */
  stopped: Check[];
}

export interface StepSummary {
  id: string;
  rows: number;
  /** how many aliases (folded ids) the step has stored: a count, never an id */
  aliases: number;
  /** open quarantine entries of this run by code */
  quarantined: Record<string, number>;
  checks: { ok: number; failed: number };
  seconds: number;
}

export interface RunSummary {
  runId: string;
  status: string;
  steps: StepSummary[];
}

function stepsOf(steps: unknown): Step[] {
  if (!Array.isArray(steps)) throw new ControlError('steps must be a list');
  const seen = new Set<string>();
  for (const s of steps as Step[]) {
    if (typeof s !== 'object' || s === null || typeof s.id !== 'string') throw new ControlError('a step needs an id');
    if (seen.has(s.id)) throw new ControlError(`step ${s.id} appears twice`);
    seen.add(s.id);
  }
  return steps as Step[];
}

/** One measurement: a whole number from 0 up for counts and orphans, any finite number for sums and queries. Anything else is "could not be measured". */
async function measure(fn: Check['actual'], kind: Check['kind'], ctx: { runId: string; stepId: string }): Promise<number | undefined> {
  try {
    const v: unknown = await fn(ctx);
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER) return undefined; // past 2^53 - 1 the digits are not exact, so two different totals could read equal
    if ((kind === 'count' || kind === 'fk') && (!Number.isSafeInteger(v) || v < 0)) return undefined;
    return v;
  } catch {
    return undefined; // the reason may hold a query or a row: it is not kept
  }
}

const text = (n: number | undefined): string => (n === undefined ? 'n/a' : String(n));

/** Runs a step's pre-checks (before its first write): true when every one agrees. Nothing is stored; one that throws or cannot be measured fails. */
export async function preChecksPass(step: Step, runId: string, mode?: 'full' | 'delta'): Promise<boolean> {
  const list = step.preChecks ?? [];
  validateChecks(list);
  let ok = true;
  for (const c of list) {
    const ctx = { runId, stepId: step.id, ...(mode === undefined ? {} : { mode }) };
    const expected = await measure(c.expected, c.kind, ctx);
    const actual = await measure(c.actual, c.kind, ctx);
    if (expected === undefined || actual === undefined || Math.abs(actual - expected) > (c.tolerance ?? 0)) ok = false;
  }
  return ok;
}

/**
 * Measures every check of the steps, stores the results in `mig.recon` and, if a check that has `stop: true` failed, ends the run as
 * `stopped`. Only a running run is measured (checked first, and again when the results are written). Every check is measured even after one
 * has failed, so the report is complete. A check that throws or gives something that is not a fitting number fails, with `n/a`.
 */
export async function runChecks(control: Control, runId: string, stepsIn: Step[]): Promise<CheckOutcome> {
  const steps = stepsOf(stepsIn);
  for (const s of steps) validateChecks(s.checks);
  const run = await control.getRun(runId);
  if (run === undefined) throw new ControlError('no such run');
  if (run.status !== 'running') throw new ControlError('run is no longer running');
  const rows: ReconRow[] = [];
  const stopped: Check[] = [];
  for (const s of steps) {
    for (const c of s.checks) {
      const ctx = { runId, stepId: s.id };
      const expected = await measure(c.expected, c.kind, ctx);
      const actual = await measure(c.actual, c.kind, ctx);
      const ok = expected !== undefined && actual !== undefined && Math.abs(actual - expected) <= (c.tolerance ?? 0);
      rows.push({ stepId: s.id, checkId: c.id, expected: text(expected), actual: text(actual), ok });
      if (!ok && c.stop === true) stopped.push(c);
    }
  }
  await control.recordRecon(runId, rows);
  if (stopped.length > 0) await control.finishRun(runId, 'stopped');
  return { ok: rows.every((r) => r.ok), stopped };
}

/** Counts and codes per step, nothing else. */
export async function summary(control: Control, runId: string, stepsIn: Step[]): Promise<RunSummary> {
  const steps = stepsOf(stepsIn);
  const run = await control.getRun(runId);
  if (run === undefined) throw new ControlError('no such run');
  const progress = new Map((await control.runProgress(runId)).map((p) => [p.stepId, p]));
  const recon = await control.listRecon(runId);
  const aliases = await control.aliasCounts();
  const out: StepSummary[] = [];
  for (const s of steps) {
    const mine = recon.filter((r) => r.stepId === s.id);
    const q = await control.listQuarantine(s.id, { runId, limit: 1 });
    const p = progress.get(s.id);
    out.push({
      id: s.id,
      rows: p?.rowsDone ?? 0,
      aliases: aliases[s.id] ?? 0,
      quarantined: q.counts,
      checks: { ok: mine.filter((r) => r.ok).length, failed: mine.filter((r) => !r.ok).length },
      seconds: p?.seconds ?? 0,
    });
  }
  return { runId, status: run.status, steps: out };
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ENTITIES[c]!);
const REPORT_IDS = 100;

/**
 * The full report as one self-contained HTML file (no scripts, nothing fetched), failed checks first. It holds counts, ids and codes
 * only. It is written next to the run, readable by its owner only, and replaces an earlier file whole.
 */
export async function writeHtmlReport(control: Control, runId: string, stepsIn: Step[], path: string): Promise<void> {
  if (typeof path !== 'string' || path === '') throw new ReconError('a report needs a file path');
  const steps = stepsOf(stepsIn);
  const s = await summary(control, runId, steps);
  const recon = await control.listRecon(runId);
  const failed = recon.filter((r) => !r.ok);
  const passed = recon.filter((r) => r.ok);
  const checkRows = (list: ReconRow[], cls: string): string =>
    list.length === 0
      ? '<tr><td colspan="4">none</td></tr>'
      : list.map((r) => `<tr class="${cls}"><td>${esc(r.stepId)}</td><td>${esc(r.checkId)}</td><td>${esc(r.expected)}</td><td>${esc(r.actual)}</td></tr>`).join('\n');
  const stepRows = s.steps
    .map((x) => {
      const codes = Object.entries(x.quarantined).map(([code, n]) => `${esc(code)}: ${n}`).join(', ');
      return `<tr><td>${esc(x.id)}</td><td>${x.rows}</td><td>${x.aliases}</td><td>${x.checks.ok}</td><td>${x.checks.failed}</td><td>${x.seconds}</td><td>${codes || 'none'}</td></tr>`;
    })
    .join('\n');
  const idBlocks: string[] = [];
  for (const st of steps) {
    const q = await control.listQuarantine(st.id, { runId, limit: REPORT_IDS });
    if (q.ids.length === 0) continue;
    const items = q.ids.map((i) => `<li>${esc(i.legacyId)} (${esc(i.code)})</li>`).join('');
    idBlocks.push(`<h3>${esc(st.id)}</h3><ul>${items}</ul>${q.truncated ? `<p>Only the first ${REPORT_IDS} are listed.</p>` : ''}`);
  }
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Migration run ${esc(runId)}</title>
<style>body{font-family:sans-serif;margin:2em}table{border-collapse:collapse}td,th{border:1px solid #999;padding:.3em .6em;text-align:left}tr.fail td{background:#fdd}h3{margin-bottom:.2em}</style></head>
<body>
<h1>Migration run ${esc(runId)}</h1>
<p>Status: ${esc(s.status)}. Failed checks: ${failed.length}. Passing checks: ${passed.length}.</p>
<h2>Failed checks</h2>
<table><tr><th>Step</th><th>Check</th><th>Expected</th><th>Actual</th></tr>
${checkRows(failed, 'fail')}
</table>
<h2>Passing checks</h2>
<table><tr><th>Step</th><th>Check</th><th>Expected</th><th>Actual</th></tr>
${checkRows(passed, 'pass')}
</table>
<h2>Steps</h2>
<table><tr><th>Step</th><th>Rows</th><th>Aliases</th><th>Checks ok</th><th>Checks failed</th><th>Seconds</th><th>Quarantined (open)</th></tr>
${stepRows || '<tr><td colspan="7">none</td></tr>'}
</table>
<h2>Quarantined ids</h2>
${idBlocks.join('\n') || '<p>none</p>'}
</body></html>
`;
  const tmp = `${path}.${process.pid}.tmp`;
  let created = false;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    created = true; // only a file this call made is ever removed
    try {
      writeSync(fd, html);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
    throw new ReconError('cannot write the report to that path'); // no system text, no local paths
  }
}
