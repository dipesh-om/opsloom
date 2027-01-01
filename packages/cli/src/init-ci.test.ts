import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '@wb/config-format';
import type { Io } from './io.ts';
import { run } from './main.ts';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-ci-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function wb(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = { stdout: { write: (s) => ((out += s), true) }, stderr: { write: (s) => ((err += s), true) }, stdin: Readable.from([]), env: {}, cwd: tmp, home: join(tmp, 'home'), platform: 'linux', keychain: false };
  return { code: await run(argv, io), out, err };
}

interface Job { needs?: string | string[]; environment?: string; steps: { uses?: string; run?: string; env?: Record<string, string> }[]; env?: Record<string, string> }
const workflow = (): { text: string; doc: { on: Record<string, unknown>; jobs: Record<string, Job> } } => {
  const text = readFileSync(join(tmp, '.github/workflows/wb.yml'), 'utf8');
  const parsed = parseYaml(text, 'wb.yml');
  assert.deepEqual(parsed.issues, []);
  return { text, doc: parsed.value as never };
};

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb init --ci github', () => {
  it('generated workflow parses as YAML, has the three jobs, uses only the two key secrets, pins actions by SHA', async () => {
    const r = await wb(['init', tmp, '--ci', 'github']);
    assert.equal(r.code, 0, r.err);
    const { text, doc } = workflow();
    // the three jobs of the plan: pull request checks, apply to qa on main, deploy to prod behind the environment approval
    for (const j of ['pr', 'deploy-qa', 'deploy-prod']) assert.ok(doc.jobs[j], `job ${j}`);
    assert.equal(doc.jobs['deploy-prod']!.environment, 'prod');
    assert.ok(Object.keys(doc.on).includes('pull_request') && Object.keys(doc.on).includes('push'));
    // the prod plan is made, and uploaded, in a job without the approval so that the approver can read it first
    const planProd = doc.jobs['plan-prod']!;
    assert.equal(planProd.environment, undefined);
    assert.ok(planProd.steps.some((s) => s.uses?.startsWith('actions/upload-artifact@')));
    assert.deepEqual([doc.jobs['deploy-prod']!.needs].flat(), ['plan-prod']);
    // secrets: exactly the two keys, and no other secret reference (not even the default token)
    const secrets = new Set([...text.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]));
    assert.deepEqual([...secrets].sort(), ['WB_API_KEY_PROD', 'WB_API_KEY_QA']);
    assert.ok(!/secrets\s*\[|toJSON\(secrets\)|secrets:\s*inherit/.test(text), 'no wildcard secret access');
    // the prod key never reaches a job that applies to or plans for qa, and the other way round
    for (const [name, job] of Object.entries(doc.jobs)) {
      const body = JSON.stringify(job);
      if (name === 'deploy-qa') assert.ok(!body.includes('WB_API_KEY_PROD'), 'deploy-qa has no prod key');
      if (name === 'plan-prod' || name === 'deploy-prod') assert.ok(!body.includes('WB_API_KEY_QA'), `${name} has no qa key`);
    }
    // every action is pinned by a 40-hex commit SHA
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!);
    assert.ok(uses.length >= 4);
    for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
    // the commands of the plan
    for (const c of ['wb lint', 'wb test', 'wb plan --env qa --out qa.md', 'wb plan --env prod --out prod.md', 'wb apply --env qa --plan', 'wb verify --env qa', 'wb watch --env qa --for 30m', 'wb apply --env prod --plan', 'wb verify --env prod', 'wb watch --env prod --for 30m']) {
      assert.ok(text.includes(c), c);
    }
    assert.ok(!text.includes('__WB_CLI_VERSION__'), 'the CLI version is filled in');
    assert.ok(!doc.jobs.pr!.steps.some((s) => s.run?.includes('wb apply')), 'a pull request never applies');
  });

  it('only the deploy jobs, which run in an environment holding the apply key, can apply; pr and plan-prod never run in one and never apply', async () => {
    expectOk(await wb(['init', tmp, '--ci', 'github']));
    const { doc } = workflow();
    const applies = (j: Job): boolean => j.steps.some((s) => /\bwb apply\b/.test(s.run ?? ''));
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (name.startsWith('deploy-')) {
        assert.ok(job.environment, `${name} runs in an environment (that is where the apply key lives)`);
        assert.ok(applies(job), `${name} applies`);
      } else {
        assert.equal(job.environment, undefined, `${name} runs outside an environment, so it only sees the plan-only repository key`);
        assert.ok(!applies(job), `${name} never applies`);
      }
    }
    assert.equal(doc.jobs['deploy-qa']!.environment, 'qa');
    assert.equal(doc.jobs['deploy-prod']!.environment, 'prod');
    // the comments say how the keys are split
    const text = readFileSync(join(tmp, '.github/workflows/wb.yml'), 'utf8');
    assert.match(text, /config:plan/);
    assert.match(text, /config:apply/);
  });

  it('--ci github also installs the pre-commit hook; an existing workflow is not overwritten without --force', async () => {
    expectOk(await wb(['init', tmp, '--ci', 'github']));
    assert.ok(existsSync(join(tmp, '.githooks/pre-commit')));
    assert.notEqual(statSync(join(tmp, '.githooks/pre-commit')).mode & 0o111, 0, 'the hook is executable');
    writeFileSync(join(tmp, '.github/workflows/wb.yml'), 'mine: true\n');
    const again = await wb(['init', tmp, '--ci', 'github']);
    assert.equal(again.code, 1);
    assert.equal(readFileSync(join(tmp, '.github/workflows/wb.yml'), 'utf8'), 'mine: true\n');
    expectOk(await wb(['init', tmp, '--ci', 'github', '--force']));
    assert.notEqual(readFileSync(join(tmp, '.github/workflows/wb.yml'), 'utf8'), 'mine: true\n');
  });

  it('only github is accepted as the CI provider', async () => {
    const r = await wb(['init', tmp, '--ci', 'gitlab']);
    assert.equal(r.code, 1);
    assert.ok(!existsSync(join(tmp, 'wb.yaml')), 'nothing was written');
  });

  it('on an existing package, --hooks adds only the hook and leaves wb.yaml alone', async () => {
    writeFileSync(join(tmp, 'wb.yaml'), 'name: mine\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n');
    const r = await wb(['init', tmp, '--hooks']);
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(tmp, 'wb.yaml'), 'utf8'), 'name: mine\nformatVersion: 1\nminPlatformVersion: "1.0.0"\n');
    assert.ok(existsSync(join(tmp, '.githooks/pre-commit')));
    assert.ok(!existsSync(join(tmp, '.github')));
  });
});

describe('[platform] wb init --hooks', () => {
  const git = (...a: string[]) => spawnSync('git', a, { cwd: tmp, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });

  it('the pre-commit hook blocks a commit containing a secret_literal', async () => {
    assert.equal(git('init', '-q').status, 0);
    expectOk(await wb(['init', tmp, '--hooks']));
    assert.equal(git('config', 'core.hooksPath').stdout.trim(), '.githooks');
    // a `wb` on the PATH that runs this checkout's CLI
    const bin = join(tmp, '..', `${tmp.split('/').pop()}-bin`);
    mkdirSync(bin);
    try {
      const shim = join(bin, 'wb');
      writeFileSync(shim, `#!/bin/sh\nexec node ${JSON.stringify(fileURLToPath(new URL('../bin/wb.mjs', import.meta.url)))} "$@"\n`);
      chmodSync(shim, 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const commit = (msg: string) => spawnSync('git', ['commit', '-qm', msg], { cwd: tmp, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
      // a clean package commits
      git('add', '-A');
      assert.equal(commit('clean').status, 0);
      // a connector with a literal bearer token does not
      mkdirSync(join(tmp, 'connectors/fleet_api'), { recursive: true });
      writeFileSync(join(tmp, 'connectors/fleet_api/connector.yaml'), 'key: fleet_api\nname: Fleet API\nbaseUrl: https://fleet.example.invalid\ndefaultHeaders:\n  Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEF\n');
      git('add', '-A');
      const blocked = commit('leaky');
      assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
      assert.match(blocked.stdout + blocked.stderr, /secret_literal/);
      assert.ok(!(blocked.stdout + blocked.stderr).includes('abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'), 'the value is never printed');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('without wb on the PATH the hook refuses the commit (fails closed)', async () => {
    assert.equal(git('init', '-q').status, 0);
    expectOk(await wb(['init', tmp, '--hooks']));
    git('add', '-A');
    const r = spawnSync('git', ['commit', '-qm', 'x'], { cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
    if (spawnSync('/bin/sh', ['-c', 'command -v wb'], { env: { PATH: '/usr/bin:/bin' } }).status === 0) return; // a system-wide wb would satisfy the hook
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /wb is not installed/);
  });

  it('outside a git repository the files are written and the user is told how to finish', async () => {
    const r = await wb(['init', tmp, '--hooks']);
    expectOk(r);
    assert.match(r.out, /core\.hooksPath/);
  });
});
