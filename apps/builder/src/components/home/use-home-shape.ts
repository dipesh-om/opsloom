"use client";

import * as React from "react";
import { formatShape, parseShape, shapeCookieName, type HomeShape } from "./home-shape";

const YEAR = 60 * 60 * 24 * 365;

/** Remember part of what Home showed (the server page reads the cookie, so the first paint and the hydration reserve the same height). */
export function rememberShape(seg: string, patch: Partial<HomeShape>) {
  try {
    const name = shapeCookieName(seg);
    const raw = document.cookie.split("; ").find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
    const next = formatShape({ ...(parseShape(raw) ?? { attention: 0, firstSteps: false, cards: 1 }), ...patch });
    if (raw !== next) document.cookie = `${name}=${next}; path=/; max-age=${YEAR}; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  } catch {
    /* no cookies: the next load reserves nothing */
  }
}

/** Remember `patch` once `ready` (the data it comes from has loaded). */
export function useRememberShape(seg: string, ready: boolean, patch: Partial<HomeShape>) {
  const key = formatShape({ attention: 0, firstSteps: false, cards: 1, ...patch });
  React.useEffect(() => {
    if (ready) rememberShape(seg, patch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seg, ready, key]);
}
