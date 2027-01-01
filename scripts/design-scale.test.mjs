import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// S18/S19: one radius scale (sm 4, md 6, lg 8, full) and one elevation scale (flat; shadow-xs controls; shadow-md floating; shadow-lg dialogs).
const SKIP = new Set(['node_modules', '.next', 'dist', '.turbo']);
const ROOTS = ['../apps', '../packages'];
const BARE_ROUNDED = /(?<![\w-])rounded(?![\w[-])/;
const BARE_SHADOW = /(?<![\w-])shadow(?![\w[-])/;
const ARBITRARY_RADIUS = /(?<![\w-])rounded-\[/;
const ICON_PAIR = /(?<![\w-])h-([0-9.]+) w-\1(?![\w./-])|(?<![\w-])w-([0-9.]+) h-\2(?![\w./-])/;
// S5: one section title (14px semibold) and one eyebrow (12px medium uppercase), both from @wb/ui/lib/typography.
const HEADING_LITERAL = /<h[2-4]\b[^>]*className="[^"]*(?<![\w-])text-(?:xs|sm) font-(?:medium|semibold)/;
const OFF_EYEBROW = /(?<![\w-])uppercase(?![\w-])[^\n]*tracking-wide|tracking-wide[^\n]*(?<![\w-])uppercase(?![\w-])|(?<![\w-])uppercase(?![\w-])[^\n]*text-\[11px\]|text-\[11px\][^\n]*(?<![\w-])uppercase(?![\w-])/;
// S18/S19/S10 close-out: nothing above rounded-lg, no shadow-sm (between xs and md), and a Cancel is always outline.
const OFF_RADIUS = /(?<![\w-])rounded-(?:xl|2xl|3xl)(?![\w-])/;
const SHADOW_SM = /(?<![\w-])shadow-sm(?![\w-])/;
const GHOST_CANCEL = /variant="ghost"[^>]*>\s*Cancel\s*</;
const comment = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (name.endsWith('.tsx')) yield p;
  }
}

function offenders(re) {
  const out = [];
  for (const root of ROOTS) {
    for (const f of walk(new URL(root, import.meta.url).pathname)) {
      readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
        if (!comment(l) && re.test(l)) out.push(`${f}:${i + 1}`);
      });
    }
  }
  return out;
}

describe('[testing] design scale (radius, elevation, icon size)', () => {
  test('no bare `rounded` (use rounded-sm): the two are the same 4px', () => assert.deepEqual(offenders(BARE_ROUNDED), []));
  test('no arbitrary radius (rounded-[..]): use the scale', () => assert.deepEqual(offenders(ARBITRARY_RADIUS), []));
  test('no bare `shadow` (use shadow-xs, shadow-md or shadow-lg)', () => assert.deepEqual(offenders(BARE_SHADOW), []));
  test('square icons use size-N, not h-N w-N', () => assert.deepEqual(offenders(ICON_PAIR), []));

  test('radius stops at rounded-lg (no rounded-xl/2xl/3xl)', () => assert.deepEqual(offenders(OFF_RADIUS), []));
  test('no shadow-sm: shadow-xs for controls, shadow-md for floating surfaces', () => assert.deepEqual(offenders(SHADOW_SM), []));
  test('a Cancel button is variant outline, never ghost', () => {
    const out = [];
    for (const root of ROOTS) for (const f of walk(new URL(root, import.meta.url).pathname)) if (GHOST_CANCEL.test(readFileSync(f, 'utf8'))) out.push(f);
    assert.deepEqual(out, []);
  });

  test('section headings use sectionTitleClass, not a literal text-sm font-medium/semibold', () => assert.deepEqual(offenders(HEADING_LITERAL), []));
  test('eyebrows use eyebrowClass, not a hand-written uppercase tracking-wide', () => assert.deepEqual(offenders(OFF_EYEBROW), []));

  test('the matchers catch the old forms and let the scale through', () => {
    assert.ok(BARE_ROUNDED.test('class="rounded border"') && BARE_ROUNDED.test('hover:rounded'));
    assert.ok(!BARE_ROUNDED.test('rounded-md rounded-[4px] rounded-full'));
    assert.ok(ARBITRARY_RADIUS.test('rounded-[4px]') && !ARBITRARY_RADIUS.test('rounded-lg'));
    assert.ok(BARE_SHADOW.test('"x shadow"') && !BARE_SHADOW.test('shadow-md shadow-[0_0_0_1px_red]'));
    assert.ok(ICON_PAIR.test('h-4 w-4') && ICON_PAIR.test('w-3.5 h-3.5') && !ICON_PAIR.test('h-4 w-8'));
    // a fraction width is not the same size: h-3 w-3/4 is a thin bar, size-3/4 would be a block
    assert.ok(!ICON_PAIR.test('h-3 w-3/4') && !ICON_PAIR.test('w-3/5 h-3'));
    assert.ok(HEADING_LITERAL.test('<h3 className="mb-2 text-sm font-semibold">') && HEADING_LITERAL.test('<h2 className="text-xs font-medium text-muted-foreground">'));
    assert.ok(!HEADING_LITERAL.test('<h3 className={sectionTitleClass}>') && !HEADING_LITERAL.test('<span className="text-sm font-medium">'));
    assert.ok(OFF_EYEBROW.test('text-xs font-semibold uppercase tracking-wide') && OFF_EYEBROW.test('text-[11px] tracking-wide uppercase'));
    assert.ok(!OFF_EYEBROW.test('<span className={eyebrowClass}>') && !OFF_EYEBROW.test('rounded-full text-xs uppercase'));
    assert.ok(OFF_RADIUS.test('md:rounded-xl') && !OFF_RADIUS.test('rounded-lg rounded-xs'));
    assert.ok(SHADOW_SM.test('data-[x]:shadow-sm') && !SHADOW_SM.test('shadow-xs shadow-md'));
    assert.ok(GHOST_CANCEL.test('<Button variant="ghost" onClick={x}>\n Cancel\n</Button>') && !GHOST_CANCEL.test('<Button variant="outline">Cancel</Button>'));
  });
});
