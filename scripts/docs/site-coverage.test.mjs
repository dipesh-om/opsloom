import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SECTIONS, siteCoverage } from './site-coverage.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site-coverage.mjs');
const REPO_BUILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/docs/build');
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** A build directory holding one page per route given. */
function fakeBuild(routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-coverage-'));
  made.push(dir);
  for (const r of routes) {
    const file = path.join(dir, r === '/' ? '' : r.replace(/^\//, ''), 'index.html');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<html><body>page</body></html>');
  }
  return dir;
}
const anyPageFor = (section) => section.exact ?? `${section.prefixes[0]}page`;
const allRoutes = () => SECTIONS.map(anyPageFor);

describe('[testing] docs site coverage', () => {
  it('lists every sidebar section of the design spec', () => {
    const names = SECTIONS.map((s) => s.name);
    for (const want of ['overview', 'concepts', 'getting started', 'guides', 'operations', 'testing', 'data model', 'API', 'features', 'demo workspace', 'architecture level 1', 'architecture level 2', 'architecture level 3', 'architecture level 4', 'tests', 'specs and decisions']) {
      assert.ok(names.includes(want), `missing section ${want}`);
    }
  });

  it('passes a build with at least one page in every section', () => {
    const r = siteCoverage(fakeBuild(allRoutes()));
    assert.deepEqual(r.missing, []);
  });

  it('names a section that has no page in the build', () => {
    const routes = allRoutes().filter((r) => !r.startsWith('/generated/api'));
    const r = siteCoverage(fakeBuild(routes));
    assert.deepEqual(r.missing, ['API']);
  });

  it('does not count a section index with no page below it as coverage for a nested section', () => {
    // "architecture level 4" needs a flow page, not just /generated/architecture/flows/
    const routes = allRoutes().filter((r) => !r.startsWith('/generated/architecture/flows/routes') && !r.startsWith('/generated/architecture/flows/jobs'));
    const r = siteCoverage(fakeBuild(routes));
    assert.deepEqual(r.missing, ['architecture level 4']);
  });

  it('the CLI exits 1 and prints the missing sections, 0 when none, 2 on bad usage', () => {
    const bad = spawnSync(process.execPath, [CLI, fakeBuild(['/'])], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /data model/);
    const ok = spawnSync(process.execPath, [CLI, fakeBuild(allRoutes())], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, path.join(os.tmpdir(), 'no-such-build-dir-xyz')], { encoding: 'utf8' }).status, 2);
  });

  it('the built site in apps/docs/build covers every section (skipped when the site has not been built)', { skip: !fs.existsSync(path.join(REPO_BUILD, 'index.html')) }, () => {
    assert.deepEqual(siteCoverage(REPO_BUILD).missing, []);
  });
});
