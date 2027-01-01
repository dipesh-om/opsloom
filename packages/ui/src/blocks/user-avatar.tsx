import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@wb/ui/components/avatar";

// Role-token pairs (contrast set by the token layer); no raw palette shades.
const COLORS = [
  "bg-primary text-primary-foreground",
  "bg-success-subtle text-success-foreground",
  "bg-warning-subtle text-warning-foreground",
  "bg-danger-subtle text-danger-foreground",
  "bg-info-subtle text-info-foreground",
  "bg-accent-2-subtle text-accent-2-foreground",
];

export type AvatarUser = {
  id?: string | null;
  full_name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
};

export function initials(name: string): string {
  return (
    name
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .map((w) => w[0])
      .slice(0, 2)
      .join("")
      .toUpperCase() || "?"
  );
}

function colorFor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

/** Round avatar with a colored-initials fallback (stable color per user id). */
export function UserAvatar({
  user,
  size = 24,
  className,
  title,
}: {
  user?: AvatarUser | null;
  size?: number;
  className?: string;
  /** Tooltip text; defaults to the name. Pass `false`-y "" to suppress. */
  title?: string;
}) {
  const name = user?.full_name || user?.email || "?";
  return (
    <Avatar
      title={title ?? name}
      className={cn("shrink-0", className)}
      style={{ width: size, height: size }}
    >
      {user?.avatar_url && <AvatarImage src={user.avatar_url} alt={name} />}
      <AvatarFallback
        className={cn("font-semibold", colorFor(user?.id ?? name))}
        style={{ fontSize: Math.max(9, Math.round(size * 0.4)) }}
      >
        {initials(name)}
      </AvatarFallback>
    </Avatar>
  );
}
