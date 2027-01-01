import { USAGE, parseArgs, runCli } from './workspace-files.run';

const W = '11111111-1111-4111-8111-111111111111';

describe('[tenancy] workspace-files arguments', () => {
  it('takes the workspace id, the list, one --bucket pair per bucket and the one flag, in any order', () => {
    expect(parseArgs(['--bucket', 'table-files=/s:/t', '--list', 'f.json', '--workspace', W, '--bucket', 'inflow-imports=/s2:/t2', '--execute'])).toEqual({
      workspace: W,
      list: 'f.json',
      buckets: [
        { name: 'table-files', source: '/s', target: '/t' },
        { name: 'inflow-imports', source: '/s2', target: '/t2' },
      ],
      execute: true,
    });
  });
  it('--from and --to are the pair of table-files; the run is a dry run unless --execute is given', () => {
    expect(parseArgs(['--from', 'src-bucket', '--to', 'dst-bucket', '--list', 'f.json', '--workspace', W])).toEqual({
      workspace: W,
      list: 'f.json',
      buckets: [{ name: 'table-files', source: 'src-bucket', target: 'dst-bucket' }],
      execute: false,
    });
  });
  it.each([
    [[]],
    [['--list', 'f.json', '--workspace', W]],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'table-files=onlyone']],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'other=/s:/t']],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'table-files=/s:/t', '--bucket', 'table-files=/s:/t']],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'table-files=/s:/t', '--from', 'a', '--to', 'b']],
    [['--list', 'f.json', '--workspace', W, '--from', 'a']],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'table-files=/s:/t', '--token', 'x']],
    [['--list', 'f.json', '--workspace', W, '--bucket', 'table-files=/s:/t', '--execute', '--execute']],
    [['--list', 'f.json', '--workspace', 'not-a-uuid', '--bucket', 'table-files=/s:/t']],
  ])('refuses %j', (argv) => {
    expect(parseArgs(argv)).toBeNull();
  });
  it('prints the usage and exits 2 for wrong arguments and 0 for --help', async () => {
    expect(await runCli(['--list'], {})).toEqual({ code: 2, out: [], err: [USAGE] });
    expect(await runCli(['--help'], {})).toEqual({ code: 0, out: [USAGE], err: [] });
    expect(USAGE).toMatch(/Exit codes/);
    expect(USAGE).not.toMatch(/--(password|token|key|secret)/);
  });
});

describe('[security] workspace-files output', () => {
  it('shows no path, directory or bucket name of the arguments when the list cannot be read', async () => {
    const r = await runCli(['--workspace', W, '--list', '/nowhere/secret-list.json', '--bucket', 'table-files=/srv/private-src:/srv/private-dst'], { STORAGE_BACKEND: 'local' });
    expect(r.code).toBe(1);
    expect([...r.out, ...r.err].join('\n')).not.toMatch(/nowhere|secret-list|private-src|private-dst/);
  });
  it('refuses a list that is not a json array of entries, with the code and no content', async () => {
    const r = await runCli(['--workspace', W, '--list', 'x.json', '--bucket', 'table-files=/s:/t'], { STORAGE_BACKEND: 'local' }, async () => '{"bucket":"table-files","path":"leaky-name"}');
    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toMatch(/files_list_invalid/);
    expect(r.err.join('\n')).not.toMatch(/leaky-name/);
  });
});
