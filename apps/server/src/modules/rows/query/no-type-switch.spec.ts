import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Task 15b (Revision 7 H10, OCP): the query code reads every per-type fact from COLUMN_TYPES. A source scan keeps the
// old habits out: no `case '<built-in type>'`, no comparison of a column's type with a built-in type literal, no lookup
// table indexed by a column's type, and no import of the frozen FILTER_OPS table (a registered type's ops are
// COLUMN_TYPES.get(type).filterOps). Compare-family names (`text_ci`, `numeric`, `date`, ...) are not column types, but
// `case 'date'` and `case 'text'` are indistinguishable from them by pattern, so family dispatch uses lookup tables.

const DIR = __dirname;
const TYPES = 'text|long_text|email|url|phone|number|currency|date|datetime|checkbox|single_select|multi_select|member|link|file|status|auto_number|created_at|updated_at|created_by|updated_by';

function readQuerySources(): { path: string; text: string }[] {
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f) => ({
      path: `modules/rows/query/${f}`,
      // comments may name the forbidden patterns while explaining them
      text: readFileSync(join(DIR, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, ''),
    }));
}

describe('[query] query code does not switch on column types', () => {
  const src = readQuerySources();
  const files = (re: RegExp) => src.filter((f) => re.test(f.text)).map((f) => f.path);

  test('the scan sees the query sources', () => expect(src.length).toBeGreaterThan(10));

  test('no literal column-type cases or FILTER_OPS references in modules/rows/query', () => {
    expect(files(new RegExp(`case\\s+'(${TYPES})'`))).toEqual([]);
    expect(files(/\bFILTER_OPS\b/)).toEqual([]);
  });

  test('no comparison of a column type with a built-in type literal, no lookup keyed by column.type', () => {
    expect(files(new RegExp(`\\.type\\s*[!=]==?\\s*'(${TYPES})'`))).toEqual([]);
    expect(files(/\[\s*(?:column|col|c)\.type\s*\]/)).toEqual([]);
  });
});
