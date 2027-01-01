import { z } from 'zod';

// CE-O4: the location column. A cell holds one GPS fix: where (lat, lng in degrees, WGS84), how sure (accuracy, the radius in
// metres, or null when typed by hand), and when (captured_at, ISO 8601). Pure (no I/O): the descriptor, the server and the
// browser all run `validateLocation`, so the server is the authority and the capture control mirrors it.

export const LOCATION_LIMITS = Object.freeze({
  /** A fix claiming to be worse than this is not a position (the radius of the earth is 6.4 million m; GPS is metres, cell towers kilometres). */
  maxAccuracyMeters: 100_000,
  /** Stored precision: 7 decimals is about 1 cm, finer is noise. */
  decimals: 7,
  /** A capture time further ahead of the server's clock than this is refused (clock skew allowed, a spoofed future time not). */
  maxFutureMs: 5 * 60_000,
});

export interface LocationValue {
  lat: number;
  lng: number;
  /** Radius of uncertainty in metres; null when the position was typed by hand. */
  accuracy: number | null;
  /** When the position was taken (ISO 8601, UTC). */
  captured_at: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const LocationValueSchema: z.ZodType<LocationValue> = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(LOCATION_LIMITS.maxAccuracyMeters).nullable(),
  captured_at: z.string().regex(ISO),
});

export type LocationResult = { ok: true; value: LocationValue | null } | { ok: false; message: string };

const round = (n: number): number => Number(n.toFixed(LOCATION_LIMITS.decimals));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A real calendar day and clock time: `2026-02-30` and `T25:00` parse to a different moment in `Date.parse`, so the parts are checked. */
function realTime(at: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(at);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number) as [number, number, number, number, number, number];
  if (h > 23 || mi > 59 || sec > 59) return false;
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
}
const KEYS = new Set(['lat', 'lng', 'accuracy', 'captured_at']);

/**
 * Checks and normalises one cell: coordinates rounded to 7 decimals, `captured_at` as UTC ISO, a missing accuracy as null.
 * Everything in the cell is client-supplied and untrusted: the server checks shape and range, not that the device was there.
 * `captured_at` must be a real time and not more than `maxFutureMs` after `now` (the server's clock on the server).
 */
export function validateLocation(value: unknown, required: boolean, now: Date = new Date()): LocationResult {
  if (value === undefined || value === null || value === '') return required ? { ok: false, message: 'Required' } : { ok: true, value: null };
  if (!isObject(value)) return { ok: false, message: 'Expected a location' };
  for (const k of Object.keys(value)) if (!KEYS.has(k)) return { ok: false, message: `Unknown location field ${k}` };
  const { lat, lng, accuracy, captured_at: at } = value;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return { ok: false, message: 'Latitude must be between -90 and 90' };
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) return { ok: false, message: 'Longitude must be between -180 and 180' };
  let acc: number | null = null;
  if (accuracy !== undefined && accuracy !== null) {
    if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > LOCATION_LIMITS.maxAccuracyMeters) {
      return { ok: false, message: `Accuracy must be between 0 and ${LOCATION_LIMITS.maxAccuracyMeters} metres` };
    }
    acc = Math.round(accuracy * 10) / 10;
  }
  if (typeof at !== 'string' || !ISO.test(at) || !realTime(at) || Number.isNaN(Date.parse(at))) return { ok: false, message: 'Invalid capture time' };
  if (Date.parse(at) > now.getTime() + LOCATION_LIMITS.maxFutureMs) return { ok: false, message: 'Capture time cannot be in the future' };
  return { ok: true, value: { lat: round(lat), lng: round(lng), accuracy: acc, captured_at: new Date(at).toISOString() } };
}

/** "12.971599, 77.594566 (±15 m)" for lists and exports; "" when empty. */
export function locationSummary(value: LocationValue | null | undefined): string {
  if (!value) return '';
  const base = `${value.lat.toFixed(6)}, ${value.lng.toFixed(6)}`;
  return value.accuracy === null ? `${base} (entered by hand)` : `${base} (±${Math.round(value.accuracy)} m)`;
}

/** A map link for the fix (OpenStreetMap: no key, no tracking script). */
export function locationMapUrl(value: LocationValue): string {
  return `https://www.openstreetmap.org/?mlat=${value.lat}&mlon=${value.lng}#map=17/${value.lat}/${value.lng}`;
}
