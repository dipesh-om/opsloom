import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { Io } from './io.ts';
import { run } from './main.ts';
import { startTestServer, type TestServer } from './test-server.ts';

// Fictional values, built at run time (obviously fake; never a real credential).
const KEY = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
const VALUE = `fake-secret-${'x'.repeat(8)}-${'7'.repeat(6)}`;

let srv: TestServer;
let tmp: string;
before(async () => {
  srv = await startTestServer(KEY);
});
after(async () => {
  await srv.close();
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wb-secrets-'));
  srv.requests.length = 0;
  srv.fail = null;
  srv.secrets = {};
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const pkg = (): string => {
  const dir = join(tmp, 'pkg');
  mkdirSync(join(dir, 'environments'), { recursive: true });
  writeFileSync(join(dir, 'environments', 'dev.yaml'), `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\n`);
  return dir;
};

interface Run { code: number; out: string; err: string }
async function wb(argv: string[], stdin?: string | Io['stdin'], env: Record<string, string> = { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url }): Promise<Run> {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: { write: (s) => ((out += s), true) },
    stderr: { write: (s) => ((err += s), true) },
    stdin: typeof stdin === 'object' ? stdin : Readable.from(stdin === undefined ? [] : [stdin]),
    env,
    cwd: tmp,
    home: join(tmp, 'home'),
    platform: 'linux',
    keychain: false,
  };
  const code = await run(argv, io);
  return { code, out, err };
}
const sent = (): string[] => srv.requests.map((r) => `${r.method} ${r.url}`);
const noValue = (r: Run): void => {
  assert.ok(!r.out.includes(VALUE) && !r.err.includes(VALUE), 'the value is not in the output');
  assert.ok(!r.out.includes(KEY) && !r.err.includes(KEY), 'the key is not in the output');
};

/** Asserts the command exited 0; a failure shows what it printed, so a CI log names the cause. */
function expectOk(r: { code: number; out: string; err: string }): void {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.err}\nstdout: ${r.out}`);
}

describe('[platform] wb secrets', () => {
  it('wb secrets set refuses a value passed as an argument', async () => {
    const dir = pkg();
    for (const argv of [['secrets', 'set', 'EXAMPLE_KEY', VALUE], ['secrets', 'set', 'EXAMPLE_KEY', `--value=${VALUE}`], ['secrets', 'set', 'EXAMPLE_KEY', '--value', VALUE], ['secrets', 'set', `EXAMPLE_KEY=${VALUE}`], ['secrets', 'set', VALUE]]) {
      const r = await wb([...argv, '--env', 'dev', '--dir', dir, '--json'], VALUE);
      assert.equal(r.code, 1, argv.join(' ').replace(VALUE, '<v>'));
      noValue(r);
      assert.equal(JSON.parse(r.out).error.reason, 'usage');
    }
    assert.deepEqual(sent(), [], 'refused before any request');
    assert.deepEqual(srv.secrets, {});
  });

  it('set reads the value from piped stdin, sends it only to the pinned server, and prints no value', async () => {
    const dir = pkg();
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir], `${VALUE}\n`);
    assert.equal(r.code, 0, r.err);
    noValue(r);
    assert.match(r.out, /EXAMPLE_KEY/);
    assert.deepEqual(sent(), ['PUT /v1/workspaces/demo-ws/config/secrets/EXAMPLE_KEY']);
    assert.equal(srv.secrets.EXAMPLE_KEY, VALUE);
    assert.equal(srv.requests[0]!.authorization, `Bearer ${KEY}`);
  });

  it('only one trailing newline is trimmed: other whitespace and a second newline stay', async () => {
    const dir = pkg();
    expectOk(await wb(['secrets', 'set', 'A_ONE', '--env', 'dev', '--dir', dir], `${VALUE}\r\n`));
    assert.equal(srv.secrets.A_ONE, VALUE);
    expectOk(await wb(['secrets', 'set', 'A_TWO', '--env', 'dev', '--dir', dir], ` ${VALUE} \n\n`));
    assert.equal(srv.secrets.A_TWO, ` ${VALUE} \n`);
    expectOk(await wb(['secrets', 'set', 'A_THREE', '--env', 'dev', '--dir', dir], VALUE));
    assert.equal(srv.secrets.A_THREE, VALUE);
  });

  it('an empty value (nothing, or only a newline) is refused before any request', async () => {
    const dir = pkg();
    for (const input of [undefined, '', '\n', '\r\n']) {
      const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], input);
      assert.equal(r.code, 1);
      assert.equal(JSON.parse(r.out).error.reason, 'usage');
    }
    assert.deepEqual(sent(), []);
  });

  it('an invalid name is refused locally and not echoed; a value over the cap is refused locally', async () => {
    const dir = pkg();
    const bad = await wb(['secrets', 'set', 'lower_case', '--env', 'dev', '--dir', dir, '--json'], VALUE);
    assert.equal(bad.code, 1);
    assert.ok(!bad.out.includes('lower_case'));
    const big = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], 'y'.repeat(20 * 1024));
    assert.equal(big.code, 1);
    assert.deepEqual(sent(), []);
  });

  it('set needs --env and takes exactly one name', async () => {
    const dir = pkg();
    assert.equal((await wb(['secrets', 'set', 'EXAMPLE_KEY', '--dir', dir], VALUE)).code, 1);
    assert.equal((await wb(['secrets', 'set', '--env', 'dev', '--dir', dir], VALUE)).code, 1);
    assert.equal((await wb(['secrets', '--env', 'dev', '--dir', dir], VALUE)).code, 1);
    assert.equal((await wb(['secrets', 'rotate', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir], VALUE)).code, 1);
    assert.deepEqual(sent(), []);
  });

  it('an unknown flag exits 1 and the value is not echoed', async () => {
    const dir = pkg();
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--bogus'], VALUE);
    assert.equal(r.code, 1);
    noValue(r);
    assert.deepEqual(sent(), []);
    const l = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir, '--strict']);
    assert.equal(l.code, 1);
  });

  it('a server refusal exits 1 with a reason and the message carries no value or key', async () => {
    const dir = pkg();
    srv.fail = { status: 403, message: 'This route needs an API key with the config:apply scope' };
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'auth_refused');
    noValue(r);
  });

  it('a 403 for a key whose creator is gone says so and does not blame the scope', async () => {
    const dir = pkg();
    srv.fail = { status: 403, message: 'The creator of this API key is no longer able to act in this workspace', details: { reason: 'key_creator_unavailable' } };
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE);
    assert.equal(r.code, 1);
    const e = JSON.parse(r.out).error;
    assert.equal(e.reason, 'auth_refused');
    assert.match(e.message, /creator/);
    assert.doesNotMatch(e.message, /lacks the needed scope/);
    noValue(r);
  });

  it('a 403 shows the server code and message, not a guess about the scope', async () => {
    const dir = pkg();
    writeFileSync(join(dir, 'environments', 'dev.yaml'), `key: dev\nserver: ${srv.url}\nworkspace: 0b0b0b0b-0000-4000-8000-000000000001\nlock: open\n`);
    srv.fail = { status: 403, code: 'forbidden', message: 'This route needs an API key with the config:apply scope' };
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE);
    const e = JSON.parse(r.out).error;
    assert.match(e.message, /403 forbidden: This route needs an API key with the config:apply scope/);
    assert.doesNotMatch(e.message, /lacks the needed scope/);
    assert.doesNotMatch(e.message, /by id/);
    noValue(r);
  });

  it('a 403 on a workspace route that names a slug adds the by-id hint', async () => {
    const dir = pkg();
    srv.fail = { status: 403, code: 'forbidden', message: 'This API key cannot act in that workspace' };
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE);
    const e = JSON.parse(r.out).error;
    assert.match(e.message, /403 forbidden: This API key cannot act in that workspace \(API keys must name the workspace by id\)/);
    noValue(r);
  });

  it('a 403 whose body is not JSON, or is empty, still names the status and carries no key', async () => {
    const dir = pkg();
    for (const raw of ['<html>Forbidden</html>', '']) {
      srv.fail = { status: 403, message: '', raw };
      const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE);
      assert.equal(r.code, 1);
      const e = JSON.parse(r.out).error;
      assert.equal(e.reason, 'auth_refused');
      assert.match(e.message, /answered 403/);
      assert.doesNotMatch(e.message, /html|Forbidden/);
      noValue(r);
    }
  });

  it('the key is only sent to the pinned origin: without the pin the command is refused before any request', async () => {
    const dir = pkg();
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], VALUE, { WB_API_KEY_DEV: KEY });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'credentials');
    noValue(r);
    assert.deepEqual(sent(), []);
  });

  it('list prints names only, and --json has name, set, updatedBy, updatedAt and no value', async () => {
    const dir = pkg();
    srv.secrets = { EXAMPLE_KEY: VALUE, OTHER_KEY: VALUE };
    const r = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir], undefined);
    assert.equal(r.code, 0, r.err);
    noValue(r);
    assert.match(r.out, /EXAMPLE_KEY/);
    assert.match(r.out, /OTHER_KEY/);
    const j = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir, '--json']);
    expectOk(j);
    noValue(j);
    const body = JSON.parse(j.out) as { command: string; secrets: { name: string; set: boolean; updatedBy: string | null; updatedAt: string | null }[] };
    assert.deepEqual(body.secrets.map((s) => s.name), ['EXAMPLE_KEY', 'OTHER_KEY']);
    assert.ok(body.secrets.every((s) => s.set === true && Object.keys(s).sort().join() === 'name,set,updatedAt,updatedBy'));
    assert.deepEqual(sent(), ['GET /v1/workspaces/demo-ws/config/secrets', 'GET /v1/workspaces/demo-ws/config/secrets']);
  });

  it('list refuses a server answer that carries a value field, without printing it', async () => {
    const dir = pkg();
    srv.secretsRaw = [{ name: 'EXAMPLE_KEY', set: true, updatedBy: null, updatedAt: null, value: VALUE }];
    const r = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir, '--json']);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.out).error.reason, 'protocol');
    noValue(r);
    srv.secretsRaw = undefined;
  });

  it('a hidden prompt on a TTY: the typed value is not echoed and the prompt is on stderr', async () => {
    const dir = pkg();
    const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true, setRawMode: () => undefined });
    const p = wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir], stdin);
    await new Promise((r) => setTimeout(r, 20));
    stdin.push(`${VALUE}\r`);
    const r = await p;
    assert.equal(r.code, 0, r.err);
    noValue(r);
    assert.match(r.err, /EXAMPLE_KEY/);
    assert.equal(srv.secrets.EXAMPLE_KEY, VALUE);
  });
  it('a hidden prompt refuses a paste with more data after the first newline: exit 1, nothing stored, stdin is the way for multi-line values', async () => {
    const dir = pkg();
    const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true, setRawMode: () => undefined });
    const p = wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], stdin);
    await new Promise((r) => setTimeout(r, 20));
    stdin.push(`${VALUE}\nsecond-line-${'z'.repeat(8)}\r`);
    const r = await p;
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error.message, /stdin/);
    noValue(r);
    assert.ok(!r.out.includes('second-line') && !r.err.includes('second-line'));
    assert.deepEqual(sent(), []);
    assert.deepEqual(srv.secrets, {});
  });

  const QUIET_ENV = (): Record<string, string> => ({ WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url, WB_PROMPT_QUIET_MS: '60' });
  const tty = (): Readable & { isTTY: boolean } => Object.assign(new Readable({ read() {} }), { isTTY: true, setRawMode: () => undefined });

  it('a paste split across two chunks, the first ending right after the first newline, is refused: exit 1, no request, nothing stored', async () => {
    const dir = pkg();
    for (const first of [`${VALUE}\n`, `${VALUE}\r`, `${VALUE}\r\n`]) {
      const stdin = tty();
      const p = wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], stdin, QUIET_ENV());
      await new Promise((r) => setTimeout(r, 20));
      stdin.push(first);
      await new Promise((r) => setTimeout(r, 15));
      stdin.push(`second-line-${'z'.repeat(8)}\n`);
      const r = await p;
      assert.equal(r.code, 1, JSON.stringify(first.slice(-2)));
      assert.match(JSON.parse(r.out).error.message, /stdin/);
      noValue(r);
      assert.ok(!r.out.includes('second-line') && !r.err.includes('second-line'));
    }
    assert.deepEqual(sent(), []);
    assert.deepEqual(srv.secrets, {});
  });

  it('a lone CR then LF in separate chunks is one line ending: accepted', async () => {
    const dir = pkg();
    const stdin = tty();
    const p = wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir], stdin, QUIET_ENV());
    await new Promise((r) => setTimeout(r, 20));
    stdin.push(`${VALUE}\r`);
    await new Promise((r) => setTimeout(r, 15));
    stdin.push('\n');
    expectOk(await p);
    assert.equal(srv.secrets.EXAMPLE_KEY, VALUE);
  });

  it('the argv refusal says a value typed on the command line is in shell history, and echoes nothing', async () => {
    const dir = pkg();
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', VALUE, '--env', 'dev', '--dir', dir, '--json'], VALUE);
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error.message, /history/);
    noValue(r);
  });

  it('a hidden prompt accepts a value followed by CRLF', async () => {
    const dir = pkg();
    const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true, setRawMode: () => undefined });
    const p = wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir], stdin);
    await new Promise((r) => setTimeout(r, 20));
    stdin.push(`${VALUE}\r\n`);
    expectOk(await p);
    assert.equal(srv.secrets.EXAMPLE_KEY, VALUE);
  });

  it('list adds the names declared in environments/<env>.yaml secrets: as set:false', async () => {
    const dir = pkg();
    writeFileSync(join(dir, 'environments', 'dev.yaml'), `key: dev\nserver: ${srv.url}\nworkspace: demo-ws\nlock: open\nsecrets:\n  - EXAMPLE_KEY\n  - DECLARED_ONLY\n`);
    srv.secrets = { EXAMPLE_KEY: VALUE, OTHER_KEY: VALUE };
    const j = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir, '--json']);
    assert.equal(j.code, 0, j.err);
    const body = JSON.parse(j.out) as { secrets: { name: string; set: boolean; updatedBy: string | null; updatedAt: string | null }[] };
    assert.deepEqual(body.secrets.map((x) => [x.name, x.set]), [['DECLARED_ONLY', false], ['EXAMPLE_KEY', true], ['OTHER_KEY', true]]);
    assert.deepEqual(body.secrets[0], { name: 'DECLARED_ONLY', set: false, updatedBy: null, updatedAt: null });
    const t = await wb(['secrets', 'list', '--env', 'dev', '--dir', dir]);
    assert.match(t.out, /DECLARED_ONLY\s+no/);
  });

  it('piped input that is not valid UTF-8 is refused before any request, without echo', async () => {
    const dir = pkg();
    const bad = Readable.from([Buffer.concat([Buffer.from('abc'), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from('\n')])]);
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], bad);
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error.message, /UTF-8/);
    assert.deepEqual(sent(), []);
  });

  it('piped input that never ends is given up on after the stdin timeout', async () => {
    const dir = pkg();
    const stdin = new Readable({ read() {} });
    const r = await wb(['secrets', 'set', 'EXAMPLE_KEY', '--env', 'dev', '--dir', dir, '--json'], stdin, { WB_API_KEY_DEV: KEY, WB_SERVER_DEV: srv.url, WB_STDIN_TIMEOUT_MS: '150' });
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error.message, /timed out/);
    assert.deepEqual(sent(), []);
  });
});
