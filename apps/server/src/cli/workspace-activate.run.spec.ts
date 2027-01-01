import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadManifest } from './workspace-move/activate';
import { MoveError } from './workspace-move/errors';
import { USAGE, checkToken, parseSubArgs, readSessionFile, resumeThroughRoute, runCli, serverUrlOk } from './workspace-import.run';

const WS = '0192f6a0-0000-7000-8000-000000000001';
const SHA = 'a'.repeat(64);
const ACTIVATE = ['activate', '--target', 'wb', '--workspace', WS, '--in', '/x', '--manifest-sha256', SHA, '--accept-overdue', '0'];

describe('[tenancy] workspace-import activate arguments', () => {
  it('takes exactly the flags of each subcommand', () => {
    expect(parseSubArgs(['refresh-views', '--target', 'wb', '--workspace', WS])).toEqual({ command: 'refresh-views', target: 'wb', workspace: WS, execute: false });
    expect(parseSubArgs([...ACTIVATE, '--session-file', '/s', '--execute'])).toEqual({
      command: 'activate', target: 'wb', workspace: WS, in: '/x', manifestSha256: SHA, acceptOverdue: 0, sessionFile: '/s', execute: true,
    });
  });
  it.each([
    [['activate', '--target', 'wb', '--workspace', WS]],
    [ACTIVATE.filter((a) => a !== '--manifest-sha256' && a !== SHA)],
    [[...ACTIVATE, '--token', 'x']],
    [[...ACTIVATE, '--accept-overdue', '1']],
    [[...ACTIVATE, '--dry-run']],
    [['activate', ...ACTIVATE.slice(1, -1), '--accept-overdue', '-1']],
    [['refresh-views', '--target', 'wb', '--workspace', WS, '--execute']],
    [['refresh-views', '--target', 'wb']],
  ])('refuses %j', (argv) => {
    expect(parseSubArgs(argv)).toBeNull();
  });
  it('exits 2 with the usage for wrong arguments, and without the server variable or a session file before connecting', async () => {
    expect(await runCli(['activate', '--target', 'wb'], {})).toEqual({ code: 2, out: [], err: [USAGE] });
    const env = { WB_IMPORT_DATABASE_URL: 'postgres://u@localhost:1/x' };
    const go = [...ACTIVATE, '--execute'];
    expect((await runCli(go, env)).code).toBe(2);
    expect((await runCli(go, { ...env, WB_ACTIVATE_SERVER_URL: 'http://staging.example.com' })).code).toBe(2); // http to a remote host
    expect((await runCli([...go, '--session-file', '/nowhere'], { ...env, WB_ACTIVATE_SERVER_URL: 'https://x.example.com' })).code).toBe(1); // no such session file
  });
  it('accepts https and http on loopback only', () => {
    for (const ok of ['https://staging.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000']) expect(serverUrlOk(ok)).toBe(true);
    for (const bad of ['http://staging.example.com', 'ftp://localhost', 'localhost', 'http://127.0.0.1.evil.com']) expect(serverUrlOk(bad)).toBe(false);
  });
  it('judges the token before anything is queued: a JWT that is aal2 and not about to expire', () => {
    const jwt = (c: object): string => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
    const now = Date.now();
    expect(() => checkToken(jwt({ exp: now / 1000 + 3600, aal: 'aal2' }), now)).not.toThrow();
    for (const bad of [jwt({ exp: now / 1000 + 3600, aal: 'aal1' }), jwt({ exp: now / 1000 + 30, aal: 'aal2' }), jwt({ aal: 'aal2' }), 'opaque-token']) {
      expect(() => checkToken(bad, now)).toThrow(MoveError);
    }
  });
});

describe('[tenancy] workspace-import activate session file and route', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-activate-'));
  const file = (mode: number, text: string): string => {
    const f = path.join(dir, `s${mode}-${text.length}`);
    writeFileSync(f, text);
    chmodSync(f, mode);
    return f;
  };
  it('reads a 0400 file and refuses any other mode, an empty file and a missing one, without the token in the message', async () => {
    expect(await readSessionFile(file(0o400, 'tok-en\n'))).toBe('tok-en');
    for (const bad of [file(0o644, 'secret-token'), file(0o600, 'secret-token'), file(0o400, ''), path.join(dir, 'missing')]) {
      const e = await readSessionFile(bad).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(MoveError);
      expect((e as MoveError).code).toBe('session_file');
      expect((e as MoveError).message).not.toContain('secret-token');
    }
  });
  it('posts the resume with the token and answers the status; a refusal or an unreachable server is resume_failed and never echoes the token', async () => {
    const seen: { url: string; auth: string }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).authorization! });
      return new Response(JSON.stringify({ status: 'active' }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await resumeThroughRoute('http://s/', 'tok', ok)(WS)).toBe('active');
    expect(seen).toEqual([{ url: `http://s/v1/platform/workspaces/${WS}/resume`, auth: 'Bearer tok' }]);
    const denied = (async () => new Response(JSON.stringify({ code: 'aal2_required' }), { status: 403 })) as unknown as typeof fetch;
    const down = (async () => {
      throw new Error('connect ECONNREFUSED tok');
    }) as unknown as typeof fetch;
    for (const f of [denied, down]) {
      const e = await resumeThroughRoute('http://s', 'tok', f)(WS).catch((x: unknown) => x);
      expect((e as MoveError).code).toBe('resume_failed');
      expect((e as MoveError).message).not.toContain('tok');
    }
    expect(((await resumeThroughRoute('http://s', 'tok', denied)(WS).catch((x: unknown) => x)) as MoveError).message).toContain('aal2_required');
  });
});

describe('[tenancy] workspace-import activate manifest hash', () => {
  it('refuses a malformed hash, a missing manifest, and a manifest whose hash is not the one given, before anything else is read', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wb-activate-m-'));
    const body = JSON.stringify({ formatVersion: 1, workspaceId: WS });
    writeFileSync(path.join(dir, 'manifest.json'), body);
    const code = async (d: string, sha: string): Promise<string> => ((await loadManifest(d, sha, WS).catch((x: unknown) => x)) as MoveError).code;
    expect(await code(dir, 'nothex')).toBe('bad_arguments');
    expect(await code(path.join(dir, 'nowhere'), SHA)).toBe('export_damaged');
    expect(await code(dir, SHA)).toBe('manifest_hash_differs');
    // the right hash gets past the hash check (the directory then fails its own verification: it is not a whole export)
    expect(await code(dir, createHash('sha256').update(body).digest('hex'))).toBe('export_damaged');
  });
});
