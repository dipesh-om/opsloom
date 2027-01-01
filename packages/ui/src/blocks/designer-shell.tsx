"use client";

import * as React from "react";
import { MonitorIcon, PanelLeftCloseIcon, PanelLeftOpenIcon } from "lucide-react";
import { Button } from "../components/button";
import { cn } from "../lib/utils";

/**
 * The shared frame of every designer (workflow canvas, form designer, ...), DESIGN.md §3 "Designer / canvas":
 * palette | canvas | inspector, each pane scrolling on its own.
 *  - from 1280 (`xl`): all three panes inline;
 *  - 1024-1279: palette and inspector are collapsible overlays on the canvas, closed by default;
 *  - below 768 (`md`): a read-only notice instead of a squeezed 3-pane layout (the canvas is not rendered usefully there).
 * The inspector brings its own resize and toggle (`InspectorPanel` in the builder) and is passed as `inspector`; the
 * palette is wrapped here. Both stay mounted when hidden, so unsaved drafts inside them survive a resize.
 */
export function DesignerShell({
  palette,
  paletteLabel = "Palette",
  inspector,
  children,
  paletteCollapsed = false,
  notice = "The designer needs a wider screen. Open this page on a tablet or desktop (768px or wider) to edit; you can still run and review from here.",
  className,
}: {
  /** Left pane (steps, fields, node types). Omit for designers without one. */
  palette?: React.ReactNode;
  paletteLabel?: string;
  /** Keep the palette an overlay (closed until opened) even from 1280, so the canvas gets its width; set by a canvas that is too wide for it. */
  paletteCollapsed?: boolean;
  /** Right pane; already an `<aside>` that handles its own overlay below 1280. */
  inspector?: React.ReactNode;
  /** The canvas. It owns its own scrolling. */
  children: React.ReactNode;
  /** Shown instead of the panes below 768. */
  notice?: React.ReactNode;
  className?: string;
}) {
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const openBtn = React.useRef<HTMLButtonElement>(null);
  const raf = React.useRef(0);
  React.useEffect(() => () => cancelAnimationFrame(raf.current), []);
  const asideRef = React.useRef<HTMLElement>(null);
  // An open overlay takes focus (its first control) and closes on a click outside it; it covers the start of the canvas while open.
  React.useEffect(() => {
    if (!paletteOpen) return;
    asideRef.current?.querySelector<HTMLElement>("button:not([disabled]), a[href], input:not([disabled])")?.focus();
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!asideRef.current?.contains(t) && !openBtn.current?.contains(t)) setPaletteOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [paletteOpen]);
  const closePalette = () => {
    setPaletteOpen(false);
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => openBtn.current?.focus());
  };
  return (
    <div className={cn("relative flex min-h-0 flex-1", className)} data-testid="designer-shell">
      <div data-testid="designer-notice" className="flex flex-1 items-start gap-2 p-page text-sm text-muted-foreground md:hidden">
        <MonitorIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p className="min-w-0 [overflow-wrap:anywhere]">{notice}</p>
      </div>
      <div className="relative flex min-h-0 flex-1 max-md:hidden">
        {palette && (
          <>
            <Button
              type="button"
              size="icon"
              variant="outline"
              className={cn("absolute top-2 left-2 z-10 bg-background pointer-coarse:size-11", !paletteCollapsed && "xl:hidden", paletteOpen && "hidden")}
              ref={openBtn}
              aria-expanded={paletteOpen}
              data-testid="palette-open"
              aria-label={`Show the ${paletteLabel.toLowerCase()}`}
              title={`Show the ${paletteLabel.toLowerCase()}`}
              onClick={() => setPaletteOpen(true)}
            >
              <PanelLeftOpenIcon />
            </Button>
            <aside
              ref={asideRef}
              aria-label={paletteLabel}
              data-testid="palette"
              onKeyDown={(e) => {
                if (e.key === "Escape" && paletteOpen && !e.defaultPrevented && e.currentTarget.contains(e.target as Node) && (paletteCollapsed || !window.matchMedia("(min-width: 1280px)").matches)) closePalette();
              }}
              className={cn(
                "w-palette overflow-x-hidden overflow-y-auto border-r bg-background p-3 pt-10 text-sm",
                !paletteCollapsed && "xl:relative xl:block xl:shrink-0 xl:pt-3",
                paletteOpen ? cn("absolute inset-y-0 left-0 z-20 shadow-lg max-xl:max-w-full", !paletteCollapsed && "xl:shadow-none") : paletteCollapsed ? "hidden" : "max-xl:hidden",
              )}
            >
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className={cn("absolute top-1 right-1 z-10 size-7 pointer-coarse:size-11", !paletteCollapsed && "xl:hidden")}
                data-testid="palette-close"
                aria-label={`Hide the ${paletteLabel.toLowerCase()}`}
                onClick={closePalette}
              >
                <PanelLeftCloseIcon />
              </Button>
              {palette}
            </aside>
          </>
        )}
        {children}
        {inspector}
      </div>
    </div>
  );
}
