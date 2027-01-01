import { USAGE, URL_VARIABLE, knownKeks, parseArgs, runCli, targetUrl } from './workspace-import.run';

const BASE = ['--target', 'wb', '--in', '/x', '--slug', 'acme', '--name', 'Acme'];

describe('[tenancy] workspace-import arguments', () => {
  it('takes the four values, the optional key and the flags, in any order', () => {
    expect(parseArgs(['--name', 'Acme', '--in', '/x', '--slug', 'acme', '--target', 'wb', '--key', 'acme_2', '--execute', '--allow-active-runs', '--allow-active-export'])).toEqual({
      target: 'wb',
      in: '/x',
      slug: 'acme',
      name: 'Acme',
      key: 'acme_2',
      execute: true,
      allowActiveRuns: true,
      allowActiveExport: true,
    });
    expect(parseArgs(BASE)).toEqual({ target: 'wb', in: '/x', slug: 'acme', name: 'Acme', execute: false, allowActiveRuns: false, allowActiveExport: false });
  });
  it.each([
    [[]],
    [BASE.slice(0, 6)],
    [[...BASE, '--execute', '--execute']],
    [[...BASE, '--key']],
    [[...BASE, '--key', '--execute']],
    [[...BASE, '--target', 'wb2']],
    [[...BASE, '--password', 'x']],
  ])('refuses %j', (argv) => {
    expect(parseArgs(argv)).toBeNull();
  });
});

describe('[security] workspace-import connection', () => {
  it('reads the credential from the environment and puts the database of --target in it', () => {
    expect(targetUrl({ [URL_VARIABLE]: 'postgres://owner:pw@db.example.test:5432/other?sslmode=require' }, 'wb_new')).toBe('postgres://owner:pw@db.example.test:5432/wb_new?sslmode=require');
  });
  it('refuses a missing variable and a value that is not a postgres url', () => {
    expect(targetUrl({}, 'wb')).toBeNull();
    expect(targetUrl({ [URL_VARIABLE]: 'mysql://x/y' }, 'wb')).toBeNull();
  });
  it('prints the usage and exits 2 without a connection when the arguments are wrong or the variable is missing', async () => {
    expect(await runCli(['--target', 'wb'], {})).toEqual({ code: 2, out: [], err: [USAGE] });
    const r = await runCli(BASE, {});
    expect(r.code).toBe(2);
    expect(r.err[0]).toContain(URL_VARIABLE);
  });
  it('prints the usage on stdout and exits 0 for --help, and documents the dry run and the suspended export', async () => {
    expect(await runCli(['--help'], {})).toEqual({ code: 0, out: [USAGE], err: [] });
    expect(USAGE).toContain('--execute');
    expect(USAGE).toContain('--allow-active-export');
    expect(USAGE).toContain('suspended');
  });
  it('exits 1 with the class of the failure only when the connection fails (no connection string in the output)', async () => {
    const r = await runCli(BASE, { [URL_VARIABLE]: 'postgres://owner:s3cr3t@127.0.0.1:1/x' });
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).not.toContain('s3cr3t');
  });
});

describe('[tenancy] workspace-import key names', () => {
  it('always knows the dev key (the one source v1 supports), and the key a KMS configuration names, and nothing else', () => {
    expect(knownKeks({ SECRETS_KEK: 'local' })).toEqual(['local:v1']);
    expect(knownKeks({ SECRETS_KEK: 'gcp-kms://projects/p/locations/l/keyRings/r/cryptoKeys/k' })).toEqual(['local:v1', 'projects/p/locations/l/keyRings/r/cryptoKeys/k']);
    expect(knownKeks({})).toEqual(['local:v1']);
    expect(knownKeks({ SECRETS_KEK: 'other' })).toEqual(['local:v1']);
  });
  it('names SECRETS_KEK and the dev key in the usage text, and the role remedy', () => {
    expect(USAGE).toContain('SECRETS_KEK');
    expect(USAGE).toContain('local:v1');
    expect(USAGE).toContain('role_taken');
  });
});
