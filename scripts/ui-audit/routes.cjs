// Route discovery for the page audit: every static `page.tsx` under an app's route tree is audited, so a new page is caught
// without anyone editing a URL list. Dynamic pages ([id], [...path]) need a real record: audit.spec.ts picks one per kind from a list page.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

/** Pages that cannot be audited as the signed-in seed user: sign-in flows, a token landing page, the no-access dead end. */
const EXCLUDE = {
  builder: [/^\/login$/, /^\/auth\//],
  ops: [/^\/login$/, /^\/auth\//, /^\/invite\//],
  admin: [/^\/login$/, /^\/auth\//, /^\/no-access$/, /^\/jobs\/outbox$/], // outbox rows are live background-job state: not deterministic
};

/** URL paths of the static pages in `dir` (an app's src/app): route groups `(x)` vanish, dynamic segments are skipped. */
function staticRoutes(dir) {
  const out = [];
  const walk = (d, segs) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (/^[[@_]/.test(e.name) || e.name === 'api') continue; // [dynamic], @slot, _private, api routes
        walk(path.join(d, e.name), /^\(.*\)$/.test(e.name) ? segs : [...segs, e.name]);
      } else if (/^page\.(tsx|ts|jsx|js|mdx)$/.test(e.name)) out.push('/' + segs.join('/'));
    }
  };
  walk(dir, []);
  return [...new Set(out)].sort();
}

/** Where each app keeps its workspace pages (a `[ws]` slug segment), and the URL prefix the slug gives them. */
const WORKSPACE = { builder: { dir: 'w/[ws]', prefix: (ws) => `/w/${ws}` }, ops: { dir: '[ws]', prefix: (ws) => `/${ws}` } };

/** Every static page to audit for `app`, as URL paths, sorted. Workspace pages are prefixed with the slug; the bare `/` of builder and ops only redirects. */
function auditRoutes(app, ws) {
  const appDir = path.join(ROOT, 'apps', app, 'src/app');
  const w = WORKSPACE[app];
  const own = staticRoutes(appDir).filter((r) => r !== '/' || app === 'admin');
  const inWs = w ? staticRoutes(path.join(appDir, ...w.dir.split('/'))).map((r) => (r === '/' ? w.prefix(ws) : w.prefix(ws) + r)) : [];
  return [...new Set([...own, ...inWs])].filter((r) => !EXCLUDE[app].some((re) => re.test(r))).sort();
}

module.exports = { EXCLUDE, staticRoutes, auditRoutes };
