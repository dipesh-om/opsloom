import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import routes from './routes.cjs';

const { auditRoutes, staticRoutes } = routes;

describe('[builder-ui] page-audit route discovery', () => {
  test('staticRoutes: route groups vanish; dynamic, private, slot and api dirs are skipped', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
    for (const f of ['page.tsx', '(g)/a/page.tsx', 'b/c/page.tsx', 'b/[id]/page.tsx', '_x/page.tsx', '@s/page.tsx', 'api/h/page.tsx', 'b/layout.tsx']) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), '');
    }
    assert.deepEqual(staticRoutes(d), ['/', '/a', '/b/c']);
  });

  test('auditRoutes: workspace pages carry the slug; sign-in and token pages are excluded', () => {
    const b = auditRoutes('builder', 'acme');
    assert.ok(b.includes('/w/acme/workflows') && b.includes('/w/acme') && b.includes('/account/security'));
    assert.ok(!b.some((r) => r.includes('[') || r === '/login' || r.startsWith('/auth/')));
    const o = auditRoutes('ops', 'acme');
    assert.ok(o.includes('/acme/tasks') && !o.some((r) => r.startsWith('/invite/') || r === '/'));
    const a = auditRoutes('admin', 'acme');
    assert.ok(a.includes('/workspaces') && !a.includes('/jobs/outbox') && !a.includes('/no-access'));
  });
});
