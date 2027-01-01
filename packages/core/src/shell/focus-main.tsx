"use client";

import * as React from "react";
import { usePathname } from "next/navigation";

/** After a client-side navigation, moves focus to `#main` so keyboard and screen-reader users start at the new page (skipped on first load). */
export function FocusMainOnNavigate() {
  const pathname = usePathname();
  const first = React.useRef(true);
  React.useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const main = document.getElementById("main");
    // Leave focus alone if a control inside the page already has it (an autofocused field after a redirect).
    if (!main || (main.contains(document.activeElement) && document.activeElement !== main)) return;
    main.focus({ preventScroll: true });
  }, [pathname]);
  return null;
}
