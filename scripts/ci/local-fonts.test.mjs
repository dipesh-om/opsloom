import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

// next/font/google made the dev server fetch Plus Jakarta Sans from Google; on some CI runners the lookup failed on every restart ("next/font/google queries
// have exactly one entry"). The fonts are committed (packages/ui/fonts) and served by next/font/local (default and mono fonts) and plain @font-face (theme fonts): no network, same family, variable names and weights.
const root = path.join(import.meta.dirname, '../..');
const fonts = path.join(root, 'packages/ui/fonts');
const layouts = ['builder', 'ops', 'admin'].map((a) => [a, path.join(root, 'apps', a, 'src/app/layout.tsx')]);

describe('[platform] app fonts are local files, not a Google fetch', () => {
  test('no app or package source imports next/font/google', () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name === '.next' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));
    const srcDirs = ['apps', 'packages'].flatMap((g) => fs.readdirSync(path.join(root, g)).map((n) => path.join(root, g, n, 'src')).filter((d) => fs.existsSync(d)));
    assert.ok(srcDirs.length >= 4);
    for (const dir of srcDirs) {
      for (const f of walk(dir).filter((p) => /\.(tsx?|jsx?|mjs)$/.test(p))) {
        assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /next\/font\/google/, path.relative(root, f));
      }
    }
  });

  test('every localFont file exists, is a woff2, and keeps its CSS variable; the three layouts keep their set', () => {
    const want = {
      builder: { '--font-app-sans': 'plus-jakarta-sans', '--font-geist-mono': 'geist-mono' },
      ops: { '--font-app-sans': 'plus-jakarta-sans', '--font-geist-mono': 'geist-mono' },
      admin: { '--font-app-sans': 'plus-jakarta-sans', '--font-geist-mono': 'geist-mono' },
    };
    for (const [app, file] of layouts) {
      const src = fs.readFileSync(file, 'utf8');
      assert.match(src, /import localFont from "next\/font\/local"/, app);
      const calls = [...src.matchAll(/localFont\(\{ src: "([^"]+)", variable: "(--[a-z-]+)"/g)];
      assert.deepEqual(Object.fromEntries(calls.map((m) => [m[2], path.basename(m[1], '-latin.woff2')])), want[app], `${app}: variables and files`);
      for (const m of calls) {
        const p = path.resolve(path.dirname(file), m[1]);
        assert.ok(p.startsWith(fonts + path.sep), `${app}: ${m[1]} is under packages/ui/fonts`);
        const head = fs.readFileSync(p).subarray(0, 4).toString('latin1');
        assert.equal(head, 'wOF2', `${m[1]} is a woff2 file`);
      }
    }
  });

  test('the theme fonts keep their real family names: plain @font-face over the committed files, variables are the quoted names', () => {
    // next/font/local would name the family `dmSans`, and a themed workspace's computed font-family must still contain "DM Sans" (workspace-theme.e2e.ts).
    const css = fs.readFileSync(path.join(root, 'packages/ui/src/styles/fonts.css'), 'utf8');
    for (const [family, file, variable] of [['Geist', 'geist', '--font-geist-sans'], ['DM Sans', 'dm-sans', '--font-dm-sans'], ['Inter', 'inter', '--font-inter']]) {
      assert.match(css, new RegExp(`font-family: "${family}";\\s*src: url\\("\\.\\./\\.\\./fonts/${file}-latin\\.woff2"\\)`), `${family}: @font-face over ${file}-latin.woff2`);
      assert.match(css, new RegExp(`${variable}: "${family}";`), `${variable} is "${family}"`);
      assert.ok(fs.existsSync(path.join(fonts, `${file}-latin.woff2`)));
    }
    assert.match(fs.readFileSync(path.join(root, 'packages/ui/src/styles/globals.css'), 'utf8'), /@import "\.\/fonts\.css";/);
    for (const [app, file] of layouts) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /--font-(geist-sans|dm-sans|inter)"/, `${app}: no localFont for the theme fonts`);
  });

  test('the default text font keeps weights 400-600', () => {
    for (const [app, file] of layouts) {
      const src = fs.readFileSync(file, 'utf8');
      assert.match(src, /plus-jakarta-sans-latin\.woff2", variable: "--font-app-sans", weight: "400 600" \}\)/, `${app}: appSans`);
    }
  });

  test('every font file has its OFL licence next to it', () => {
    const files = fs.readdirSync(fonts).filter((f) => f.endsWith('.woff2'));
    assert.equal(files.length, 5);
    for (const f of files) {
      const lic = path.join(fonts, `OFL-${f.replace(/-latin\.woff2$/, '')}.txt`);
      assert.ok(fs.existsSync(lic), `${f}: ${path.basename(lic)}`);
      assert.match(fs.readFileSync(lic, 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/i);
    }
  });
});
