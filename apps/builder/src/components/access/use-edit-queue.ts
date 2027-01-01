"use client";

import * as React from "react";
import { EditQueue } from "./edit-queue";

/** An `EditQueue` that re-renders its component when the overlay changes; `view` is the overlay to render with. */
export function useEditQueue<V>() {
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  const [queue] = React.useState(() => new EditQueue<V>(bump));
  return { queue, view: queue.snapshot() };
}
