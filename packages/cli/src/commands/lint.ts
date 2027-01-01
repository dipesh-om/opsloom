import { lintPackage, parsePackage, scanSecrets } from '@wb/config-format';
import type { Issue } from '@wb/config-format';
import { statSync } from 'node:fs';
import { readPackageDir } from '../fs-package.ts';
import { CliError, clean, type ExitCode, table, type Out } from '../output.ts';

/** Findings carry a file path, a code and a message that names no value (secret findings carry where and why only). */
export function lint(out: Out, opts: { dir: string; strict: boolean }): ExitCode {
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
  const issues: Issue[] = [...parsed.issues, ...lintPackage(parsed.model), ...scanSecrets(files)];
  const errors = issues.filter((i) => i.severity === 'error').length;
  const rows = issues.map((i) => ({ path: clean(i.path, 300), code: i.code, severity: i.severity, message: clean(i.message, 400) }));
  const human = rows.length === 0 ? [`OK: ${files.size} files, no findings.`] : [...table(['PATH', 'SEVERITY', 'CODE', 'MESSAGE'], rows.map((r) => [r.path, r.severity, r.code, r.message])), '', `${errors} errors, ${rows.length - errors} warnings in ${files.size} files.`];
  if (errors > 0) {
    out.info(human.join('\n'));
    return out.fail(1, `lint failed: ${errors} errors`, { command: 'lint', files: files.size, findings: rows }, 'lint');
  }
  if (opts.strict && rows.length > 0) {
    out.info(human.join('\n'));
    return out.fail(2, `lint found ${rows.length} warnings (--strict)`, { command: 'lint', files: files.size, findings: rows }, 'lint');
  }
  out.result({ command: 'lint', files: files.size, findings: rows }, human);
  return 0;
}
