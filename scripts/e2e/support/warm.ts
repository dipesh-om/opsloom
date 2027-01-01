import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** `app/w/[ws]/workflows/[wf]/page.tsx` -> `/w/core/workflows/warm`; null for catch-alls and non-page files. */
export function routeFor(file: string, slug: string): string | null {
  const parts = file.split(sep).join('/').split('/');
  if (parts.pop() !== 'page.tsx') return null;
  const segs: string[] = [];
  for (const p of parts) {
    if (p.startsWith('(') && p.endsWith(')')) continue; // route group
    if (p.startsWith('[...') || p.startsWith('[[...')) return null;
    segs.push(p === '[ws]' ? slug : /^\[.+\]$/.test(p) ? 'warm' : p);
  }
  return `/${segs.join('/')}`;
}

export function pageRoutes(appDir: string, slug: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else {
        const r = routeFor(relative(appDir, join(dir, e.name)), slug);
        if (r) out.push(r);
      }
    }
  };
  walk(appDir);
  return out.sort();
}

/** The pages to warm: both apps the tests open (the report builder tests go to the ops app, whose routes nothing else compiles before the first test). */
export function warmTargets(root: string, slug: string): Array<{ app: 'builder' | 'ops'; routes: string[] }> {
  return (['builder', 'ops'] as const).map((app) => ({ app, routes: pageRoutes(join(root, 'apps', app, 'src/app'), slug) }));
}
