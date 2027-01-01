"use client";

import * as React from "react";
import { LocateFixedIcon } from "lucide-react";
import { locationMapUrl, locationSummary, type LocationValue } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { captureFailureMessage, captureLocation, manualLocation, type CaptureFailure } from "@wb/core/table-grid/location-capture";
import { dash, readCls } from "./shared";
import type { FieldWidgetProps } from "../types";

const asLocation = (v: unknown): LocationValue | null =>
  typeof v === "object" && v !== null && "lat" in v && "lng" in v ? (v as LocationValue) : null;

function Fix({ fix }: { fix: LocationValue }) {
  return (
    <p>
      <span className="font-medium">{locationSummary(fix)}</span>
      <span className="block text-xs text-muted-foreground">
        Taken {new Date(fix.captured_at).toLocaleString()} ·{" "}
        <a className="underline" href={locationMapUrl(fix)} target="_blank" rel="noreferrer noopener">
          open map
        </a>
      </span>
    </p>
  );
}

/**
 * location: one GPS fix. "Use my location" asks the browser only when pressed (never on load); the result shows with its accuracy and a
 * map link. When access is blocked or the browser has no GPS, the position can be typed by hand (no accuracy, time of typing). The server
 * checks range and time again: the value is what the device claimed, not proof of presence.
 */
export function LocationField({ field, value, onChange, onBlur, error, mode, required, describedBy, id }: FieldWidgetProps) {
  const fix = asLocation(value);
  const [busy, setBusy] = React.useState(false);
  const [failure, setFailure] = React.useState<CaptureFailure | null>(null);
  const [manual, setManual] = React.useState(false);
  const [lat, setLat] = React.useState("");
  const [lng, setLng] = React.useState("");
  const [typedError, setTypedError] = React.useState<string | null>(null);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true; // strict mode runs the cleanup once between two mounts
    return () => {
      alive.current = false;
    };
  }, []);
  const idBase = React.useId();

  if (mode === "read") return fix ? <div className={readCls}><Fix fix={fix} /></div> : <p className={readCls}>{dash(null)}</p>;

  const capture = async () => {
    setBusy(true);
    setFailure(null);
    setTypedError(null);
    const r = await captureLocation(typeof navigator === "undefined" ? undefined : navigator.geolocation);
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) {
      setManual(false);
      onChange(r.value);
      onBlur?.();
    } else {
      setFailure(r.reason);
      setManual(true);
    }
  };
  const apply = () => {
    const r = manualLocation(lat, lng, new Date(), fix);
    if (!r.ok) return setTypedError(r.message);
    setTypedError(null);
    setManual(false);
    onChange(r.value);
    onBlur?.();
  };
  const err = typedError ? `${idBase}-err` : undefined;
  return (
    <div className="space-y-2" role="group" aria-describedby={describedBy}>
      <div className="flex flex-wrap items-center gap-2">
        <Button id={id} type="button" variant="outline" size="sm" aria-label={`${busy ? "Getting your position" : fix ? "Update my location" : "Use my location"}, ${field.label}`} disabled={busy || field.read_only} aria-invalid={!!error} aria-required={required || undefined} onClick={() => void capture()}>
          <LocateFixedIcon aria-hidden /> {busy ? "Getting your position…" : fix ? "Update my location" : "Use my location"}
        </Button>
        {fix && !field.read_only ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => { onChange(null); onBlur?.(); }}>
            Clear
          </Button>
        ) : null}
      </div>
      <div aria-live="polite" className="min-h-5 text-sm">
        {fix ? <Fix fix={fix} /> : null}
        {failure ? <p role="alert" className="text-destructive">{captureFailureMessage(failure)}</p> : null}
      </div>
      {field.read_only ? null : manual ? (
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1 text-xs" htmlFor={`${idBase}-lat`}>
            Latitude
            <input id={`${idBase}-lat`} inputMode="decimal" autoComplete="off" value={lat} onChange={(e) => setLat(e.target.value)} aria-invalid={typedError ? true : undefined} aria-describedby={err} className="h-9 w-full rounded-md border bg-background px-2 text-base md:text-sm" />
          </label>
          <label className="space-y-1 text-xs" htmlFor={`${idBase}-lng`}>
            Longitude
            <input id={`${idBase}-lng`} inputMode="decimal" autoComplete="off" value={lng} onChange={(e) => setLng(e.target.value)} aria-invalid={typedError ? true : undefined} aria-describedby={err} className="h-9 w-full rounded-md border bg-background px-2 text-base md:text-sm" />
          </label>
          {typedError ? <p id={err} role="alert" className="col-span-2 text-xs text-destructive">{typedError}</p> : null}
          <div className="col-span-2 flex gap-2">
            <Button type="button" size="sm" onClick={apply} disabled={lat.trim() === "" && lng.trim() === ""}>Use these coordinates</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => { setManual(false); setTypedError(null); }}>Cancel</Button>
          </div>
        </div>
      ) : (
        <button type="button" className="text-xs underline" onClick={() => setManual(true)}>
          Enter the position by hand
        </button>
      )}
    </div>
  );
}
