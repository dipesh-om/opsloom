// The field-type registry of the form builder (spec §2.13.10 "Adding a field type"): one entry per type with its
// label, icon, palette group and defaults. The palette, canvas and inspector all read from here. Types the visual
// builder does not edit yet (computed, verification, group) stay editable through the definition JSON.
import {
  AtSignIcon, CalendarClockIcon, CameraIcon, CalendarIcon, CheckSquareIcon, ChevronDownSquareIcon, CoinsIcon, FileIcon, HashIcon,
  Link2Icon, LinkIcon, ListChecksIcon, MapPinIcon, PanelTopIcon, PhoneIcon, TextCursorInputIcon, TextIcon, TypeIcon, UserIcon, type LucideIcon,
} from "lucide-react";
import type { FieldType, FormField } from "@wb/types";

export type FieldTypeInfo = {
  label: string;
  icon: LucideIcon;
  group: "Basic" | "Choice" | "Reference" | "Layout";
  /** Extra props for a freshly added run-local field. */
  defaults?: () => Partial<FormField>;
};

export const FIELD_TYPE_INFO: { [K in FieldType]?: FieldTypeInfo } = {
  text: { label: "Text", icon: TypeIcon, group: "Basic" },
  textarea: { label: "Text area", icon: TextIcon, group: "Basic" },
  number: { label: "Number", icon: HashIcon, group: "Basic" },
  currency: { label: "Currency", icon: CoinsIcon, group: "Basic" },
  date: { label: "Date", icon: CalendarIcon, group: "Basic" },
  datetime: { label: "Date & time", icon: CalendarClockIcon, group: "Basic" },
  email: { label: "Email", icon: AtSignIcon, group: "Basic" },
  phone: { label: "Phone", icon: PhoneIcon, group: "Basic" },
  url: { label: "URL", icon: Link2Icon, group: "Basic" },
  select: { label: "Select", icon: ChevronDownSquareIcon, group: "Choice", defaults: () => ({ rules: { options: [{ value: "option_1", label: "Option 1" }] } }) },
  multiselect: { label: "Multi-select", icon: ListChecksIcon, group: "Choice", defaults: () => ({ rules: { options: [{ value: "option_1", label: "Option 1" }] } }) },
  checkbox: { label: "Checkbox", icon: CheckSquareIcon, group: "Choice" },
  file: { label: "File", icon: FileIcon, group: "Reference" },
  member: { label: "Member", icon: UserIcon, group: "Reference" },
  link: { label: "Link", icon: LinkIcon, group: "Reference" },
  location: { label: "Location", icon: MapPinIcon, group: "Basic" },
  display: { label: "Display", icon: TextCursorInputIcon, group: "Layout" },
  photo_checklist: { label: "Photo checklist", icon: CameraIcon, group: "Reference" },
  panel: { label: "Panel", icon: PanelTopIcon, group: "Layout", defaults: () => ({ label: "Details" }) },
};

export const PALETTE_GROUPS: FieldTypeInfo["group"][] = ["Basic", "Choice", "Reference", "Layout"];

/** Palette order. */
export const FIELD_TYPES = Object.keys(FIELD_TYPE_INFO) as FieldType[];

/**
 * The field types the palette offers as run-local fields. A photo checklist is never one of them: it fills a `photo_checklist`
 * column (a field without a column is refused), so it comes only through the Columns list, which offers it when the table has one.
 */
export function paletteTypes(): FieldType[] {
  return FIELD_TYPES.filter((t) => t !== "photo_checklist");
}

export const FALLBACK_ICON: LucideIcon = TypeIcon;
export const typeLabel = (type: FieldType | string): string => FIELD_TYPE_INFO[type as FieldType]?.label ?? String(type);
export const typeIcon = (type: FieldType | string): LucideIcon => FIELD_TYPE_INFO[type as FieldType]?.icon ?? TypeIcon;

/** Types with a number range (`min`/`max`/`integer`). */
export const NUMERIC_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(["number", "currency"]);
/** Types with a length range (`min_length`/`max_length`/`pattern`). */
export const TEXT_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(["text", "textarea", "email", "url", "phone"]);
