// Named icons for data-driven nav items (a module's or section's `icon` column). Only this allow-list is
// bundled (importing lucide's whole name map would ship every icon). Unknown names fall back to an emoji
// (when the string is one) or the default grid icon in the item's colour.
import * as React from "react";
import { moduleColor } from "./module-default";
import {
  LayoutGridIcon,
  BanknoteIcon,
  BarChart3Icon,
  BoxIcon,
  BriefcaseIcon,
  BuildingIcon,
  CalendarIcon,
  CarIcon,
  ClipboardListIcon,
  CreditCardIcon,
  FileTextIcon,
  FolderIcon,
  HeadphonesIcon,
  HomeIcon,
  InboxIcon,
  LifeBuoyIcon,
  MapPinIcon,
  MegaphoneIcon,
  MessageSquareIcon,
  PackageIcon,
  PhoneIcon,
  ReceiptIcon,
  ShieldIcon,
  ShoppingCartIcon,
  StoreIcon,
  TagIcon,
  TicketIcon,
  TruckIcon,
  UserIcon,
  UserPlusIcon,
  UsersIcon,
  WalletIcon,
  WrenchIcon,
} from "lucide-react";
import { type NavIconName } from "./icon-names";
import type { NavIcon } from "./types";

export const NAV_ICONS: Record<NavIconName, NavIcon> = {
  banknote: BanknoteIcon,
  "bar-chart": BarChart3Icon,
  box: BoxIcon,
  briefcase: BriefcaseIcon,
  building: BuildingIcon,
  calendar: CalendarIcon,
  car: CarIcon,
  "clipboard-list": ClipboardListIcon,
  "credit-card": CreditCardIcon,
  "file-text": FileTextIcon,
  folder: FolderIcon,
  headphones: HeadphonesIcon,
  home: HomeIcon,
  inbox: InboxIcon,
  "life-buoy": LifeBuoyIcon,
  "map-pin": MapPinIcon,
  megaphone: MegaphoneIcon,
  "message-square": MessageSquareIcon,
  package: PackageIcon,
  phone: PhoneIcon,
  receipt: ReceiptIcon,
  shield: ShieldIcon,
  "shopping-cart": ShoppingCartIcon,
  store: StoreIcon,
  tag: TagIcon,
  ticket: TicketIcon,
  truck: TruckIcon,
  user: UserIcon,
  "user-plus": UserPlusIcon,
  users: UsersIcon,
  wallet: WalletIcon,
  wrench: WrenchIcon,
};

/** A lucide component for an allow-listed icon name ("car", "user-plus", "UserPlus", "user_plus"). */
export function namedIcon(name: string | null | undefined): NavIcon | null {
  if (!name) return null;
  const key = name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase()
    .replace(/-icon$/, "");
  return (NAV_ICONS as Record<string, NavIcon | undefined>)[key] ?? null;
}

/** True when the string is an emoji (pictographic), not a word such as an unknown icon name. */
export function isEmoji(s: string | null | undefined): boolean {
  return !!s && /\p{Extended_Pictographic}/u.test(s) && s.length <= 16;
}

/** The element for an allow-listed icon name, or null (an element, so callers don't create components in render). */
export function namedIconElement(name: string | null | undefined, className?: string): React.ReactElement | null {
  const Icon = namedIcon(name);
  return Icon ? React.createElement(Icon, { className }) : null;
}

/**
 * A module's (or nav item's) icon: an allow-listed lucide name, else the emoji, else the default grid icon in the module's colour
 * (its own, or a category colour by `index`). The one place this fallback chain lives (sidebar items, the ops sidebar, the command palette).
 */
export function ModuleIcon({ icon, color, index }: { icon: string | null | undefined; color?: string | null; index?: number }) {
  const Named = namedIcon(icon);
  if (Named) return <Named aria-hidden className="size-4 shrink-0" style={{ color: moduleColor(color, index ?? 0) }} />;
  if (isEmoji(icon)) return <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-[13px] leading-none">{icon}</span>;
  return <LayoutGridIcon aria-hidden className="size-4 shrink-0" style={{ color: moduleColor(color, index ?? 0) }} />;
}
