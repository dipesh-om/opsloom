import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// 02-interfaces.md §3 RowsModule (Rev 7 H10): A never reads `workflow_runs` — run data comes through D's
// `RUN_SUMMARY` port (`modules/rows/ports.ts`). This pins that promise for every source file this track owns
// (`modules/rows/**`, `modules/tables/**`); test files are excluded (this file itself would otherwise match its own
// description of the rule).

const TARGET = 'workflow_runs';

function tsSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) {
      out.push(...tsSourceFiles(p));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) {
      out.push(p);
    }
  }
  return out;
}

describe('[rows] no reads of workflow_runs', () => {
  test('no source file under modules/rows or modules/tables mentions workflow_runs', () => {
    const dirs = [join(__dirname, '..', 'rows'), join(__dirname, '..', 'tables')];
    const offenders: string[] = [];
    for (const dir of dirs) {
      for (const file of tsSourceFiles(dir)) {
        if (readFileSync(file, 'utf8').includes(TARGET)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
