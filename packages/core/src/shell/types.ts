import type * as React from "react";

export type NavIcon = React.ComponentType<{ className?: string; style?: React.CSSProperties }>;

export type NavItem = {
  title: string;
  href: string;
  /** A lucide icon component (client-side config only; icons can't cross the server→client boundary). */
  icon?: NavIcon;
  /** A module's `icon` text: an allow-listed lucide name (see ./icons.tsx, e.g. "car") or an emoji. Used when there's no component icon. */
  emoji?: string | null;
  /** Icon colour (e.g. a module's `color`), used by the default grid icon when there's neither icon nor emoji. */
  color?: string | null;
  /** Count shown on the right (hidden when 0/null). */
  badge?: number | string | null;
  /** A small attention dot on the right (e.g. "you have tasks here"). */
  dot?: boolean;
  /** Active only on an exact path match (default: prefix match). */
  exact?: boolean;
  /** Extra path prefixes that also mark this item active. */
  activePrefixes?: string[];
  /** Opens in a new tab / other app (plain <a>). */
  external?: boolean;
};

export type NavGroup = {
  id: string;
  /** Section label; omit for an unlabelled group. */
  label?: string;
  items: NavItem[];
  /** Label toggles the group open/closed (Frappe-style sections). */
  collapsible?: boolean;
  defaultOpen?: boolean;
};

export type ShellUser = {
  id: string;
  email: string | null;
  full_name: string | null;
  avatar_url: string | null;
};

export type ShellWorkspace = {
  id: string;
  name: string;
  slug: string | null;
  role: string;
};
