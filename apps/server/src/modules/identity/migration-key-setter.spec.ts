import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// (P1) `wb.migration_key` is what lets `private.link_or_create_user` treat a call as the migration caller's, so exactly one place may set
// it: MigrationService#gate, after its own key check. This scans apps/server/src (specs included); the tests under apps/server/test are
// scanned by the members-writer plan's own check.
const SRC = join(__dirname, '..', '..');
const SETTER = ['modules', 'migration', 'migration.service.ts'].join(sep);
// built from parts so that this file does not contain the thing it looks for
const NAME = ['wb', 'migration_key'].join('.');
const SET = new RegExp(`set_config\\(\\s*['"\`]${NAME.replace('.', '\\.')}['"\`]|\\bset\\s+(local\\s+)?${NAME.replace('.', '\\.')}\\b`, 'i');

export function settersIn(files: Array<{ path: string; text: string }>, allowed: string): string[] {
  return files.filter((f) => f.path !== allowed && SET.test(f.text)).map((f) => f.path);
}

function sources(dir: string): Array<{ path: string; text: string }> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|tsx|js|mjs|sql)$/.test(e.name) ? [{ path: relative(SRC, p), text: readFileSync(p, 'utf8') }] : [];
  });
}

describe('[security] wb.migration_key has one setter', () => {
  it('is set nowhere in apps/server/src but migration.service.ts', () => {
    expect(settersIn(sources(SRC), SETTER)).toEqual([]);
  });

  // the guard has to fail when it should: each spelling a second setter could take
  it.each([
    ["select set_config('" + NAME + "', $1, true)"],
    ['sql`select set_config(\n  "' + NAME + '", ${k}, true)`'],
    ['set local ' + NAME + " = 'x'"],
    ['SET ' + NAME + " TO 'x'"],
    ["set_config(`" + NAME + "`, k, true)"],
  ])('catches a second setter written as %s', (text) => {
    expect(settersIn([{ path: 'modules/other/other.service.ts', text }], SETTER)).toEqual(['modules/other/other.service.ts']);
  });

  it('allows the one setter, and ignores a mere read', () => {
    expect(settersIn([{ path: SETTER, text: "set_config('" + NAME + "', k, true)" }], SETTER)).toEqual([]);
    expect(settersIn([{ path: 'modules/other/other.ts', text: "current_setting('" + NAME + "', true)" }], SETTER)).toEqual([]);
  });
});
