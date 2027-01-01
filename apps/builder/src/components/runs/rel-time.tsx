"use client";

import { formatDateTime, relativeTime } from "@wb/core/format";

/** A relative time with the exact time on hover. */
export function RelTime({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {relativeTime(iso)}
    </time>
  );
}
