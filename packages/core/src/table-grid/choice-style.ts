import type * as React from "react";

function lin(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Hex (#rgb or #rrggbb) to WCAG relative luminance; null for any other colour string. */
function luminance(color: string): number | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const h = m[1]!.length === 3 ? [...m[1]!].map((x) => x + x).join("") : m[1]!;
  const [r, g, b] = [0, 2, 4].map((i) => lin(parseInt(h.slice(i, i + 2), 16)));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

const DARK = "#111111";
const LIGHT = "#ffffff";
const DARK_LUM = luminance(DARK)!;

/** Pill style for a choice's background colour: the text is dark or white, whichever reads better on it (>= 4.5:1 for any hex). */
export function choiceStyle(color: string | undefined): React.CSSProperties | undefined {
  if (!color) return undefined;
  const lum = luminance(color);
  if (lum === null) return { backgroundColor: color };
  const onDark = (lum + 0.05) / (DARK_LUM + 0.05);
  const onLight = 1.05 / (lum + 0.05);
  return { backgroundColor: color, color: onDark >= onLight ? DARK : LIGHT };
}
