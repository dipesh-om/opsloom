import type * as React from "react";
import { Badge } from "@wb/ui/components/badge";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { choiceStyle } from "./choice-style";
import { choiceTone } from "./choice-tone";

/** A choice drawn as a pill: a status tone for the six builder colours, today's solid pill for any other colour, the neutral pill for none. */
export function ChoicePill({ color, children, className, title }: { color: string | null | undefined; children: React.ReactNode; className?: string; title?: string }) {
  const tone = choiceTone(color);
  if (tone) return <StatusBadge tone={tone} className={className} title={title}>{children}</StatusBadge>;
  return (
    <Badge variant="secondary" className={className} title={title} style={choiceStyle(color ?? undefined)}>
      {children}
    </Badge>
  );
}
