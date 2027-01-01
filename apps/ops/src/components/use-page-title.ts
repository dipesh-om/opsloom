"use client";

import * as React from "react";

/** Replaces the static route title ("Table", "Report") with the loaded name, so tabs, history and screen readers tell pages apart. */
export function usePageTitle(name: string | undefined) {
  React.useEffect(() => {
    if (name) document.title = `${name} · Opsloom`;
  }, [name]);
}
