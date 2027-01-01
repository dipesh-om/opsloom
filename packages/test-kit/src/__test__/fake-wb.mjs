#!/usr/bin/env node
// A fake `wb` for the kit's tests: reports the call to the fake platform (so order is one sequence), logs argv and env names to <dir>/.fake-wb-log, answers like `wb --json`.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const at = (flag) => argv[argv.indexOf(flag) + 1];
const env = at('--env');
const dir = at('--dir');
const up = (env ?? '').toUpperCase();
const server = process.env[`WB_SERVER_${up}`];
const key = process.env[`WB_API_KEY_${up}`];
appendFileSync(join(dir, '.fake-wb-log'), `${JSON.stringify({ argv, keyInArgv: key !== undefined && argv.some((a) => a.includes(key)), keyInEnv: key !== undefined, envNames: Object.keys(process.env).sort() })}\n`);
if (server) await fetch(`${server}/__wb/${argv[0]}`, { method: 'POST', headers: { authorization: `Bearer ${key}` } }).catch(() => undefined);
if (argv[0] === 'explode') {
  console.log(JSON.stringify({ ok: false, error: { exit: 1, reason: 'server_error', message: 'Asha Testcase failed' } }));
  process.exit(1);
}
if (argv[0] === 'plan') console.log(JSON.stringify({ ok: true, command: 'plan', env, plan: { id: 'p1', blocked: false } }));
else if (argv[0] === 'apply') console.log(JSON.stringify({ ok: true, command: 'apply', env, deployment: { id: 'd1', planId: at('--plan') } }));
else console.log(JSON.stringify({ ok: true }));
