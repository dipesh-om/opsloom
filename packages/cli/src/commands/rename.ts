import { parsePackage, renameInModel, renderPackage } from '@wb/config-format';
import type { PackageFiles, RenameFailure } from '@wb/config-format';
import { statSync } from 'node:fs';
import { applyPackageChanges, readPackageDir } from '../fs-package.ts';
import { CliError, clean, type Out } from '../output.ts';

/** What blocked the rename. The arguments are never repeated: they could be pasted text. */
const WHY: Record<RenameFailure, string> = {
  kind: 'unknown kind (one of table, column, workflow, state, transition, form, function, rule, report, connector, operation, role)',
  invalid: 'the new key is not a valid key, or moves the object to another parent (a column, state, transition or operation keeps its table, workflow or connector)',
  missing: 'nothing with that key exists in the package',
  exists: 'something with the new key already exists in the package',
  reserved: 'the new key is reserved (a SQL word, a Postgres system column, a name the platform generates, or a fixed column)',
  system: 'a system column or role cannot be renamed',
  status: 'a status column belongs to its workflow (its values are state keys): rename the workflow states, or drop and re-create the binding',
};

/**
 * `wb rename <kind> <from> <to>`: local only. The object's key and every reference the package's reference graph reads are rewritten, its files
 * move, and `{kind, from, to}` is appended to `workspace/renames.yaml` (created when absent, never sorted). Files the rename does not change are
 * not touched. The server learns of it on the next push through that journal.
 */
export function rename(out: Out, opts: { dir: string; kind: string; from: string; to: string }): void {
  let isDir = false;
  try {
    isDir = statSync(opts.dir).isDirectory();
  } catch {
    /* reported below */
  }
  if (!isDir) throw new CliError(1, `cannot read the package directory ${clean(opts.dir)}`, 'config');
  const files = readPackageDir(opts.dir);
  if (files.size === 0) throw new CliError(1, 'no package files found', 'config');
  const parsed = parsePackage(files);
  const errors = parsed.issues.filter((i) => i.severity === 'error').length;
  if (errors > 0) throw new CliError(1, `the package has ${errors} errors; fix them first (wb lint)`, 'lint');

  const result = renameInModel(parsed.model, opts.kind, opts.from, opts.to);
  if (!result.ok) throw new CliError(1, `cannot rename: ${WHY[result.reason]}`, 'usage');

  let before: PackageFiles;
  let after: PackageFiles;
  try {
    before = renderPackage(parsed.model);
    after = renderPackage(result.model);
  } catch (e) {
    throw new CliError(1, `cannot rename: ${clean(e instanceof Error ? e.message : 'the result cannot be written', 200)}`, 'usage');
  }
  // only what the rename changed is written, so a file the developer formatted differently stays as it is
  const writes: PackageFiles = new Map([...after].filter(([p, t]) => before.get(p) !== t));
  const deletes = [...before.keys()].filter((p) => !after.has(p));
  const done = applyPackageChanges(opts.dir, writes, deletes);
  out.result(
    { command: 'rename', kind: opts.kind, references: result.references, written: done.written, deleted: done.deleted },
    [`Renamed the ${opts.kind}: ${result.references} references updated, ${done.written} files written, ${done.deleted} deleted, journal entry added.`],
  );
}
