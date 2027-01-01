// Mock Uber feeds (Track I Task 10a; 02-interfaces §11.4).
//   GET  /uber/trips?page&size&since     → {items: UberTrip[], page, size, total}: 200 deterministic trips on the IST day
//                                          before the request, ids UT-FEED-00001…; `since` keeps `updated_at` > since;
//                                          `?bad=<n>` (1-based) makes item n's `fare` a non-number.
//   GET  /uber/quality?page&size&since   → 40 weekly events {event_id (UQ-FEED-0001…), driver_id, week, metric, value, penalty, updated_at}
//   POST /uber/fleet/assign | /unassign  {vehicle_id, driver_id} → {ok, ref}; the same Idempotency-Key → the same ref
//   GET  /uber/fleet/search?q&city&page&size  Bearer (from /uber/oauth/token) required → {items: {vehicle_id, registration, city, assigned_driver_id|null}[], page, size, total};
//                                          q is a case-insensitive fragment of the registration or vehicle id. assign/unassign refuse a bad Bearer when one is sent.
//   GET  /uber/fleet/stats/:vehicleId    → {assigns, unassigns} (replays are not counted)
//   POST /uber/_admin/add?n=&stream=trips|quality   appends n records (updated_at = now), default stream trips
//   POST /uber/_admin/reset              drops the added records and the fleet calls
import { bearerValid } from './uber-oauth.mjs';
import { DRIVER_COUNT, qualityBreach, VEHICLE_COUNT, addDays, driverId, istDay, istStamp, mondayOf, mulberry32, paginate, round, sinceMs, vehicleAt } from '../lib/feed-data.mjs';

const BASE_TRIPS = 200;
const BASE_QUALITY = 40;
const METRICS = ['acceptance_rate', 'cancellation_rate', 'rating', 'late_start'];

// `added` holds one ISO stamp per appended record
const state = { added: { trips: [], quality: [] }, fleet: new Map(), assigned: new Map(), refs: new Map(), refSeq: 0 };
const reset = () => {
  state.added = { trips: [], quality: [] };
  state.fleet = new Map();
  state.assigned = new Map();
  state.refs = new Map();
  state.refSeq = 0;
};

function trip(i, day, stamp) {
  const rand = mulberry32(7000 + i);
  const vehicleNo = ((i - 1) % VEHICLE_COUNT) + 1;
  const start = 6 * 60 + Math.floor(rand() * 16 * 60); // 06:00–22:00
  const minutes = 10 + Math.floor(rand() * 60);
  const distance = round(3 + rand() * 32, 1);
  const fare = Math.round(40 + distance * 14);
  const uberFee = round(fare * 0.25);
  const mode = ['cash', 'cash', 'online', 'qr'][Math.floor(rand() * 4)];
  const ended = istStamp(day, Math.min(start + minutes, 23 * 60 + 59));
  return {
    trip_id: `UT-FEED-${String(i).padStart(5, '0')}`,
    driver_id: driverId(((i - 1) % (DRIVER_COUNT - 24)) + 1),
    vehicle_id: vehicleAt(vehicleNo).uber_vehicle_id,
    started_at: istStamp(day, start),
    ended_at: ended,
    distance_km: distance,
    fare,
    driver_earnings: round(fare - uberFee),
    uber_fee: uberFee,
    payment_mode: mode,
    cash_collected: mode === 'cash' ? fare : 0,
    qr_received: mode === 'qr' ? fare : 0,
    tip: rand() < 0.15 ? 10 * (1 + Math.floor(rand() * 3)) : 0,
    city: vehicleAt(vehicleNo).city,
    // base records get strictly increasing stamps the evening of their day (a cursor reader pages them in order); added ones keep the time they were added, so `since` sees them once
    updated_at: i <= BASE_TRIPS ? new Date(Date.parse(istStamp(day, 23 * 60)) + i * 1000).toISOString() : stamp,
  };
}

const penaltyFor = (metric, value, rand) => (qualityBreach(metric, value) ? 100 * (1 + Math.floor(rand() * 3)) : 0);

function quality(i, now, stamp) {
  const rand = mulberry32(9000 + i);
  const week = addDays(mondayOf(istDay(now)), -7);
  const metric = METRICS[i % METRICS.length];
  const value = metric === 'rating' ? round(3.5 + rand() * 1.5, 1) : round(rand() * 100, 1);
  return {
    event_id: `UQ-FEED-${String(i).padStart(4, '0')}`,
    driver_id: driverId(((i - 1) % BASE_QUALITY) + 1),
    week,
    metric,
    value,
    penalty: penaltyFor(metric, value, rand),
    updated_at: i <= BASE_QUALITY ? istStamp(addDays(week, 6), 23 * 60) : stamp,
  };
}

function feed(req, total, make) {
  const since = sinceMs(req.query);
  if (Number.isNaN(since)) return { status: 400, json: { error: 'since must be an ISO timestamp' } };
  const items = Array.from({ length: total }, (_, k) => make(k + 1)).filter((r) => since === undefined || Date.parse(r.updated_at) > since);
  const paged = paginate(items, req.query);
  return paged ? { json: paged } : { status: 400, json: { error: 'page and size must be positive integers (size at most 500)' } };
}

function fleet(kind) {
  return (req) => {
    const { vehicle_id: vehicle, driver_id: driver } = req.body ?? {};
    if (typeof vehicle !== 'string' || !vehicle || typeof driver !== 'string' || !driver) return { status: 400, json: { ok: false, error: 'vehicle_id and driver_id are required' } };
    if (req.headers.authorization !== undefined && !bearerValid(req.headers.authorization)) return { status: 401, json: { ok: false, error: 'invalid_token' } };
    const key = req.headers['idempotency-key'];
    const scoped = key ? `${kind}:${key}` : null;
    let ref = scoped ? state.refs.get(scoped) : undefined;
    if (!ref) {
      ref = `UF-${kind.toUpperCase()}-${String(++state.refSeq).padStart(5, '0')}`;
      if (scoped) state.refs.set(scoped, ref);
      const stats = state.fleet.get(vehicle) ?? { assigns: 0, unassigns: 0 };
      stats[kind === 'assign' ? 'assigns' : 'unassigns'] += 1;
      state.fleet.set(vehicle, stats);
    }
    if (kind === 'assign') state.assigned.set(vehicle, driver);
    else if (state.assigned.get(vehicle) === driver) state.assigned.delete(vehicle);
    return { json: { ok: true, ref } };
  };
}

function search(req) {
  if (!bearerValid(req.headers.authorization)) return { status: 401, json: { error: 'invalid_token' } };
  const q = (req.query.get('q') ?? '').trim().toLowerCase();
  const city = (req.query.get('city') ?? '').trim().toLowerCase();
  const items = [];
  for (let n = 1; n <= VEHICLE_COUNT; n++) {
    const v = vehicleAt(n);
    if (city && v.city.toLowerCase() !== city) continue;
    if (q && !v.registration.toLowerCase().includes(q) && !v.uber_vehicle_id.toLowerCase().includes(q)) continue;
    items.push({ vehicle_id: v.uber_vehicle_id, registration: v.registration, city: v.city, assigned_driver_id: state.assigned.get(v.uber_vehicle_id) ?? null });
  }
  const paged = paginate(items, req.query);
  return paged ? { json: paged } : { status: 400, json: { error: 'page and size must be positive integers (size at most 500)' } };
}

export default [
  {
    method: 'GET',
    path: '/uber/trips',
    handle(req) {
      const now = Date.now();
      const day = addDays(istDay(now), -1);
      const total = BASE_TRIPS + state.added.trips.length;
      const bad = req.query.has('bad') ? Number(req.query.get('bad')) : null;
      const out = feed(req, total, (i) => trip(i, day, state.added.trips[i - BASE_TRIPS - 1]));
      if (bad !== null && out.json?.items) for (const t of out.json.items) if (t.trip_id === `UT-FEED-${String(bad).padStart(5, '0')}`) t.fare = 'not-a-number';
      return out;
    },
  },
  { method: 'GET', path: '/uber/quality', handle: (req) => feed(req, BASE_QUALITY + state.added.quality.length, (i) => quality(i, Date.now(), state.added.quality[i - BASE_QUALITY - 1])) },
  { method: 'POST', path: '/uber/fleet/assign', handle: fleet('assign') },
  { method: 'POST', path: '/uber/fleet/unassign', handle: fleet('unassign') },
  { method: 'GET', path: '/uber/fleet/search', handle: search },
  { method: 'GET', path: '/uber/fleet/stats/:vehicleId', handle: (req) => ({ json: { ...(state.fleet.get(req.params.vehicleId) ?? { assigns: 0, unassigns: 0 }) } }) },
  {
    method: 'POST',
    path: '/uber/_admin/add',
    handle(req) {
      const stream = req.query.get('stream') ?? 'trips';
      const n = req.query.has('n') ? Number(req.query.get('n')) : 1;
      if (!(stream in state.added)) return { status: 400, json: { error: 'stream must be trips or quality' } };
      if (!Number.isInteger(n) || n < 1 || n > 10_000) return { status: 400, json: { error: 'n must be an integer from 1 to 10000' } };
      const stamp = new Date().toISOString();
      for (let k = 0; k < n; k++) state.added[stream].push(stamp);
      return { json: { added: n, stream, total: (stream === 'trips' ? BASE_TRIPS : BASE_QUALITY) + state.added[stream].length } };
    },
  },
  { method: 'POST', path: '/uber/_admin/reset', handle: () => (reset(), { json: { ok: true } }) },
];
