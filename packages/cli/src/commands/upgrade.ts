import { parseYaml, renderYaml } from '@wb/config-format';
import type { PackageFiles } from '@wb/config-format';
import { applyPackageChanges, readPackageDir } from '../fs-package.ts';
import { CliError, clean, type Out } from '../output.ts';

/** The package `formatVersion` this CLI reads and writes. */
export const CLI_FORMAT_VERSION = 1;

/** Rewrites every file of a package from `from` to `from + 1`. It returns the whole package; `wb.yaml`'s version is set by `wb upgrade`, not by the migrator. */
export interface Migrator {
  from: number;
  migrate(files: PackageFiles): PackageFiles;
}

/** Registered migrators, one per step. Empty while the format is at version 1. */
export const MIGRATORS: Migrator[] = [];

const MANIFEST = 'wb.yaml';
const MANIFEST_ORDER = ['name', 'formatVersion', 'minPlatformVersion', 'description'];

export interface UpgradeResult {
  from: number;
  to: number;
  files: PackageFiles;
}

/** The version in `wb.yaml`, or a CliError naming the problem (nothing of the file is echoed). */
function manifestVersion(files: PackageFiles): { value: Record<string, unknown>; version: number } {
  const text = files.get(MANIFEST);
  if (text === undefined) throw new CliError(1, 'wb.yaml not found: run wb upgrade in a package directory', 'config');
  const parsed = parseYaml(text, MANIFEST);
  const value = parsed.value;
  if (parsed.issues.length > 0 || value === null || typeof value !== 'object' || Array.isArray(value)) throw new CliError(1, 'wb.yaml is not valid YAML', 'config');
  const version = (value as Record<string, unknown>).formatVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new CliError(1, 'wb.yaml has no valid formatVersion', 'config');
  return { value: value as Record<string, unknown>, version };
}

/** Runs the migrators from the package's version up to `target`. Pure: a missing step, or a package newer than the CLI, is refused before anything changes. */
export function upgradePackage(files: PackageFiles, migrators: readonly Migrator[], target: number): UpgradeResult {
  const { version } = manifestVersion(files);
  if (version > target) throw new CliError(1, `the package is at formatVersion ${version}, newer than this CLI (${target}): upgrade the CLI`, 'config');
  let current = new Map(files);
  for (let v = version; v < target; v++) {
    const m = migrators.find((x) => x.from === v);
    if (!m) throw new CliError(1, `no migrator from formatVersion ${v} to ${v + 1}: this CLI cannot upgrade the package`, 'config');
    current = new Map(m.migrate(new Map(current)));
    const manifest = manifestVersion(current);
    current.set(MANIFEST, renderYaml({ ...manifest.value, formatVersion: v + 1 }, MANIFEST_ORDER));
  }
  return { from: version, to: target, files: current };
}

/** `wb upgrade`: rewrites the package files in `dir` to this CLI's `formatVersion`. A no-op when they already are at it. */
export function upgrade(out: Out, opts: { dir: string; migrators?: readonly Migrator[]; target?: number }): void {
  const before = readPackageDir(opts.dir);
  const r = upgradePackage(before, opts.migrators ?? MIGRATORS, opts.target ?? CLI_FORMAT_VERSION);
  if (r.from === r.to) {
    out.result({ command: 'upgrade', from: r.from, to: r.to, written: 0, deleted: 0 }, [`Already at formatVersion ${r.to}: nothing to do.`]);
    return;
  }
  const writes: PackageFiles = new Map([...r.files].filter(([p, t]) => before.get(p) !== t));
  const deletes = [...before.keys()].filter((p) => !r.files.has(p));
  const done = applyPackageChanges(opts.dir, writes, deletes);
  out.result({ command: 'upgrade', from: r.from, to: r.to, ...done }, [`Upgraded ${clean(opts.dir, 200)} from formatVersion ${r.from} to ${r.to}: ${done.written} files written, ${done.deleted} removed.`]);
}
