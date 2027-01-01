import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createVerifiedUser } from '../modules/identity/create-user';
import type { IdentityConfig } from '../modules/identity/identity.config';

/**
 * `node dist/cli/create-user.js --email <address> [--name <name>] [--if-missing]`: creates the first admin account
 * (verified, email + password, no invitation). Needs BETTER_AUTH_SECRET and AUTH_DB_URL (a local database, as wb_auth; a remote one only when its exact host is in WB_ADMIN_DB_HOSTS, e.g. Cloud SQL's private IP).
 * The password is read from stdin (a pipe or file, as `systemd-run --pipe < file` gives it; the first line) or, on a
 * terminal, prompted without echo. It is never an argument or an env var, and never printed.
 * Exit 0 created (or, with --if-missing, already there and verified), 1 refused or failed, 2 usage, 3 the address already has an account.
 */
const USAGE = 'usage: create-user --email <address> [--name <name>] [--if-missing]   (password on stdin)';

function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    // The first line, as soon as it arrives: a pipe whose writer keeps it open (no EOF) must not hang the tool.
    return new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, terminal: false });
      let done = false;
      const finish = (v: string): void => {
        if (done) return;
        done = true;
        rl.close();
        resolve(v);
      };
      rl.once('line', finish);
      rl.once('close', () => finish(''));
    });
  }
  // terminal: prompt on stderr, no echo
  return new Promise((resolve) => {
    process.stderr.write('Password: ');
    const rl = createInterface({ input: process.stdin, terminal: true });
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => undefined;
    rl.question('', (answer) => {
      process.stderr.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<number> {
  // The allow-list comes from the process environment only: a stray .env in the current directory must not widen where this tool may connect
  const adminDbHosts = process.env.WB_ADMIN_DB_HOSTS;
  if (existsSync('.env')) process.loadEnvFile('.env');
  const given: Record<string, string> = {};
  let ifMissing = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--if-missing') {
      ifMissing = true;
      continue;
    }
    const m = /^--(email|name)(?:=(.*))?$/.exec(argv[i]);
    if (!m) {
      console.error(USAGE);
      return 2;
    }
    given[m[1]] = m[2] ?? argv[++i] ?? '';
  }
  if (!given.email) {
    console.error(USAGE);
    return 2;
  }
  const password = await readPassword();
  if (!password) {
    console.error('no password: pipe it on stdin');
    return 2;
  }
  // Not the whole app env: an operator on the database host has only these two (the rest is the service's)
  const { BETTER_AUTH_SECRET: secret, AUTH_DB_URL: dbUrl } = process.env;
  if (!secret || secret.length < 32 || !dbUrl) {
    console.error('BETTER_AUTH_SECRET (32+ characters) and AUTH_DB_URL are required');
    return 1;
  }
  const baseURL = (process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003').replace(/\/+$/, '');
  const cfg: IdentityConfig = { secret, dbUrl, baseURL, issuer: `${baseURL}/v1/auth`, trustedOrigins: [], secureCookies: false };
  const r = await createVerifiedUser(cfg, { email: given.email, name: given.name ?? '', password, ifMissing }, { WB_ADMIN_DB_HOSTS: adminDbHosts, PGHOST: process.env.PGHOST });
  if (r.hostRule) console.error(`database host allowed by: ${r.hostRule}`);
  (r.code === 0 ? console.log : console.error)(r.message);
  return r.code;
}

// Whatever happens (a stalled stdin, a database that never answers), the tool ends: it never hangs a provisioning run.
setTimeout(() => {
  console.error('timed out');
  process.exit(1);
}, 60_000).unref();

main().then((code) => process.exit(code), (e: Error) => {
  console.error(`failed: ${e.message}`);
  process.exit(1);
});
