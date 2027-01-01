"use client";

import * as React from "react";
import { LocateFixedIcon } from "lucide-react";
import { locationMapUrl, locationSummary, type LocationValue } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import type { CellEditorProps } from "@wb/ui/blocks/data-grid";
import { captureFailureMessage, captureLocation, manualLocation, type CaptureFailure } from "../location-capture";
import { EditorPopover } from "./shell";

const asLocation = (v: unknown): LocationValue | null =>
  typeof v === "object" && v !== null && "lat" in v && "lng" in v ? (v as LocationValue) : null;

/**
 * A GPS fix for the cell: "Use my location" asks the browser (only on this press, never on open), the result shows with its
 * accuracy before anything is saved. When access is blocked or the browser has no GPS the same panel offers the position typed
 * by hand (no accuracy, flagged as entered by hand). Save commits, Escape or clicking away cancels, Clear empties the cell.
 */
export function LocationEditor({ value, onCommit, onCancel, label }: CellEditorProps) {
  const original = asLocation(value);
  const [pending, setPending] = React.useState<LocationValue | null>(original);
  const [busy, setBusy] = React.useState(false);
  const [failure, setFailure] = React.useState<CaptureFailure | null>(null);
  const [manual, setManual] = React.useState(false);
  const [lat, setLat] = React.useState(original ? String(original.lat) : "");
  const [lng, setLng] = React.useState(original ? String(original.lng) : "");
  const [error, setError] = React.useState<string | null>(null);
  const ref = React.useRef<HTMLButtonElement>(null);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true; // strict mode runs the cleanup once between two mounts
    ref.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  const capture = async () => {
    setBusy(true);
    setFailure(null);
    setError(null);
    const r = await captureLocation(typeof navigator === "undefined" ? undefined : navigator.geolocation);
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) {
      setPending(r.value);
      setManual(false);
    } else {
      setFailure(r.reason);
      setManual(true);
    }
  };

  const save = () => {
    if (manual && (lat.trim() !== "" || lng.trim() !== "")) {
      const r = manualLocation(lat, lng, new Date(), original);
      if (!r.ok) return setError(r.message);
      return onCommit(r.value);
    }
    onCommit(pending);
  };

  const idBase = React.useId();
  const name = label ? `Edit cell: ${label}` : "Edit cell";
  return (
    <EditorPopover width="w-[min(22rem,calc(100vw-1rem))]" onDismiss={() => onCancel()} onEscape={onCancel}>
      <div role="group" aria-label={name} className="space-y-3 p-3 text-sm">
        <Button ref={ref} type="button" variant="outline" className="w-full" onClick={() => void capture()} disabled={busy}>
          <LocateFixedIcon aria-hidden /> {busy ? "Getting your position…" : pending ? "Update my location" : "Use my location"}
        </Button>
        <div aria-live="polite" className="min-h-5">
          {pending && !manual ? (
            <p>
              <span className="font-medium">{locationSummary(pending)}</span>
              <span className="block text-xs text-muted-foreground">
                Taken {new Date(pending.captured_at).toLocaleString()} ·{" "}
                <a className="underline" href={locationMapUrl(pending)} target="_blank" rel="noreferrer noopener">
                  open map
                </a>
              </span>
            </p>
          ) : null}
          {failure ? (
            <p role="alert" className="text-destructive">
              {captureFailureMessage(failure)}
            </p>
          ) : null}
        </div>
        {manual ? (
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1 text-xs" htmlFor={`${idBase}-lat`}>
              Latitude
              <input
                id={`${idBase}-lat`}
                inputMode="decimal"
                autoComplete="off"
                value={lat}
                onChange={(e) => setLat(e.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${idBase}-err` : undefined}
                className="h-9 w-full rounded-md border bg-background px-2 text-base md:text-sm"
              />
            </label>
            <label className="space-y-1 text-xs" htmlFor={`${idBase}-lng`}>
              Longitude
              <input
                id={`${idBase}-lng`}
                inputMode="decimal"
                autoComplete="off"
                value={lng}
                onChange={(e) => setLng(e.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${idBase}-err` : undefined}
                className="h-9 w-full rounded-md border bg-background px-2 text-base md:text-sm"
              />
            </label>
            {error ? (
              <p id={`${idBase}-err`} role="alert" className="col-span-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        ) : (
          <button type="button" className="text-xs underline" onClick={() => setManual(true)}>
            Enter the position by hand
          </button>
        )}
        <div className="flex justify-between gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => onCommit(null)} disabled={!original && !pending}>
            Clear
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={save} disabled={busy || (!pending && !(manual && (lat.trim() !== "" || lng.trim() !== "")))}>
              Save
            </Button>
          </div>
        </div>
      </div>
    </EditorPopover>
  );
}
