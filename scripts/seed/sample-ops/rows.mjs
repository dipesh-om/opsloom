// Deterministic Sample Ops row generator (cleanup-2 plan, Task 7). Yields DataLines in link order (sites, technicians, assets,
// work_orders, inspections, invoices): every `{ ref: '<table>/<key>' }` points at an earlier line. The same (scale, seed, now) gives
// byte-identical output. A larger scale is the t1 lines first, then an extension segment (cleanup-2 plan, Task 9), so t2 starts with exactly the t1 lines. Row keys are positional (`site-00001`), so a T1 key has the same id in T2; sites and technicians are identical across scales, other tables keep their keys but draw their links from the scale's own pools.

import { int, pick, streamRng, weighted } from '../lib/prng.mjs';
import { rowId } from './ids.mjs';
import { ASSET_KINDS, PEOPLE, SITE_NAMES, STREETS, fakeEmail, fakePhone } from './names.mjs';

/**
 * A complete value for the inspection checklist (every shot of `checklist` in the package, a verdict on the group), because the
 * inspection form requires it. The paths are made up; a value is checked for its shape, not for files.
 */
function sampleChecklist(key) {
  const photo = (shot) => ({ path: `sample-ops/${key}/${shot}.jpg`, name: `${shot}.jpg`, size: 1024, mime: 'image/jpeg' });
  return { shots: { front: { photos: [photo('front')] }, nameplate: { photos: [photo('nameplate')] } }, groups: { unit: { verdict: 'ok' } } };
}

export const SCALES = Object.freeze({
  t1: Object.freeze({ sites: 12, assets: 40, technicians: 10, work_orders: 80, inspections: 40, invoices: 20 }),
  t2: Object.freeze({ sites: 600, assets: 8000, technicians: 400, work_orders: 30000, inspections: 9000, invoices: 2000 }),
});

export const DEFAULT_NOW = '2026-10-01T09:00:00+05:30';
export const DEFAULT_SEED = 20261001;
/** The generator version; it feeds the t2 snapshot key, so bump it whenever the lines change. */
export const IMPORT_VERSION = 'sample-ops-1';
/** Run history reaches back this far before `now` in the extension segment. */
const HISTORY_DAYS = 180;

const REGIONS = ['north', 'south', 'east', 'west'];
const DAY = 86_400_000;
const HOUR = 3_600_000;
const key = (prefix, i) => `${prefix}-${String(i + 1).padStart(5, '0')}`;
const ref = (table, k) => ({ ref: `${table}/${k}` });
const iso = (ms) => new Date(ms).toISOString();
const line = (table, k, values, run) => ({ table, key: k, id: rowId(table, k), values, ...(run ? { run } : {}) });

// Work order states are spread over all five: invoiced work orders come first so the invoice count is met exactly.
const WO_PATH = {
  open: [],
  assigned: ['assign'],
  in_progress: ['assign', 'start'],
  done: ['assign', 'start', 'complete'],
  invoiced: ['assign', 'start', 'complete', 'invoice'],
};
const ACTOR = { assign: 'dispatcher', start: 'technician', complete: 'technician', invoice: 'finance' };

/**
 * @param {{ scale: 't1'|'t2', seed?: number, now?: string }} opts
 * @returns {AsyncIterable<{ table: string, key: string, id: string, values: Record<string, unknown>, run?: object }>}
 */
export async function* generateRows({ scale, seed = DEFAULT_SEED, now = process.env.SEED_NOW || DEFAULT_NOW }) {
  const sc = SCALES[scale];
  if (!sc) throw new Error(`generateRows: unknown scale ${scale}`);
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new Error(`generateRows: bad now ${now}`);

  // Segment 1 is always the t1 volume; a bigger scale adds an extension segment that draws its links from the whole pools.
  const t1 = SCALES.t1;
  const segments = scale === 't1' ? [{ from: {}, to: t1 }] : [{ from: {}, to: t1 }, { from: t1, to: sc }];

  const siteKeys = [];
  const techKeys = [];
  const assetKeys = [];
  const invoicedKeys = [];
  const siteRng = streamRng(seed, 'sites');
  const techRng = streamRng(seed, 'technicians');
  const assetRng = streamRng(seed, 'assets');
  const woRng = streamRng(seed, 'work_orders');
  const inspRng = streamRng(seed, 'inspections');
  const invRng = streamRng(seed, 'invoices');
  const INSP = [['draft', []], ['submitted', ['submit']], ['approved', ['submit', 'approve']]];

  for (const [segIdx, seg] of segments.entries()) {
    const ext = segIdx > 0;
    const range = (table) => [seg.from[table] ?? 0, seg.to[table]];
    // The extension starts its history at least 8 days back, so the longest path (4 steps of up to 40 hours) still ends before now.
    const [minAge, maxAge] = ext ? [8, HISTORY_DAYS - 8] : [5, 120];
    const invoicedInSeg = seg.to.invoices - (seg.from.invoices ?? 0);

    for (let i = range('sites')[0]; i < range('sites')[1]; i++) {
      const k = key('site', i);
      siteKeys.push(k);
      const base = SITE_NAMES[i % SITE_NAMES.length];
      yield line('sites', k, {
        region: REGIONS[i % REGIONS.length],
        name: i < SITE_NAMES.length ? base : `${base} ${Math.floor(i / SITE_NAMES.length) + 1}`,
        address: `${int(siteRng, 1, 240)} ${pick(siteRng, STREETS)}`,
        location: { lat: +(12 + siteRng() * 14).toFixed(5), lng: +(72 + siteRng() * 12).toFixed(5), accuracy: null, captured_at: iso(nowMs - 30 * DAY) },
      });
    }

    for (let i = range('technicians')[0]; i < range('technicians')[1]; i++) {
      const k = key('tech', i);
      techKeys.push(k);
      yield line('technicians', k, {
        name: i < PEOPLE.length ? PEOPLE[i] : `${PEOPLE[i % PEOPLE.length]} ${Math.floor(i / PEOPLE.length) + 1}`,
        email: fakeEmail(i + 1),
        phone: fakePhone(i + 1),
        region: pick(techRng, REGIONS),
      });
    }

    for (let i = range('assets')[0]; i < range('assets')[1]; i++) {
      const k = key('asset', i);
      assetKeys.push(k);
      yield line('assets', k, {
        site: ref('sites', siteKeys[i % siteKeys.length]),
        serial: `SN-${String(i + 1).padStart(6, '0')}`,
        kind: pick(assetRng, ASSET_KINDS),
        tags: weighted(assetRng, [[[], 5], [['warranty'], 3], [['critical'], 1], [['warranty', 'critical'], 1]]),
        installed_on: iso(nowMs - int(assetRng, 60, 1800) * DAY).slice(0, 10),
      });
    }

    // Exactly `invoices` work orders are invoiced (the first ones of each segment); the rest spread over the other four states.
    const [woFrom, woTo] = range('work_orders');
    for (let i = woFrom; i < woTo; i++) {
      const k = key('wo', i);
      const n = i - woFrom;
      const state = n < invoicedInSeg ? 'invoiced' : ['open', 'assigned', 'in_progress', 'done'][(n - invoicedInSeg) % 4];
      const assetIdx = int(woRng, 0, assetKeys.length - 1);
      const startedMs = nowMs - int(woRng, minAge, maxAge) * DAY;
      const hours = state === 'done' || state === 'invoiced' ? +(0.5 + woRng() * 7.5).toFixed(1) : undefined;
      const closed = state === 'invoiced';
      let at = startedMs;
      const history = WO_PATH[state].map((transition) => {
        at += int(woRng, 1, 40) * HOUR;
        const actor = ACTOR[transition] === 'technician' ? fakeEmail(1 + (i % techKeys.length)) : `${ACTOR[transition]}@${fakeEmail(0).split('@')[1]}`;
        return { transition, at: iso(at), actor, ...(transition === 'complete' ? { input: { labour_hours: hours } } : {}) };
      });
      const assigned = state !== 'open';
      if (closed) invoicedKeys.push(k);
      yield line('work_orders', k, {
        title: `Service visit ${i + 1}`,
        site: ref('sites', siteKeys[assetIdx % siteKeys.length]),
        asset: ref('assets', assetKeys[assetIdx]),
        ...(assigned ? { technician: ref('technicians', techKeys[i % techKeys.length]) } : {}),
        // The retired choice only survives on closed orders, as history of the old scheme.
        priority: closed && i % 5 === 0 ? 'urgent_legacy' : weighted(woRng, [['low', 3], ['normal', 5], ['high', 2]]),
        customer_phone: fakePhone(1000 + i),
        scheduled_at: iso(startedMs + 2 * DAY),
        ...(hours === undefined ? {} : { labour_hours: hours }),
        status: state,
      }, { workflow: 'work_order', state, startedAt: iso(startedMs), history });
    }

    for (let i = range('inspections')[0]; i < range('inspections')[1]; i++) {
      const k = key('insp', i);
      const [state, path] = INSP[i % INSP.length];
      const startedMs = nowMs - int(inspRng, ext ? minAge : 3, ext ? maxAge : 90) * DAY;
      let at = startedMs;
      const history = path.map((transition) => {
        at += int(inspRng, 1, 24) * HOUR;
        return { transition, at: iso(at), actor: transition === 'submit' ? fakeEmail(1 + (i % techKeys.length)) : `supervisor@${fakeEmail(0).split('@')[1]}`, ...(transition === 'submit' ? { input: { checklist: sampleChecklist(k) } } : {}) };
      });
      yield line('inspections', k, {
        label: `Inspection ${i + 1}`,
        asset: ref('assets', assetKeys[i % assetKeys.length]),
        inspected_at: iso(startedMs),
        status: state,
      }, { workflow: 'inspection', state, startedAt: iso(startedMs), history });
    }

    for (let i = range('invoices')[0]; i < range('invoices')[1]; i++) {
      const k = key('inv', i);
      yield line('invoices', k, {
        label: `Invoice ${i + 1}`,
        work_order: ref('work_orders', invoicedKeys[i]),
        amount: int(invRng, 8, 120) * 100,
        paid: invRng() < 0.6,
      });
    }
  }
}
