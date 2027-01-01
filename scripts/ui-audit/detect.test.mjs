// detect.js against small HTML fixtures in the repo's Playwright chromium (page.setContent; no app, no network).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const DETECT = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'detect.js'), 'utf8');
let browser;
let skip = false;
try {
  browser = await chromium.launch();
} catch (e) {
  if (process.env.CI) throw e;
  skip = `chromium unavailable (npx playwright install chromium): ${String(e.message).split('\n')[0]}`;
}
test.after(() => browser?.close());

async function run(html, width = 400) {
  const page = await browser.newPage({ viewport: { width, height: 600 } });
  try {
    await page.setContent(`<!doctype html><html><body style="margin:0;font:14px/20px sans-serif">${html}</body></html>`);
    return await page.evaluate(DETECT);
  } finally {
    await page.close();
  }
}

describe('[builder-ui] page audit detector', () => {
  test('clean page has no findings', { skip }, async () => {
    const r = await run('<main><h1>Title</h1><p>Short text</p><button style="min-width:40px;min-height:30px">Go</button></main>');
    assert.equal(r.pageOverflowX, 0);
    for (const k of ['clipped', 'overlaps', 'headerCollisions', 'offscreen']) assert.deepEqual(r[k], [], k);
    assert.equal(r.smallTargets, 0);
    assert.equal(r.tinyFont, 0);
    assert.equal(r.h1, 'Title');
  });

  test('a visually hidden skip link (sr-only, shown on focus) is not a small target; a visible 20px link is', { skip }, async () => {
    const sr = 'position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap';
    const hidden = await run(`<a href="#main" style="${sr}">Skip to content</a><main id="main"><h1>T</h1></main>`);
    assert.equal(hidden.smallTargets, 0);
    const shown = await run('<main><h1>T</h1><a href="#x" style="display:inline-block;height:20px;min-width:75px">Workspaces</a></main>');
    assert.equal(shown.smallTargets, 1);
  });

  test('80-char unbroken nowrap text spilling its parent is clipped (spills-parent)', { skip }, async () => {
    const r = await run(`<div style="width:120px"><span style="white-space:nowrap">${'x'.repeat(80)}</span></div>`);
    assert.equal(r.clipped.length, 1);
    assert.equal(r.clipped[0].kind, 'spills-parent');
    assert.ok(r.clipped[0].spill > 100);
    assert.match(r.clipped[0].el, /^span "x{60}"$/, 'label is cut at 60 characters');
  });

  test('ellipsis truncation is counted but is not a finding', { skip }, async () => {
    const r = await run(`<div style="width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${'y'.repeat(80)}</div>`);
    assert.equal(r.truncated, 1);
    assert.deepEqual(r.clipped, []);
  });

  test('screen-reader-only text (1px, clipped on purpose) is not a clipped finding', { skip }, async () => {
    const sr = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
    const r = await run(`<a href="#main" style="${sr}">Skip to content</a><button style="min-width:40px;min-height:30px">Close<span style="${sr}">Close dialog</span></button>`);
    assert.deepEqual(r.clipped, []);
  });

  test('text inside a display:contents wrapper is measured against the box that holds it', { skip }, async () => {
    const r = await run('<div style="width:300px"><h1 style="display:contents"><span style="white-space:nowrap">Roles</span></h1></div>');
    assert.deepEqual(r.clipped, []);
  });

  test('a header cell reachable by scrolling its own container is not offscreen; one beyond the page is', { skip }, async () => {
    const table = (wrap) => `${wrap[0]}<table style="border-collapse:collapse;min-width:max-content"><tr><th style="width:300px">A</th><th style="width:300px">B</th></tr></table>${wrap[1]}`;
    const inScroller = await run(table(['<div style="overflow:auto;width:100%">', '</div>']));
    assert.deepEqual(inScroller.offscreen, []);
    const loose = await run(table(['<div style="width:700px">', '</div>']));
    assert.equal(loose.offscreen.length, 1, 'B sticks out of the viewport with nothing to scroll it into view');
  });

  test('a header with two short stacked lines is not a collision; a wrapped word is', { skip }, async () => {
    const stacked = await run('<table><tr><th style="width:150px;text-align:left;padding:8px"><div>Owner</div><code style="display:block">owner</code></th></tr></table>');
    assert.deepEqual(stacked.headerCollisions, []);
    const wrapped = await run('<table><tr><th style="width:60px;text-align:left;word-break:break-all">Receiver executive receiver_executive</th></tr></table>');
    assert.equal(wrapped.headerCollisions.length, 1);
  });

  test('a row header that spans lines (label over description) is content, not a header collision', { skip }, async () => {
    const r = await run('<table><tr><th scope="row" style="width:120px;text-align:left;font-weight:normal"><p>Manage workspace</p><p>Rename, slug, email domains, default roles, loop depth, quotas</p></th><td>x</td></tr><tr><th scope="rowgroup" style="text-align:left">GROUP</th><td></td></tr></table>');
    assert.deepEqual(r.headerCollisions, []);
  });

  test('horizontal page overflow is reported in pixels', { skip }, async () => {
    const r = await run('<div style="width:700px;height:10px">wide</div>', 400);
    assert.ok(r.pageOverflowX >= 300, `overflow ${r.pageOverflowX}`);
  });

  test('two text boxes overlapping in one layer are an overlap', { skip }, async () => {
    const r = await run('<p style="position:absolute;top:10px;left:10px;margin:0">First text here</p><p style="position:absolute;top:12px;left:20px;margin:0">Second text here</p>');
    assert.equal(r.overlaps.length, 1);
    assert.ok(r.overlaps[0].ix > 3 && r.overlaps[0].iy > 3);
  });

  test('a nav row scrolled out of its scrolling panel does not overlap the footer below it; a footer row that overlaps a visible row still does', { skip }, async () => {
    const panel = (extra) => `<div style="position:fixed;left:0;top:0;width:300px;height:200px;display:flex;flex-direction:column"><div style="flex:1;min-height:0;overflow:auto">${Array.from({ length: 12 }, (_, i) => `<div><span>Row ${i}</span></div>`).join('')}</div><div style="flex:none"><span>Footer one</span>${extra}</div></div>`;
    const clean = await run(panel(''));
    assert.deepEqual(clean.overlaps, []);
    const broken = await run('<div style="position:fixed;left:0;top:0;width:300px;height:200px"><div><span>Row A</span></div><div style="position:absolute;top:2px;left:4px"><span>Footer one</span></div></div>');
    assert.equal(broken.overlaps.length, 1);
  });

  test('two boxes below the first screenful of the SAME scrolling area still overlap each other', { skip }, async () => {
    const rows = Array.from({ length: 40 }, (_, i) => `<div style="height:30px;position:relative"><span>Row ${i}</span>${i === 30 ? '<span style="position:absolute;top:-14px;left:2px">Overlapping badge</span>' : ''}</div>`).join('');
    const r = await run(`<div style="display:flex;flex-direction:column;height:100vh"><main style="flex:1;min-height:0;overflow-y:auto">${rows}</main></div>`);
    assert.equal(r.overlaps.length, 1);
    assert.match(JSON.stringify(r.overlaps[0]), /Overlapping badge/);
  });

  test('an absolutely positioned box that escapes a static overflow:hidden wrapper is not clipped by it, so it can overlap what is below', { skip }, async () => {
    const r = await run('<div style="height:0;overflow:hidden"><span style="position:absolute;top:40px;left:10px">Escaping badge</span></div><p style="position:absolute;top:44px;left:12px;margin:0">Content below</p>');
    assert.equal(r.overlaps.length, 1);
  });

  test('an absolutely positioned box inside a positioned overflow:hidden box, outside its visible area, is clipped and not an overlap', { skip }, async () => {
    const r = await run('<div style="position:relative;height:30px;overflow:hidden"><span style="position:absolute;top:100px;left:10px">Hidden badge</span></div><p style="position:absolute;top:100px;left:12px;margin:0">Content below</p>');
    assert.deepEqual(r.overlaps, []);
  });

  test('a display:contents wrapper with overflow set has no box and clips nothing, so a real overlap inside it is still reported', { skip }, async () => {
    const r = await run('<div style="display:contents;overflow:hidden"><p style="margin:0;padding-top:40px"><span>First text here</span></p></div><p style="position:absolute;top:42px;left:10px;margin:0">Second text here</p>');
    assert.equal(r.overlaps.length, 1);
  });

  test('tiny font and small targets are counted', { skip }, async () => {
    const r = await run('<span style="font-size:10px">tiny</span><button style="width:16px;height:16px;padding:0"></button>');
    assert.equal(r.tinyFont, 1);
    assert.equal(r.smallTargets, 1);
  });

  test('a small target is named next to its count: tag, label and size', { skip }, async () => {
    const r = await run('<main><h1>T</h1><a href="/jobs" style="display:inline-block;width:31px;height:17px">Jobs</a><button style="min-width:40px;min-height:30px">Go</button></main>');
    assert.equal(r.smallTargets, 1);
    assert.deepEqual(r.smallTargetEls, ['a "Jobs" 31x17']);
  });
  test('an icon-only small target is named by its aria-label, else its title', { skip }, async () => {
    const r = await run('<main><h1>T</h1><button aria-label="Close dialog" style="width:16px;height:16px;padding:0"></button><button title="Open menu" style="width:16px;height:16px;padding:0"></button><a href="/x" style="display:inline-block;width:16px;height:16px"></a></main>');
    assert.deepEqual(r.smallTargetEls, ['button "Close dialog" 16x16', 'button "Open menu" 16x16', 'a "" 16x16']);
  });

  test('more than 30 small targets: the first 30 are named and a "+N more" entry says how many were left out', { skip }, async () => {
    const r = await run(`<main><h1>T</h1>${'<button style="width:16px;height:16px;padding:0">x</button>'.repeat(35)}</main>`);
    assert.equal(r.smallTargets, 35);
    assert.equal(r.smallTargetEls.length, 31);
    assert.equal(r.smallTargetEls[30], '+5 more');
  });
  test('a small target named by aria-labelledby reads the referenced element text', { skip }, async () => {
    const r = await run('<main><h1>T</h1><span id="lbl">Delete row</span><button aria-labelledby="lbl" style="width:16px;height:16px;padding:0"></button></main>');
    assert.deepEqual(r.smallTargetEls, ['button "Delete row" 16x16']);
  });
});
