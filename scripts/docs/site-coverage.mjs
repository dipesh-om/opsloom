#!/usr/bin/env node
// Site coverage check: `node scripts/docs/site-coverage.mjs <buildDir>`.
// Every sidebar section of the docs-site design (spec section 1) must have at least one page in the built site.
// Exit 0 when none is missing, 1 (naming the sections) when some are, 2 on bad usage or a missing build directory.
//
// A section is covered by a page at its exact route, or by any page below one of its route prefixes (a prefix is a folder:
// its own index page does not count, so a section that renders only a landing page is reported).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECTIONS = [
  { name: 'overview', exact: '/' },
  { name: 'concepts', prefixes: ['/docs/concepts/'] },
  { name: 'getting started', prefixes: ['/docs/getting-started/'] },
  { name: 'guides', prefixes: ['/docs/guides/'] },
  { name: 'operations', prefixes: ['/docs/operations/'] },
  { name: 'testing', prefixes: ['/docs/testing/'] },
  { name: 'data model', prefixes: ['/generated/data-model/'] },
  { name: 'API', prefixes: ['/generated/api/'] },
  { name: 'features', prefixes: ['/docs/reference/features/'] },
  { name: 'demo workspace', prefixes: ['/generated/demo-workspace/'] },
  { name: 'architecture level 1', exact: '/generated/architecture/system' },
  { name: 'architecture level 2', exact: '/generated/architecture/services' },
  { name: 'architecture level 3', exact: '/generated/architecture/apps-and-packages' },
  { name: 'architecture level 4', prefixes: ['/generated/architecture/flows/routes/', '/generated/architecture/flows/jobs/'] },
  { name: 'tests', prefixes: ['/docs/testing/catalog/'] },
  { name: 'specs and decisions', prefixes: ['/docs/architecture/decisions/', '/docs/architecture/design/'] },
];

/** Every route in a build directory: the folder of each index.html, as `/a/b`, the root as `/`. */
function routes(buildDir) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'index.html') out.push(`/${path.relative(buildDir, dir).split(path.sep).join('/')}`.replace(/\/$/, '') || '/');
    }
  };
  walk(buildDir);
  return out;
}

export function siteCoverage(buildDir) {
  const have = routes(buildDir);
  const covered = (s) => (s.exact ? have.includes(s.exact) : s.prefixes.some((p) => have.some((r) => r.startsWith(p) && r.length > p.length)));
  return { pages: have.length, missing: SECTIONS.filter((s) => !covered(s)).map((s) => s.name) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir || process.argv.length > 3 || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error('usage: node scripts/docs/site-coverage.mjs <buildDir>   (the directory of a built site)');
    process.exit(2);
  }
  const { pages, missing } = siteCoverage(dir);
  if (missing.length > 0) {
    console.error(`site-coverage: ${missing.length} sidebar section(s) have no page in the build: ${missing.join(', ')}`);
    process.exit(1);
  }
  console.log(`site-coverage: ok (${SECTIONS.length} sections, ${pages} pages)`);
}
