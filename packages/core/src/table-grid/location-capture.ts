// Pure helpers of the location editor (CE-O4): turning the browser's geolocation answer or hand-typed coordinates into the
// cell value, and the reasons a capture can fail as messages. No React, no network; the browser object is passed in so tests
// can stand in for it.
import { validateLocation, type LocationValue } from "@wb/types";

export type CaptureFailure = "denied" | "unavailable" | "timeout" | "unsupported";

export type CaptureResult = { ok: true; value: LocationValue } | { ok: false; reason: CaptureFailure };

/** The part of `navigator.geolocation` this uses. */
export interface GeolocationLike {
  getCurrentPosition(
    success: (p: { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number }) => void,
    error: (e: { code: number }) => void,
    options?: { enableHighAccuracy?: boolean; timeout?: number; maximumAge?: number },
  ): void;
}

export const CAPTURE_TIMEOUT_MS = 15_000;

/** One high-accuracy fix, never a cached one (a stale position is worse than none). Resolves, never rejects. */
export function captureLocation(geo: GeolocationLike | undefined | null, now: () => Date = () => new Date()): Promise<CaptureResult> {
  if (!geo) return Promise.resolve({ ok: false, reason: "unsupported" });
  return new Promise((resolve) => {
    try {
      geo.getCurrentPosition(
        (p) => {
          const r = validateLocation(
            { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, captured_at: new Date(p.timestamp || now().getTime()).toISOString() },
            true,
          );
          resolve(r.ok && r.value ? { ok: true, value: r.value } : { ok: false, reason: "unavailable" });
        },
        // GeolocationPositionError: 1 permission denied, 2 position unavailable, 3 timeout
        (e) => resolve({ ok: false, reason: e.code === 1 ? "denied" : e.code === 3 ? "timeout" : "unavailable" }),
        { enableHighAccuracy: true, timeout: CAPTURE_TIMEOUT_MS, maximumAge: 0 },
      );
    } catch {
      resolve({ ok: false, reason: "unsupported" });
    }
  });
}

/** What to tell the person, and that typing the position by hand is the way on. */
export function captureFailureMessage(reason: CaptureFailure): string {
  switch (reason) {
    case "denied":
      return "Location access is blocked for this site. Allow it in your browser settings and try again, or enter the position by hand.";
    case "timeout":
      return "Could not get a position in time. Try again outdoors or with a better signal, or enter the position by hand.";
    case "unsupported":
      return "This browser cannot share its location. Enter the position by hand.";
    default:
      return "Your device could not work out its position. Try again, or enter the position by hand.";
  }
}

/**
 * Hand-typed latitude and longitude (decimal degrees, `12.9716` or `12.9716, 77.5946` pasted into either box) into a value with
 * no accuracy, stamped `now` (unless they equal `original`'s, which is returned as it was). Returns the field-level message when it does not fit.
 */
export function manualLocation(latText: string, lngText: string, now: Date = new Date(), original?: LocationValue | null): { ok: true; value: LocationValue } | { ok: false; message: string } {
  let lat = latText.trim();
  let lng = lngText.trim();
  if (lng === "" && lat.includes(",")) [lat, lng] = lat.split(",").map((s) => s.trim()) as [string, string]; // "12.97, 77.59" pasted into the first box
  const num = (t: string): number => (/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : Number.NaN);
  const r = validateLocation({ lat: num(lat), lng: num(lng), accuracy: null, captured_at: now.toISOString() }, true);
  if (!r.ok || !r.value) return { ok: false, message: r.ok ? "Enter a latitude and longitude" : r.message };
  // typed back unchanged: keep the real fix with its accuracy and time rather than a hand-entered copy
  if (original && r.value.lat === original.lat && r.value.lng === original.lng) return { ok: true, value: original };
  return { ok: true, value: r.value };
}
