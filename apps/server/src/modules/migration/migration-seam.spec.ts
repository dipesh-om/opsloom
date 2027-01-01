import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// CE-M1: the `migration` write origin is reachable only through `modules/migration/**` (which checks the owner's window and
// the migration key before minting a `MigrationWriteToken`). No other source file may mint a token or name the origin as an
// argument. Test files are excluded.

function tsSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...tsSourceFiles(p));
    else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

describe('[security] migration origin seam', () => {
  const src = join(__dirname, '..', '..');
  const migrationDir = __dirname;
  const outside = tsSourceFiles(src).filter((f) => !f.startsWith(migrationDir) && !f.endsWith('migration-token.ts'));

  test('only modules/migration mints a MigrationWriteToken', () => {
    const offenders = outside.filter((f) => /\bmintMigrationToken\b/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  test('no other module builds a MigrationWriteToken any other way', () => {
    const offenders = outside.filter((f) => /MigrationWriteToken\s*(\.\s*create|as\s+unknown)|new\s+MigrationWriteToken/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  test("no other module names the 'migration' origin as a value", () => {
    const offenders = outside.filter((f) => /origin\s*:\s*['"]migration['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  test("no other module passes the 'migration' origin to a row write", () => {
    const offenders = outside.filter((f) => /['"]migration['"]\s*,\s*[\w.]*actor/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
