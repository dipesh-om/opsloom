import { randomUUID } from 'node:crypto';
import { DevKekRefusal, DevKekUnwrapper, rewrapDevDeks, type DevRewrapOptions } from '../common/secrets/dev-kek-rewrap';

export const USAGE = 'usage: rewrap-dev-kek [--dry-run] [--workspaces <uuid,uuid,...>|-]';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `--workspaces` ids: lowercase uuids only. From stdin (`-`) they may be separated by commas or newlines; blank lines are skipped. */
function parseIds(raw: string, fromStdin: boolean): string[] | null {
  const parts = fromStdin ? raw.split(/[\s,]+/).filter((x) => x !== '') : raw.split(',');
  return parts.length > 0 && parts.every((x) => UUID.test(x)) ? [...new Set(parts)] : null;
}

export interface RewrapCliDeps {
  /** The workspaces that hold a DEK, listed with an owner credential. Not needed (and not called) when `--workspaces` supplies the ids. */
  listWorkspaces?: () => Promise<string[]>;
  /** The whole of stdin, for `--workspaces -`. */
  readStdin?: () => Promise<string>;
  db: DevRewrapOptions['db'];
  store: DevRewrapOptions['store'];
  target: DevRewrapOptions['target'];
  dev?: DevKekUnwrapper;
}

/** The testable body of the CLI: no process access. `out` is what would go to stdout, `err` to stderr; neither holds key material or error messages. */
export async function runCli(argv: string[], deps: RewrapCliDeps): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const usage = { code: 2, out, err: [USAGE] };
  let dryRun = false;
  let ids: string[] | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--workspaces' && ids === null && i + 1 < argv.length) {
      const v = argv[++i];
      if (v === '-' && !deps.readStdin) return usage;
      ids = parseIds(v === '-' ? await deps.readStdin!() : v, v === '-');
      if (!ids) return usage;
    } else return usage;
  }
  try {
    // ids from the caller need no owner credential; without them the old owner-listing path stays, and refuses when it has no lister
    const workspaces = ids ?? (deps.listWorkspaces ? await deps.listWorkspaces() : null);
    if (!workspaces) return { code: 1, out, err: ['refused: no --workspaces ids and no owner database url to list them'] };
    const r = await rewrapDevDeks({ db: deps.db, store: deps.store, target: deps.target, dev: deps.dev ?? new DevKekUnwrapper(), dryRun, requestId: `rewrap-dev-kek:${randomUUID()}`, workspaces });
    out.push(`${dryRun ? 'dry run: ' : ''}workspaces=${r.workspaces} rewrapped=${r.rewrapped} alreadyTarget=${r.alreadyTarget} failed=${r.failed.length}`);
    for (const f of r.failed) err.push(`failed: workspace ${f.workspaceId} version ${f.version < 0 ? 'unknown' : f.version}`);
    return { code: r.failed.length > 0 ? 1 : 0, out, err };
  } catch (e) {
    // A refusal carries fixed text. Anything else is reduced to its class and code: a message or stack could echo a URL or a value.
    if (e instanceof DevKekRefusal) err.push(`refused: ${e.message}`);
    else err.push(`failed: ${e instanceof Error ? e.name : 'Error'}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code).slice(0, 32)}` : ''}`);
    return { code: 1, out, err };
  }
}
