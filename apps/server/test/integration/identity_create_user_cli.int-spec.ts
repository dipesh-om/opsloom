import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { adminSql } from '../support/db';

// The first-admin CLI as W1 runs it: the compiled `dist/cli/create-user.js` as a child process with the password on
// stdin. Every path must exit by itself, quickly, with the right code (a rerun on an existing account once hung).
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const SERVER = path.resolve(__dirname, '../..');
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'cli-first-pass-12';
const email = `cli.${RUN}@example.com`;

/** Runs the CLI; `keepOpen` leaves stdin open after the password line (a writer that never sends EOF). Resolves with the exit code and elapsed ms. */
function runCli(args: string[], stdin: string, opts: { keepOpen?: boolean } = {}): Promise<{ code: number | null; ms: number; out: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('node', ['dist/cli/create-user.js', ...args], { cwd: SERVER, env: { ...process.env, BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, PGHOST: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.stdin.write(stdin);
    if (!opts.keepOpen) child.stdin.end();
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, ms: Date.now() - t0, out });
    });
  });
}

describe('[security] first-admin CLI (child process)', () => {
  beforeAll(() => {
    execFileSync('npx', ['nest', 'build'], { cwd: SERVER, stdio: 'ignore', timeout: 180_000 });
  }, 200_000);
  afterAll(async () => {
    await adminSql('delete from identity.users where email = $1', [email]);
  });

  test('creates the account (exit 0), then --if-missing on the existing verified account exits 0 at once, even if stdin stays open', async () => {
    const made = await runCli(['--email', email, '--name', 'Cli'], `${PASSWORD}\n`);
    expect(made.code).toBe(0);
    expect(made.out).not.toContain(PASSWORD);
    const again = await runCli(['--email', email, '--if-missing'], `${PASSWORD}\n`, { keepOpen: true });
    expect(again.code).toBe(0);
    expect(again.ms).toBeLessThan(40_000);
  });

  test('the address already has an account without --if-missing: exit 3', async () => {
    const r = await runCli(['--email', email], `${PASSWORD}\n`);
    expect(r.code).toBe(3);
    expect(r.ms).toBeLessThan(40_000);
  });

  test('--if-missing on an unverified account, or one with no password account: exit 1', async () => {
    await adminSql('update identity.users set email_verified = false where email = $1', [email]);
    expect((await runCli(['--email', email, '--if-missing'], `${PASSWORD}\n`)).code).toBe(1);
    await adminSql('update identity.users set email_verified = true where email = $1', [email]);
    await adminSql(`update identity.accounts set provider_id = 'github' where provider_id = 'credential' and user_id = (select id from identity.users where email = $1)`, [email]);
    const r = await runCli(['--email', email, '--if-missing'], `${PASSWORD}\n`);
    expect(r.code).toBe(1);
    expect(r.ms).toBeLessThan(40_000);
  });

  test('no password on stdin: exit 2', async () => {
    expect((await runCli(['--email', email], '')).code).toBe(2);
  });
});
