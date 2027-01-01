"use client";

import * as React from "react";
import { Maximize2Icon, Minimize2Icon, PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";

const MIN = 320;
const DEFAULT = 360;
const STORAGE_KEY = "wb.inspector-width";
const STEP = 24;

/** The one source of the bounds: at most 60% of the window, at least MIN (or the cap itself in a window too narrow for MIN). */
const boundsFor = (vw: number) => {
  const max = Math.round(vw * 0.6);
  return { min: Math.min(MIN, max), max };
};
const clampTo = (w: number, vw: number) => {
  const { min, max } = boundsFor(vw);
  return Math.min(Math.max(w, min), max);
};

const readStored = (): number | null => {
  try {
    const n = Number(window.localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null; // storage blocked: the default
  }
};
const subscribeStored = (cb: () => void) => {
  window.addEventListener("storage", cb);
  return () => window.removeEventListener("storage", cb);
};

const subscribeResize = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};

/**
 * The builder's right-hand inspector: resizable by its left edge (drag, or arrow keys on the focused handle), with an
 * expand/collapse button. Below `xl` (1280) it is closed by default and opens over the canvas (the toggle, or selecting something); from `xl` up it is always a side column. The width is remembered per browser. The bounds come from the window width alone (boundsFor); in a window too narrow for resizing the handle and button are off.
 */
export function InspectorPanel({ children, selectionKey, openRequest = 0, onCover }: { children: React.ReactNode; selectionKey: string | null; openRequest?: number; onCover?: (px: number) => void }) {
  const vw = React.useSyncExternalStore(subscribeResize, () => window.innerWidth, () => 1280);
  const { min, max } = boundsFor(vw);
  // The wanted width: what the user set here, else the stored one, else the default. What renders is always clamped to the current bounds, so a resize re-clamps for free.
  const stored = React.useSyncExternalStore(subscribeStored, readStored, () => null);
  const [chosen, setWanted] = React.useState<number | null>(null);
  const width = clampTo(chosen ?? stored ?? DEFAULT, vw);

  // Below `xl` only: open over the canvas. Selecting something opens it (adjusted while rendering, not in an effect).
  const [open, setOpen] = React.useState(false);
  const [seenKey, setSeenKey] = React.useState(selectionKey);
  if (seenKey !== selectionKey) {
    setSeenKey(selectionKey);
    if (selectionKey) setOpen(true);
  }
  // `openRequest` changes when a problem link jumps to something that may already be selected: show it.
  const [seenOpen, setSeenOpen] = React.useState(openRequest);
  if (seenOpen !== openRequest) {
    setSeenOpen(openRequest);
    setOpen(true);
  }

  // How much of the canvas the panel covers right now: its width while it is an overlay (below xl and open), else 0 (a side column covers nothing).
  const covering = open && vw < 1280 ? width : 0;
  React.useEffect(() => onCover?.(covering), [covering, onCover]);

  const apply = (w: number, persist: boolean) => {
    const next = clampTo(w, vw);
    setWanted(next);
    if (!persist) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      /* not remembered */
    }
  };

  const expanded = width > DEFAULT + STEP;
  const canResize = max - min >= STEP;
  // Ends an in-progress drag (pointer up/cancel, or the panel unmounting), so no window listener outlives it.
  const openBtn = React.useRef<HTMLButtonElement>(null);
  const raf = React.useRef(0);
  React.useEffect(() => () => cancelAnimationFrame(raf.current), []);
  // Closing the overlay hides the focused control, so hand focus back to the opener (it is un-hidden on the next render).
  const close = () => {
    setOpen(false);
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => openBtn.current?.focus());
  };
  const stopDrag = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => stopDrag.current?.(), []);
  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canResize) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let last = startW;
    const move = (ev: PointerEvent) => {
      last = clampTo(startW + (startX - ev.clientX), vw);
      setWanted(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      stopDrag.current = null;
      apply(last, true);
    };
    stopDrag.current = up;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  return (
    <>
    <Button
      type="button"
      size="icon"
      variant="outline"
      className={`absolute top-2 right-2 z-10 bg-background xl:hidden pointer-coarse:size-11 ${open ? "hidden" : ""}`}
      ref={openBtn}
      data-testid="inspector-open"
      aria-label="Show the inspector"
      aria-expanded={open}
      onClick={() => setOpen(true)}
    >
      <PanelRightOpenIcon />
    </Button>
    <aside
      className={`overflow-x-hidden overflow-y-auto border-l bg-background p-4 text-sm xl:relative xl:shrink-0 ${open ? "absolute inset-y-0 right-0 z-20 shadow-lg max-xl:max-w-full xl:shadow-none" : "max-xl:hidden"}`}
      style={{ width }}
      data-testid="inspector"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open && !e.defaultPrevented && e.currentTarget.contains(e.target as Node) && !window.matchMedia("(min-width: 1280px)").matches) close();
      }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        tabIndex={canResize ? 0 : -1}
        data-testid="inspector-resize"
        onPointerDown={startDrag}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") apply(width + STEP, true);
          else if (e.key === "ArrowRight") apply(width - STEP, true);
          else return;
          e.preventDefault();
        }}
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none pointer-coarse:w-3"
      />
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="absolute top-1 right-9 z-10 size-7 xl:hidden pointer-coarse:size-11 pointer-coarse:right-12"
        data-testid="inspector-close"
        aria-label="Hide the inspector"
        onClick={close}
      >
        <PanelRightCloseIcon />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="absolute top-1 right-1 z-10 size-7 pointer-coarse:size-11"
        data-testid="inspector-expand"
        disabled={!canResize}
        aria-label={expanded ? "Narrow the inspector" : "Widen the inspector"}
        onClick={() => apply(expanded ? DEFAULT : max, true)}
      >
        {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
      </Button>
      {children}
    </aside>
    </>
  );
}
