import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

// next dev compiles a route on its first request; on a busy CI box a cold compile answered 500 for the first route of the OPS app (/account/security, ports base+02) and outlasted a 10 s wait on the admin one.
const here = import.meta.dirname;
// comments are removed first: a commented-out line must not satisfy a guard
const code = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const spec = code(fs.readFileSync(path.join(here, 'audit.spec.ts'), 'utf8'));
const config = code(fs.readFileSync(path.join(here, 'playwright.config.ts'), 'utf8'));
const ci = fs.readFileSync(path.join(here, 'ci.sh'), 'utf8').replace(/^\s*#.*$/gm, '');

describe('[builder-ui] page-audit survives a cold dev compile', () => {
  test('ci.sh warms the login page of all three apps before the crawl', () => {
    const warm = ci.split('\n').find((l) => l.includes('curl -s -o /dev/null --max-time 170'));
    assert.ok(warm, 'a warm-up loop');
    for (const u of ['$builder/login', '$ops/login', '$admin/login']) assert.ok(warm.includes(`"${u}"`), u);
    assert.ok(/ \|\| true; done$/.test(warm.trim()), 'a failed warm curl must not fail the job');
    assert.ok(ci.indexOf(warm) < ci.indexOf('npm run "${AUDIT_SCRIPT'), 'warm before the audit starts');
  });

  test('the crawl visits the first route of each app once, ignoring the answer, before it asserts', () => {
    const body = spec.slice(spec.indexOf('async function audit('));
    const warm = body.indexOf('await page.goto(`${base}${routes[0]}`');
    assert.ok(warm > 0, 'warm visit');
    assert.match(body.slice(warm, warm + 120), /\.catch\(\(\) => \{\}\)/);
    assert.match(body, /if \(routes\[0\]\) \{/);
    assert.match(body, /for \(const route of routes\) \{/); // the crawl still audits routes[0] too: the warm visit is not a substitute for it
    assert.doesNotMatch(body, /routes\.slice\(1\)/);
    assert.ok(warm < body.indexOf('await gotoChecked(page, url)'), 'before the status assertion');
  });

  test('the admin workspace row waits at least 30 s for /workspaces/<id>', () => {
    const m = /waitForURL\(\/\\\/workspaces[^\n]*timeout: (\d[\d_]*) \}/.exec(spec);
    assert.ok(m, 'the wait exists');
    assert.ok(Number(m[1].replace(/_/g, '')) >= 30_000, m[1]);
  });

  test('a list page that fills late is polled for its detail link, and the admin sign-in reloads a login form that did not render', () => {
    const first = spec.slice(spec.indexOf('async function firstLink('), spec.indexOf('async function loginForm('));
    assert.match(first, /Date\.now\(\) \+ 30_000/);
    assert.match(first, /waitForTimeout\(1_000\)/);
    const login = spec.slice(spec.indexOf('async function loginForm('), spec.indexOf('const save ='));
    assert.match(login, /i < 3/);
    assert.match(login, /waitFor\(\{ timeout: 30_000 \}\)/);
    assert.match(spec, /await loginForm\(page, `\$\{A\}\/login`\)/);
    // no unbounded call on the admin sign-in: the 45 min test timeout is not a wait
    const admin = spec.slice(spec.indexOf('await loginForm('), spec.indexOf('await settle(page);', spec.indexOf('await loginForm(')));
    for (const call of ["#login-email').fill(", "#login-password').fill(", "button[type=submit]').click("]) {
      const at = admin.indexOf(call);
      assert.ok(at > 0, call);
      assert.match(admin.slice(at, admin.indexOf('\n', at)), /\{ timeout: 15_000 \}\)/, call);
    }
  });

  test('a bounded wait, not an open one: the numbers stay in range', () => {
    const wait = /waitForURL\(\/\\\/workspaces[^\n]*timeout: (\d[\d_]*) \}/.exec(spec);
    assert.ok(Number(wait[1].replace(/_/g, '')) <= 120_000, 'admin wait stays under 2 min');
    const nav = /navigationTimeout: (\d[\d_]*)/.exec(config);
    assert.ok(nav, 'playwright.config.ts sets navigationTimeout');
    const ms = Number(nav[1].replace(/_/g, ''));
    assert.ok(ms >= 60_000 && ms <= 300_000, `navigationTimeout ${ms}`); // a hang must end long before the 60 min job timeout
    const warmGoto = /routes\[0\]\}`, \{ timeout: (\d[\d_]*) \}/.exec(spec);
    assert.ok(warmGoto && Number(warmGoto[1].replace(/_/g, '')) < 600_000, 'warm visit is bounded');
  });

  test('a failed run prints the 5xx lines of the app logs into the job log', () => {
    const fn = ci.slice(ci.indexOf('cleanup() {'), ci.indexOf('trap cleanup EXIT'));
    assert.match(fn, /rc=\$\?/);
    assert.match(fn, /"\$rc" -ne 0/);
    for (const l of ['builder', 'ops', 'admin', 'server']) assert.ok(fn.includes(l), l);
    assert.match(fn, /5\[0-9\]\[0-9\] in/);
    // the real line shape of next dev: the pattern has to match it, and not a 200
    const re = new RegExp(/grep -E '([^']+)'/.exec(fn)[1]);
    assert.ok(re.test(' GET /account/security 500 in 9120ms (next.js: 9ms)'));
    assert.ok(!re.test(' GET /account/security 200 in 96ms (next.js: 12ms)'));
  });
});
