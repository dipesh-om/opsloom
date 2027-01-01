#!/usr/bin/env node
// Offline check for the built docs site: `node scripts/docs/offline-check.mjs <buildDir>`.
// Exit 0 when nothing in the build points at another host, 1 (listing each reference) when something does, 2 on bad usage.
//
// Flagged (a browser would fetch it on load):
//   - HTML: src/data/poster/srcset on any tag but <a> (script, img, iframe, source, video, audio, embed, object, input);
//           href on <link> except rel=canonical/alternate/author/me (metadata, never fetched);
//           url() and @import inside <style> blocks and style="" attributes.
//   - CSS files: @import and url().
//   An address is external when it starts with http://, https:// or // (protocol-relative).
// Not flagged:
//   - <a href> to another site (a link the reader follows is not a request), <meta> content, xmlns namespace URIs.
//   - strings inside JavaScript bundles and JSON: the check does not parse JS, so a script that builds a URL at run time is
//     out of reach; the bundle is the project's own code and the theme/plugins are chosen to bundle fonts, Mermaid and search.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTERNAL = /^\s*(?:https?:)?\/\//i;
const TAG = /<([a-zA-Z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const FETCHED_ATTRS = new Set(['src', 'data', 'poster', 'srcset', 'imagesrcset']);
const LINK_METADATA = /^(canonical|alternate|author|me|next|prev|help|license)$/i;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function cssRefs(css) {
  const out = [];
  for (const m of css.matchAll(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1/gi)) if (EXTERNAL.test(m[2])) out.push(m[2]);
  for (const m of css.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) if (EXTERNAL.test(m[2])) out.push(m[2]);
  return out;
}

function srcsetUrls(v) {
  return v.split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);
}

function htmlRefs(html) {
  const out = [];
  for (const m of html.matchAll(TAG)) {
    const tag = m[1].toLowerCase();
    const attrs = {};
    for (const a of m[2].matchAll(ATTR)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    for (const [k, v] of Object.entries(attrs)) {
      if (tag !== 'a' && FETCHED_ATTRS.has(k)) {
        for (const u of k.endsWith('srcset') ? srcsetUrls(v) : [v]) if (EXTERNAL.test(u)) out.push(`<${tag} ${k}> ${u.trim()}`);
      } else if (tag === 'link' && k === 'href' && EXTERNAL.test(v) && !LINK_METADATA.test(attrs.rel ?? '')) {
        out.push(`<link ${attrs.rel ?? 'href'}> ${v.trim()}`);
      } else if (k === 'style') {
        for (const u of cssRefs(v)) out.push(`<${tag} style> ${u}`);
      }
    }
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) for (const u of cssRefs(m[1])) out.push(`<style> ${u}`);
  return out;
}

/** Scans every .html and .css file under buildDir. Each entry reads `<relative file>: <where> <address>`. */
export function offlineCheck(buildDir) {
  const root = path.resolve(buildDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`not a directory: ${buildDir}`);
  const externalRefs = [];
  for (const file of walk(root).sort()) {
    const ext = path.extname(file).toLowerCase();
    if (ext !== '.html' && ext !== '.css') continue;
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(root, file).split(path.sep).join('/');
    const refs = ext === '.css' ? cssRefs(text).map((u) => `css ${u}`) : htmlRefs(text);
    for (const r of new Set(refs)) externalRefs.push(`${rel}: ${r}`);
  }
  return { externalRefs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir || process.argv.length > 3) {
    console.error('usage: node scripts/docs/offline-check.mjs <buildDir>');
    process.exit(2);
  }
  try {
    const { externalRefs } = offlineCheck(dir);
    if (externalRefs.length) {
      console.error(`offline-check: ${externalRefs.length} external reference(s) in ${dir}`);
      console.log(externalRefs.join('\n'));
      process.exit(1);
    }
    console.log(`offline-check: ok (${dir})`);
  } catch (e) {
    console.error(`offline-check: ${e.message}`);
    process.exit(2);
  }
}
