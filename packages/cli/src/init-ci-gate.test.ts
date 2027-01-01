import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '@wb/config-format';
import type { Io } from './io.ts';
import { run } from './main.ts';

const GATE_DIR = fileURLToPath(new URL('../gate/', import.meta.url));
const GATE = join(GATE_DIR, 'wb-prod-gate.mjs');
const DECIDE = join(GATE_DIR, 'decide.mjs');
type Comment = { body: string; user: { login: string; type: string }; created_at: string; updated_at: string };
type Decision = { ok: true; id: string } | { ok: false; reason: string; message: string };
const { decide } = (await import(DECIDE)) as { decide: (i: unknown) => Promise<Decision> };

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const PLANNED = '2026-10-20T10:00:00Z';
const comment = (over: Partial<Comment> & { text?: string } = {}): Comment => ({
  body: over.text ?? over.body ?? `wb-plan-approved plan_123 ${SHA}`,
  user: over.user ?? { login: 'alice-admin', type: 'User' },
  created_at: over.created_at ?? '2026-10-20T10:05:00Z',
  updated_at: over.updated_at ?? over.created_at ?? '2026-10-20T10:05:00Z',
});
const base = (over: Record<string, unknown> = {}) => ({
  plan: { id: 'plan_123' },
  meta: { id: 'plan_123', commit: SHA },
  plannedAt: PLANNED,
  mainHead: SHA,
  sha: SHA,
  pr: { merged_at: '2026-10-20T09:00:00Z', merge_commit_sha: SHA },
  comments: [comment()],
  permissionOf: async (login: string) => (login === 'alice-admin' ? 'admin' : 'write'),
  ...over,
});
const refused = async (over: Record<string, unknown>, reason: string) => {
  const d = await decide(base(over));
  assert.equal(d.ok, false, 'must refuse');
  assert.equal((d as { reason: string }).reason, reason);
  assert.ok((d as { message: string }).message.length > 10, 'a clear message');
};

describe('[platform] wb prod gate (deploy-prod applies only an admin-approved plan)', () => {
  it('applies a plan whose id an admin approved, for this commit, after the plan was made', async () => {
    assert.deepEqual(await decide(base()), { ok: true, id: 'plan_123' });
  });
  it('refuses: no plan id, or one that is not a plain token', async () => {
    await refused({ plan: {}, meta: { commit: SHA } }, 'no-plan-id');
    await refused({ plan: { id: 'x; rm -rf /' }, meta: { id: 'x; rm -rf /', commit: SHA } }, 'no-plan-id');
  });
  it('refuses: the plan file and its record disagree on the id', async () => {
    await refused({ meta: { id: 'plan_999', commit: SHA } }, 'plan-id-mismatch');
  });
  it('refuses: the plan was made for a different commit', async () => {
    await refused({ meta: { id: 'plan_123', commit: OTHER_SHA } }, 'plan-other-commit');
  });
  it('refuses: the commit is not the merge of a pull request', async () => {
    await refused({ pr: null }, 'no-merged-pr');
    await refused({ pr: { merged_at: null, merge_commit_sha: SHA } }, 'no-merged-pr');
    await refused({ pr: { merged_at: '2026-10-20T09:00:00Z', merge_commit_sha: OTHER_SHA } }, 'no-merged-pr');
  });
  it('refuses: nobody approved', async () => {
    await refused({ comments: [] }, 'no-approval');
    await refused({ comments: [comment({ text: 'looks good to me' })] }, 'no-approval');
  });
  it('refuses: the approval names another plan id', async () => {
    await refused({ comments: [comment({ text: `wb-plan-approved plan_other ${SHA}` })] }, 'approval-id-mismatch');
  });
  it('refuses: the approval names another commit', async () => {
    await refused({ comments: [comment({ text: `wb-plan-approved plan_123 ${OTHER_SHA}` })] }, 'approval-other-commit');
  });
  it('refuses: the approver is not an admin of the repository', async () => {
    await refused({ comments: [comment({ user: { login: 'bob-writer', type: 'User' } })] }, 'approval-not-admin');
    await refused({ comments: [comment({ user: { login: 'alice-admin', type: 'Bot' } })] }, 'approval-not-admin');
  });
  it('refuses: the approval was given before the plan existed', async () => {
    await refused({ comments: [comment({ created_at: '2026-10-20T09:59:59Z' })] }, 'approval-before-plan');
  });
  it('refuses: an edited approval comment', async () => {
    await refused({ comments: [comment({ created_at: '2026-10-20T10:05:00Z', updated_at: '2026-10-20T10:06:00Z' })] }, 'approval-edited');
  });
  it('refuses: the approval line carries extra text (a quote or a reply is not an approval)', async () => {
    await refused({ comments: [comment({ text: `> wb-plan-approved plan_123 ${SHA}` })] }, 'no-approval');
    await refused({ comments: [comment({ text: `wb-plan-approved plan_123 ${SHA} and more` })] }, 'no-approval');
  });
  it('refuses: missing or unparseable comment timestamps (checks cannot be skipped)', async () => {
    await refused({ comments: [{ ...comment(), created_at: undefined, updated_at: undefined }] }, 'approval-edited');
    await refused({ comments: [{ ...comment(), created_at: 'garbage', updated_at: 'garbage' }] }, 'approval-edited');
    await refused({ comments: [{ ...comment(), updated_at: undefined }] }, 'approval-edited');
  });
  it('refuses: no valid plan time from GitHub, or a meta commit that is not a 40-character sha', async () => {
    await refused({ plannedAt: undefined }, 'no-plan-time');
    await refused({ plannedAt: 'garbage' }, 'no-plan-time');
    await refused({ meta: { id: 'plan_123', commit: 'abc' }, sha: 'abc' }, 'plan-other-commit');
  });
  it('refuses: this commit is no longer the head of main (an old approved plan cannot be re-run over newer merges)', async () => {
    await refused({ mainHead: OTHER_SHA }, 'main-moved');
    await refused({ mainHead: undefined }, 'main-moved');
  });
  it('refuses when the permission lookup fails (fail closed)', async () => {
    await refused({ permissionOf: async () => { throw new Error('API down'); } }, 'approval-not-admin');
  });
  it('one valid approval among bad ones is enough', async () => {
    const d = await decide(base({ comments: [comment({ user: { login: 'bob-writer', type: 'User' } }), comment({ text: `wb-plan-approved plan_other ${SHA}` }), comment()] }));
    assert.deepEqual(d, { ok: true, id: 'plan_123' });
  });
});

describe('[platform] wb prod gate script', () => {
  let tmp: string;
  let server: Server;
  let api: string;
  let comments: Comment[];
  let pages: Comment[][] | null;
  let permission: string;
  let mainHead: string;
  let completedAt: string;
  let failing: Record<string, number>;
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'wb-gate-'));
    comments = [comment()];
    pages = null;
    permission = 'admin';
    mainHead = SHA;
    completedAt = PLANNED;
    failing = {};
    server = createServer((req, res) => {
      const url = req.url ?? '';
      const send = (v: unknown, key = '') => {
        res.setHeader('content-type', 'application/json');
        if (failing[key]) res.statusCode = failing[key]!;
        res.end(JSON.stringify(failing[key] ? { message: 'no' } : v));
      };
      if (url.startsWith(`/repos/o/r/commits/${SHA}/pulls`)) return send([{ number: 7, merged_at: '2026-10-20T09:00:00Z', merge_commit_sha: SHA }], 'pulls');
      if (url.startsWith('/repos/o/r/issues/7/comments')) {
        const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? '1');
        return send(pages ? (pages[page - 1] ?? []) : comments, 'comments');
      }
      if (url.startsWith('/repos/o/r/collaborators/alice-admin/permission')) return send({ permission }, 'permission');
      if (url.startsWith('/repos/o/r/actions/runs/99/jobs')) return send({ jobs: [{ name: 'deploy-qa', completed_at: '2026-10-20T08:00:00Z' }, { name: 'plan-prod', completed_at: completedAt }] }, 'jobs');
      if (url.startsWith('/repos/o/r/branches/main')) return send({ commit: { sha: mainHead } }, 'main');
      res.statusCode = 404;
      send({});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    writeFileSync(join(tmp, 'prod-plan.json'), JSON.stringify({ id: 'plan_123' }));
    writeFileSync(join(tmp, 'prod-plan-meta.json'), JSON.stringify({ id: 'plan_123', commit: SHA }));
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  });
  // async: the fake GitHub API lives in this process, so a blocking spawn would starve it
  const exec = (apiUrl: string, out: string, script = GATE) => new Promise<{ code: number | null; err: string }>((resolve) => {
    const c = spawn('node', [script], { cwd: tmp, env: { PATH: process.env.PATH ?? '', GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: SHA, GITHUB_RUN_ID: '99', GH_TOKEN: 'test-token', GITHUB_OUTPUT: out } });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code, err }));
  });
  const gate = async (script = GATE) => {
    const out = join(tmp, 'github-output');
    writeFileSync(out, '');
    const r = await exec(api, out, script);
    return { ...r, output: readFileSync(out, 'utf8') };
  };
  const refusedRun = async () => {
    const r = await gate();
    assert.notEqual(r.code, 0, 'must exit non-zero');
    assert.equal(r.output, '', 'must write no plan id');
    return r;
  };
  it('exits 0 and hands the verified id to the apply step', async () => {
    const r = await gate();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.output.trim(), 'plan_id=plan_123');
  });
  it('never exits 0 with an empty output, even when run from a path with % in it', async () => {
    const dir = join(tmp, 'a%41b');
    cpSync(GATE_DIR, dir, { recursive: true });
    const r = await gate(join(dir, 'wb-prod-gate.mjs'));
    assert.ok(r.code !== 0 || r.output.trim() === 'plan_id=plan_123', `exit ${r.code} output ${JSON.stringify(r.output)}`);
    assert.equal(r.code, 0, r.err);
  });
  it('exits non-zero with a clear message and writes no id when the approver is not an admin', async () => {
    permission = 'write';
    const r = await refusedRun();
    assert.match(r.err, /admin/);
  });
  it('exits non-zero when nobody approved', async () => {
    comments = [];
    const r = await refusedRun();
    assert.match(r.err, /approv/);
  });
  it('exits non-zero when the GitHub API is unreachable (fail closed)', async () => {
    const r = await exec('http://127.0.0.1:1', join(tmp, 'o'));
    assert.notEqual(r.code, 0);
  });
  for (const [key, status] of [['pulls', 403], ['pulls', 500], ['comments', 403], ['comments', 500], ['permission', 403], ['permission', 500], ['jobs', 500], ['main', 500]] as const) {
    it(`exits non-zero with an empty output when ${key} answers ${status}`, async () => {
      failing[key] = status;
      await refusedRun();
    });
  }
  it('accepts an approval on page 2 of the comments', async () => {
    const junk = Array.from({ length: 100 }, () => comment({ text: 'chatter' }));
    pages = [junk, [comment()]];
    const r = await gate();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.output.trim(), 'plan_id=plan_123');
  });
  it('refuses when there are more than 10 pages of comments', async () => {
    const junk = Array.from({ length: 100 }, () => comment({ text: 'chatter' }));
    pages = [...Array.from({ length: 11 }, () => junk), [comment()]];
    await refusedRun();
  });
  it('refuses an invalid plan completion time from GitHub', async () => {
    completedAt = 'garbage';
    await refusedRun();
  });
  it('uses GitHub\'s completion time of plan-prod: an approval before it is refused even if the runner clock said otherwise', async () => {
    completedAt = '2026-10-20T10:30:00Z';
    await refusedRun();
  });
  it('refuses a meta commit that is not a 40-character sha', async () => {
    writeFileSync(join(tmp, 'prod-plan-meta.json'), JSON.stringify({ id: 'plan_123', commit: 'abc' }));
    await refusedRun();
  });
  it('refuses when main has moved on', async () => {
    mainHead = OTHER_SHA;
    const r = await refusedRun();
    assert.match(r.err, /main/);
  });
});

describe('[platform] generated workflow: runner switch and prod gate', () => {
  let tmp: string;
  let stdout: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'wb-ci-gate-')); stdout = ''; });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  type Step = { name?: string; uses?: string; run?: string; id?: string; if?: string; env?: Record<string, string>; 'continue-on-error'?: boolean };
  type Job = { 'runs-on': unknown; environment?: string; permissions?: Record<string, string>; steps: Step[] };
  const generate = async () => {
    const io: Io = { stdout: { write: (c: string) => { stdout += c; return true; } }, stderr: { write: () => true }, stdin: Readable.from([]), env: {}, cwd: tmp, home: join(tmp, 'home'), platform: 'linux', keychain: false };
    assert.equal(await run(['init', tmp, '--ci', 'github'], io), 0);
    const text = readFileSync(join(tmp, '.github/workflows/wb.yml'), 'utf8');
    const parsed = parseYaml(text, 'wb.yml');
    return { text, jobs: (parsed.value as { jobs: Record<string, Job> }).jobs };
  };

  it('all four jobs use the CI_RUNNER switch (the self-hosted runner with that label when the repository variable is set, else ubuntu-latest)', async () => {
    const { jobs } = await generate();
    assert.deepEqual(Object.keys(jobs).sort(), ['deploy-prod', 'deploy-qa', 'plan-prod', 'pr']);
    for (const [name, job] of Object.entries(jobs)) {
      assert.equal(job['runs-on'], `\${{ vars.CI_RUNNER && fromJSON(format('["self-hosted","{0}"]', vars.CI_RUNNER)) || 'ubuntu-latest' }}`, name);
    }
  });

  it('deploy-prod runs the gate from the installed package (not .github/), before any apply, unskippable, and apply uses only the id the gate verified', async () => {
    const { jobs } = await generate();
    const steps = jobs['deploy-prod']!.steps;
    const install = steps.findIndex((s) => /npm install --global @wb\/cli@/.test(s.run ?? ''));
    const gate = steps.findIndex((s) => /wb-prod-gate\.mjs/.test(s.run ?? ''));
    const apply = steps.findIndex((s) => /\bwb apply\b/.test(s.run ?? ''));
    assert.ok(gate >= 0, 'a gate step');
    assert.ok(install >= 0 && install < gate, 'the pinned package is installed before the gate');
    assert.match(steps[gate]!.run!, /npm root -g\)?"?\/@wb\/cli\/gate\/wb-prod-gate\.mjs/);
    assert.ok(!/\.github\//.test(steps[gate]!.run!), 'the gate is not read from the repository');
    assert.ok(gate < apply, 'the gate comes before the apply');
    assert.equal(steps[gate]!.if, undefined, 'the gate has no condition');
    assert.equal(steps[gate]!['continue-on-error'], undefined, 'a failing gate stops the job');
    assert.equal(steps[gate]!.id, 'gate');
    assert.ok(steps.slice(0, gate).every((s) => !/\bwb (apply|verify|watch)\b/.test(s.run ?? '')), 'nothing touches prod before the gate');
    assert.match(steps[apply]!.env?.WB_PLAN_ID ?? '', /steps\.gate\.outputs\.plan_id/);
    assert.match(steps[apply]!.run!, /case "\$WB_PLAN_ID" in ''\|\*\[!A-Za-z0-9_-\]\*\) .*exit 1/, 'the apply step refuses an empty or odd plan id itself');
    assert.ok(!/jq\b.*prod-plan\.json/.test(steps[apply]!.run ?? ''), 'the apply step does not re-read the plan id from the artifact');
    assert.equal(steps[apply]!.if, undefined);
    assert.ok(steps.slice(apply).every((s) => s.if === undefined || !/always\(\)/.test(s.if)), 'no later step is forced past a failure');
  });

  it('the apply step exits non-zero on an empty plan id', async () => {
    const { jobs } = await generate();
    const apply = jobs['deploy-prod']!.steps.find((s) => /\bwb apply\b/.test(s.run ?? ''))!;
    const script = apply.run!.replace(/wb apply[^\n]*/, 'echo applied');
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', WB_PLAN_ID: '' } });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.notEqual(r.code, 0);
    assert.ok(!r.out.includes('applied'));
  });

  it('the prod gate does not depend on environment required reviewers; the environment only holds the secrets', async () => {
    const { text, jobs } = await generate();
    assert.equal(jobs['deploy-prod']!.environment, 'prod');
    assert.ok(!/required reviewer/i.test(text.replace(/does not (use|rely)[^\n]*required reviewer[^\n]*/gi, '')), 'no instruction to rely on required reviewers');
    assert.match(text, /secrets only|only holds the (apply )?key/i);
    const perms = jobs['deploy-prod']!.permissions ?? {};
    assert.equal(perms['contents'], 'read');
    assert.equal(perms['pull-requests'], 'read');
    assert.ok(!Object.values(perms).includes('write'), 'the gate reads, it never writes');
  });

  it('the header and the init output tell the user how to protect the gate, which parts need a paid plan, and the fallback', async () => {
    const { text } = await generate();
    for (const [what, t] of [['workflow header', text.split('\nname: wb')[0]!], ['init output', stdout]] as const) {
      assert.match(t, /deployment branches/i, what);
      assert.match(t, /qa/, what);
      assert.match(t, /\bmain\b/, what);
      assert.match(t, /CODEOWNER/i, what);
      assert.match(t, /required review/i, what);
      assert.match(t, /paid plan/i, what);
      assert.match(t, /repository-level secret|repository secrets?/i, what);
    }
    assert.match(text.split('\nname: wb')[0]!, /failed deploy-prod/i, 'each merge shows a failed deploy-prod until approved');
  });

  it('plan-prod records the plan id and the commit next to the plan, and uploads them; the time comes from GitHub, not the runner clock', async () => {
    const { jobs } = await generate();
    const steps = jobs['plan-prod']!.steps;
    const text = JSON.stringify(steps);
    assert.match(text, /prod-plan-meta\.json/);
    assert.match(text, /GITHUB_SHA/);
    assert.ok(!/date -u/.test(text), 'no runner clock');
    const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'))!;
    assert.match(String((upload as { with?: { path?: string } }).with?.path), /prod-plan-meta\.json/);
  });

  it('deploy-prod may read the run\'s jobs; init writes no gate script into the repository', async () => {
    const { jobs } = await generate();
    assert.equal(jobs['deploy-prod']!.permissions?.['actions'], 'read');
    assert.equal(existsSync(join(tmp, '.github/wb-prod-gate.mjs')), false);
  });
});
