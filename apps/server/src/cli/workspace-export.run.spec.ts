import { USAGE, URL_VARIABLE, parseArgs, runCli, sourceUrl } from './workspace-export.run';

describe('[tenancy] workspace-export arguments', () => {
  it('takes the three values and the one flag, in any order', () => {
    expect(parseArgs(['--out', '/x', '--source', 'wb', '--workspace', 'acme', '--allow-active-runs'])).toEqual({ source: 'wb', workspace: 'acme', out: '/x', allowActiveRuns: true, allowActive: false });
    expect(parseArgs(['--source', 'wb', '--workspace', 'acme', '--out', '/x'])).toEqual({ source: 'wb', workspace: 'acme', out: '/x', allowActiveRuns: false, allowActive: false });
  });
  it('takes --allow-active once', () => {
    expect(parseArgs(['--source', 'wb', '--workspace', 'a', '--out', '/x', '--allow-active'])).toMatchObject({ allowActive: true, allowActiveRuns: false });
    expect(parseArgs(['--source', 'wb', '--workspace', 'a', '--out', '/x', '--allow-active', '--allow-active'])).toBeNull();
  });
  it.each([
    [[]],
    [['--source', 'wb', '--workspace', 'acme']],
    [['--source', 'wb', '--workspace', '--out', '/x']],
    [['--source', 'wb', '--source', 'wb2', '--workspace', 'a', '--out', '/x']],
    [['--source', 'wb', '--workspace', 'a', '--out', '/x', '--password', 'x']],
    [['--source', 'wb', '--workspace', 'a', '--out', '/x', '--allow-active-runs', '--allow-active-runs']],
  ])('refuses %j', (argv) => {
    expect(parseArgs(argv)).toBeNull();
  });
});

describe('[security] workspace-export connection', () => {
  it('reads the credential from the environment and puts the database of --source in it', () => {
    expect(sourceUrl({ [URL_VARIABLE]: 'postgres://owner:pw@db.example.test:5432/other?sslmode=require' }, 'wb_prod')).toBe('postgres://owner:pw@db.example.test:5432/wb_prod?sslmode=require');
  });
  it('refuses a missing variable and a value that is not a postgres url', () => {
    expect(sourceUrl({}, 'wb')).toBeNull();
    expect(sourceUrl({ [URL_VARIABLE]: 'mysql://x/y' }, 'wb')).toBeNull();
    expect(sourceUrl({ [URL_VARIABLE]: 'not a url' }, 'wb')).toBeNull();
  });
  it('prints the usage and exits 2 without a connection when the arguments are wrong or the variable is missing', async () => {
    expect(await runCli(['--source', 'wb'], {})).toEqual({ code: 2, out: [], err: [USAGE] });
    const r = await runCli(['--source', 'wb', '--workspace', 'a', '--out', '/nowhere'], {});
    expect(r.code).toBe(2);
    expect(r.err[0]).toContain(URL_VARIABLE);
  });
  it('prints the usage on stdout and exits 0 for --help, without needing the variable', async () => {
    expect(await runCli(['--help'], {})).toEqual({ code: 0, out: [USAGE], err: [] });
    expect(USAGE).toMatch(/Exit codes/);
  });
  it('shows no part of the connection string when the connection fails', async () => {
    const r = await runCli(['--source', 'wb', '--workspace', 'a', '--out', '/nowhere'], { [URL_VARIABLE]: 'postgres://owner:s3cretpw@127.0.0.1:1/x' });
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/^failed: /);
    expect(r.err.join('\n')).not.toMatch(/s3cretpw|owner|127\.0\.0\.1/);
  });
});
