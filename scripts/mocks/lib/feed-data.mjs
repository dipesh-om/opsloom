// Deterministic demo identities shared by the Uber and feed mocks (Track I Task 10a) and, by import, the demo seeder.
// The seeder must use these helpers for the natural keys the feeds refer to: vehicle registration, `gps_device_id`,
// `uber_vehicle_id`, `uber_driver_id`, and the phones of salaried DPs (Cashfree maps `agent_mobile` to `dps.phone`).

export const VEHICLE_COUNT = 60;
export const DRIVER_COUNT = 120;
export const SALARIED_COUNT = 24;
export const GPS_VENDORS = ['etrans', 'fleetogenic', 'tvs', 'intellicar'];

const pad = (n, w = 4) => String(n).padStart(w, '0');

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Vehicle `n` (1-based): Pune 1–26, Mumbai 27–44, Bengaluru 45–60 (the demo's 60 vehicles). */
export function vehicleAt(n) {
  const city = n <= 26 ? 'Pune' : n <= 44 ? 'Mumbai' : 'Bengaluru';
  const registration = city === 'Pune' ? `MH12AB${1000 + n}` : city === 'Mumbai' ? `MH02AB${2000 + n}` : `KA01AB${3000 + n}`;
  return { registration, city, gps_device_id: `GPS-${pad(n)}`, uber_vehicle_id: `UBV-${pad(n)}`, vendor: GPS_VENDORS[(n - 1) % GPS_VENDORS.length] };
}
export const driverId = (n) => `UBD-${pad(n)}`;
export const rfid = (n) => `RF-${pad(n)}`;
/** Salaried DP `k` (1-based; DPs 97–120): its RFID is `RF-0096+k`, its phone this. */
export const salariedPhone = (k) => `+9190000${pad(k, 5)}`;

// --- IST days ---
const IST_MS = 5.5 * 3600e3;
const DAY_MS = 24 * 3600e3;
export const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const istStamp = (day, minutes) => `${day}T${pad(Math.floor(minutes / 60), 2)}:${pad(minutes % 60, 2)}:00+05:30`;
export function mondayOf(day) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}
export const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

// --- paging ---
const MAX_SIZE = 500;
/** Query `page` (1-based) and `size` (default 50, at most 500) over `items`; `null` when a parameter is malformed. */
export function paginate(items, query, defaultSize = 50) {
  const page = query.has('page') ? Number(query.get('page')) : 1;
  const size = query.has('size') ? Number(query.get('size')) : defaultSize;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(size) || size < 1 || size > MAX_SIZE) return null;
  return { items: items.slice((page - 1) * size, page * size), page, size, total: items.length };
}

/** `?since=` as epoch ms; undefined when absent; NaN when malformed. */
export function sinceMs(query) {
  const raw = query.get('since');
  return raw === null || raw === '' ? undefined : Date.parse(raw);
}
export const round = (v, dp = 2) => Math.round(v * 10 ** dp) / 10 ** dp;

/** Whether a weekly quality metric breaches its threshold (a penalty applies): low acceptance rate or rating, high cancellation rate or late-start count. */
export function qualityBreach(metric, value) {
  return metric === 'acceptance_rate' ? value < 40 : metric === 'cancellation_rate' ? value > 60 : metric === 'rating' ? value < 4 : value > 60;
}
