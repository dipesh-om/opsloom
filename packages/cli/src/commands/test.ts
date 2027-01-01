import { parsePackage } from '@wb/config-format';
import type { PackageModel, RuleFile } from '@wb/config-format';
import { runTests } from '@wb/functions';
import { createNodeFunctionHost } from '@wb/functions/node';
import { runRule, runRuleTests } from '@wb/logic';
import type { RuleSource, RuleVersionLike } from '@wb/logic';
import { ConfigSamplesRunDTOSchema } from '@wb/types';
import type { ConfigSamplesRunDTO } from '@wb/types';
import type { RuleDefinition } from '@wb/types';
import { statSync } from 'node:fs';
import { ConfigClient } from '../client.ts';
import { loadKey } from '../credentials.ts';
import { resolveEnv, serverOrigin } from '../env.ts';
import { readPackageDir } from '../fs-package.ts';
import type { Io } from '../io.ts';
import { CliError, clean, type ExitCode, type Out } from '../output.ts';

interface TestLine {
  name: string;
  ok: boolean;
  /** The first dot path where the output differs from the expectation (`''` is the root); a path, never a value. */
  diff?: string;
  /** The sandbox or rule error code of the run (a code, never its message). */
  errorCode?: string;
}
interface Group {
  key: string;
  results: TestLine[];
}
interface SampleLine {
  name: string;
  transition: string;
  outcome: string;
  ok: boolean;
  /** `restricted` (a key may not read the sample's row snapshot, so it was not run): reported, not a failure unless `--strict`. */
  warning: boolean;
  stages: { stage: string; expected: string | null; actual: string; keys: string[] }[];
}
interface SampleGroup {
  workflow: string;
  error?: string;
  /** The server found the workflow but did not run it: `cap`, `deadline` or `rate_limited`. A failure. */
  skipped?: string;
  /** The error code of the server's failed run of this workflow (a code, never a message). */
  errorCode?: string;
  results: SampleLine[];
}

/** The server's per-request cap of workflows. */
const REQUEST_WORKFLOWS = 50;

const today = (): string => new Date().toISOString().slice(0, 10);

/** What the server stores as a rule version's definition: the rule file without its identity fields, plus the tests. */
function definitionOf(rule: RuleFile, tests: unknown): RuleDefinition {
  const { key: _k, name: _n, description: _d, effectiveFrom: _e, ...rest } = rule;
  return { ...rest, tests } as unknown as RuleDefinition;
}

/** Callees are the package's own rules (the one version each file holds), the way the builder's local run does it. */
function ruleSource(model: PackageModel): RuleSource {
  const at = (key: string): RuleVersionLike | null => {
    const b = model.rules[key];
    return b ? { key, versionNo: 1, definition: definitionOf(b.rule, b.tests.tests) } : null;
  };
  return {
    resolve: (key, opts) => {
      const b = model.rules[key];
      if (!b || (opts.version !== undefined && opts.version !== 1)) return null;
      return (b.rule.effectiveFrom ?? '0001-01-01') <= opts.asOf ? at(key) : null;
    },
    exists: (key) => key in model.rules,
  };
}

const stageText = (s: SampleLine['stages'][number]): string => `${s.stage}: expected ${s.expected ?? 'none'}, got ${s.actual}${s.keys.length > 0 ? ` (${s.keys.join(', ')})` : ''}`;

function describeFailure(r: TestLine): string {
  if (r.diff !== undefined) return `at ${r.diff === '' ? '(root)' : clean(r.diff, 200)}`;
  if (r.errorCode) return `error ${clean(r.errorCode, 60)}`;
  return 'result differs from the expectation';
}

/**
 * `wb test`: every function's and rule's `tests.yaml` runs locally (functions in the same QuickJS sandbox and host as the server, rules
 * through the same evaluator and runner), and with `--env` the workflow samples run on the server. Output carries test names and the
 * first differing path or an error code, never an actual or expected value, nor any message of a failing run.
 */
export async function testCmd(io: Io, out: Out, opts: { dir: string; env: string | undefined; strict?: boolean }): Promise<ExitCode> {
  let isDir = false;
  try {
    isDir = statSync(opts.dir).isDirectory();
  } catch {
    /* reported below */
  }
  if (!isDir) throw new CliError(1, `cannot read the package directory ${clean(opts.dir)}`, 'config');
  const files = readPackageDir(opts.dir);
  if (files.size === 0) throw new CliError(1, 'no package files found', 'config');
  const parsed = parsePackage(files);
  const broken = parsed.issues.filter((i) => i.severity === 'error' && (i.path.startsWith('functions/') || i.path.startsWith('rules/')));
  if (broken.length > 0) {
    const findings = broken.map((i) => ({ path: clean(i.path, 300), code: i.code }));
    for (const f of findings) out.info(`${f.path}  ${f.code}`);
    return out.fail(1, `${findings.length} function or rule files are invalid (paths above; run wb lint for details)`, { command: 'test', findings }, 'config');
  }
  const model = parsed.model;

  // the key is resolved (and refused when pinned to another server) before any test runs or request is made
  let client: ConfigClient | undefined;
  let workspace = '';
  if (opts.env !== undefined) {
    const env = resolveEnv(opts.dir, opts.env);
    const loaded = loadKey(io, opts.env, serverOrigin(env));
    out.guard(loaded.key);
    if (loaded.warning) out.warn(loaded.warning);
    client = new ConfigClient(env, loaded.key);
    workspace = env.workspace;
  }

  const functions: Group[] = [];
  const rules: Group[] = [];
  const host = createNodeFunctionHost();
  try {
    const now = new Date().toISOString();
    for (const [key, b] of Object.entries(model.functions).sort(([a], [c]) => (a < c ? -1 : 1))) {
      if (b.tests.tests.length === 0) continue;
      const report = await runTests({ functionId: key, code: b.code, inputSchema: b.meta.inputSchema, outputSchema: b.meta.outputSchema, tests: b.tests.tests }, host, now);
      functions.push({ key, results: report.results.map((r) => ({ name: clean(r.name, 200), ok: r.ok, ...(r.diff !== undefined ? { diff: clean(r.diff, 200) } : {}), ...(r.error ? { errorCode: r.error.code } : {}) })) });
    }
    const source = ruleSource(model);
    for (const [key, b] of Object.entries(model.rules).sort(([a], [c]) => (a < c ? -1 : 1))) {
      if (b.tests.tests.length === 0) continue;
      const like: RuleVersionLike = { key, versionNo: 1, definition: definitionOf(b.rule, b.tests.tests) };
      const dto = await runRuleTests((input, asOf) => runRule(like, input, { asOf, trace: false, rules: source, runner: host.run }), b.tests.tests, today());
      rules.push({ key, results: dto.results.map((r) => ({ name: clean(r.name, 200), ok: r.ok, ...(r.errors[0] ? { errorCode: r.errors[0].code } : {}) })) });
    }
  } finally {
    await host.close();
  }

  const samples: SampleGroup[] = [];
  if (client) {
    const wanted = Object.entries(model.workflows).filter(([, w]) => Object.keys(w.samples).length > 0).map(([k]) => k).sort();
    if (wanted.length > 0) {
      // a request runs at most 50 workflows (the server's cap), so a large package goes in batches
      const found = new Map<string, ConfigSamplesRunDTO['workflows'][number]>();
      for (let i = 0; i < wanted.length; i += REQUEST_WORKFLOWS) {
        const body = await client.post<unknown>(`v1/workspaces/${workspace}/config/samples/run`, { workflows: wanted.slice(i, i + REQUEST_WORKFLOWS) });
        const checked = ConfigSamplesRunDTOSchema.safeParse(body);
        if (!checked.success) throw new CliError(1, 'the server answered a sample run this CLI does not understand (is it a newer or older server?)', 'protocol');
        for (const w of checked.data.workflows) found.set(w.key, w);
      }
      for (const key of wanted) {
        const w = found.get(key);
        if (!w?.found) {
          samples.push({ workflow: clean(key, 120), error: 'the workflow is not on the server', results: [] });
          continue;
        }
        if (w.skipped) {
          samples.push({ workflow: clean(key, 120), skipped: w.skipped, ...(w.skipped === 'error' ? { errorCode: clean(w.error?.code ?? 'internal', 60) } : {}), results: [] });
          continue;
        }
        samples.push({
          workflow: clean(key, 120),
          results: w.results.map((r) => ({
            name: clean(r.name, 200),
            transition: clean(r.transitionKey, 120),
            outcome: r.outcome,
            ok: r.outcome === 'pass' || r.outcome === 'restricted',
            warning: r.outcome === 'restricted',
            stages: r.stages.filter((s) => !s.ok).map((s) => ({ stage: s.stage, expected: s.expected, actual: s.actual, keys: s.keys.map((k) => clean(k, 120)) })),
          })),
        });
      }
    }
  }

  const all = [...functions, ...rules].flatMap((g) => g.results);
  const sampleResults = samples.flatMap((g) => g.results);
  const passed = all.filter((r) => r.ok).length + sampleResults.filter((r) => r.ok && !r.warning).length;
  const warnings = sampleResults.filter((r) => r.warning).length;
  const failed = all.length + sampleResults.length - passed - warnings + samples.filter((g) => g.error || g.skipped).length;
  const human: string[] = [];
  const section = (title: string, groups: Group[]): void => {
    for (const g of groups) {
      human.push(`${title} ${clean(g.key, 120)}`);
      for (const r of g.results) human.push(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  ${describeFailure(r)}`}`);
    }
  };
  section('function', functions);
  section('rule', rules);
  for (const g of samples) {
    human.push(`workflow ${g.workflow} (samples, on the server)`);
    if (g.error) human.push(`  FAIL ${g.error}`);
    if (g.skipped === 'error') human.push(`  FAIL the server could not run it (${g.errorCode ?? 'internal'})`);
    else if (g.skipped) human.push(`  FAIL not run by the server (${g.skipped})`);
    for (const r of g.results) {
      human.push(`  ${r.warning ? 'warn' : r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok && !r.warning ? '' : `  ${r.outcome}, transition ${r.transition}`}`);
      for (const s of r.stages) human.push(`       ${stageText(s)}`);
    }
  }
  const total = all.length + sampleResults.length;
  human.push('', total === 0 && samples.length === 0 ? 'No tests found.' : `${passed} passed, ${failed} failed${warnings > 0 ? `, ${warnings} warnings (restricted samples are not run for a key)` : ''}.`);
  const data = { command: 'test', passed, failed, warnings, functions, rules, samples };
  if (failed > 0) {
    out.info(human.join('\n'));
    return out.fail(1, `${failed} tests failed`, data, 'tests_failed');
  }
  if (opts.strict && warnings > 0) {
    out.info(human.join('\n'));
    return out.fail(2, `${warnings} warnings (--strict)`, data, 'tests_failed');
  }
  out.result(data, human);
  return 0;
}
