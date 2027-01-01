// The tier tag of an e2e `describe` title: exactly one of `@core` (runs on the T1 core seed, on every pull request) or `@full` (needs the T2 world, runs nightly).
// `test:e2e:core` selects by it (`--grep @core`); `test:e2e:full:core` runs everything on the T1 stack.

import fs from 'node:fs';
import path from 'node:path';

export const TIER_TAGS = ['@core', '@full'] as const;

/** The tags a title carries (each at most once is expected). */
export function tagsOf(title: string): string[] {
  return TIER_TAGS.filter((t) => new RegExp(`(^|[^\\w@])${t}(?![\\w.-])`).test(title));
}

/** Titles of the top-level `describe` calls of a source: the ones that open with a `[folder]` prefix, as every suite here does. */
export function describeTitles(src: string): { title: string; line: number }[] {
  const found: { title: string; line: number }[] = [];
  const re = /\bdescribe(?:\.\w+)*\(\s*(['"`])(\[[^\n]*?)\1\s*,/g;
  for (let m = re.exec(src); m; m = re.exec(src)) found.push({ title: m[2]!, line: src.slice(0, m.index).split('\n').length });
  return found;
}

/** Every file the guard reads: the specs under tests/ and the shared suites under support/ (`*-suite.ts` that open a describe). */
export function specFiles(e2eDir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.e2e.ts')) out.push(p);
    }
  };
  walk(path.join(e2eDir, 'tests'));
  for (const f of fs.readdirSync(path.join(e2eDir, 'support'))) {
    const p = path.join(e2eDir, 'support', f);
    if (f.endsWith('-suite.ts') && describeTitles(fs.readFileSync(p, 'utf8')).length > 0) out.push(p);
  }
  return out.sort();
}

/** `file:line title` of every describe that does not carry exactly one tier tag. */
export function untagged(e2eDir: string): string[] {
  const bad: string[] = [];
  for (const f of specFiles(e2eDir)) {
    for (const { title, line } of describeTitles(fs.readFileSync(f, 'utf8'))) {
      const n = tagsOf(title).length;
      if (n !== 1) bad.push(`${path.relative(e2eDir, f)}:${line} ${n === 0 ? 'no tier tag' : 'both tier tags'}: ${title}`);
    }
  }
  return bad;
}

/** Spec files under tests/ whose own describes are all `@full` (at least one): a T1 run selects nothing from them, so it must not load them (a module-level seed-user lookup would throw there). */
export function fullOnlyFiles(e2eDir: string): string[] {
  const testsDir = path.join(e2eDir, 'tests');
  return specFiles(e2eDir)
    .filter((f) => f.startsWith(testsDir))
    .filter((f) => {
      const titles = describeTitles(fs.readFileSync(f, 'utf8'));
      return titles.length > 0 && titles.every((t) => tagsOf(t.title).join() === '@full');
    })
    .map((f) => path.relative(testsDir, f).split(path.sep).join('/'));
}
