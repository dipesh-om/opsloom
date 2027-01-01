"use client";

import * as React from "react";
import { CheckIcon, ChevronsUpDownIcon, Loader2Icon, XIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@wb/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@wb/ui/components/popover";
import { cn } from "@wb/ui/lib/utils";

export type ComboOption = {
  /** Unique key for React and cmdk. */
  key: string;
  label: string;
  /** Extra text matched by the built-in filter. */
  keywords?: string[];
  icon?: React.ReactNode;
  hint?: React.ReactNode;
  /** Heading of the group this option sits under (groups keep first-appearance order; none = no heading). */
  group?: string;
  /** Tooltip on the label. */
  title?: string;
};

/** The left-hand box of a `itemStyle="checkbox"` row; also for rows a caller adds through `before`/`after`. */
export function ComboCheck({ checked }: { checked: boolean }) {
  return (
    <span
      className={cn(
        "flex size-4 items-center justify-center rounded-sm border",
        checked ? "border-primary bg-primary text-primary-foreground" : "border-input",
      )}
    >
      {checked && <CheckIcon className="size-3 text-current" />}
    </span>
  );
}

/**
 * Searchable single/multi picker (Popover + Command), used by the select-many, member and link fields (@wb/forms re-exports it).
 * For server-side search pass `onSearch` (disables the built-in filter).
 */
export function Combobox({
  id,
  options,
  selected,
  onToggle,
  onClear,
  multiple,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  emptyText = "No matches",
  renderValue,
  disabled,
  invalid,
  "aria-describedby": describedBy,
  "aria-required": ariaRequired,
  onSearch,
  loading,
  onOpenChange,
  itemStyle = "check",
  before,
  after,
  query,
  compact,
  size,
  className,
  showValue,
  accessory,
  "aria-labelledby": labelledBy,
  "aria-label": ariaLabel,
}: {
  id?: string;
  options: ComboOption[];
  selected: string[];
  onToggle: (key: string) => void;
  onClear?: () => void;
  multiple?: boolean;
  placeholder?: React.ReactNode;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Trigger content when something is selected (defaults to the selected labels). */
  renderValue?: () => React.ReactNode;
  disabled?: boolean;
  invalid?: boolean;
  "aria-describedby"?: string;
  "aria-required"?: boolean;
  onSearch?: (q: string) => void;
  loading?: boolean;
  /** Told when the popover opens/closes (e.g. to fetch options lazily). */
  onOpenChange?: (open: boolean) => void;
  /** `check` (default): a tick on the right of the selected row. `checkbox`: a box on the left of every row. */
  itemStyle?: "check" | "checkbox";
  /** Rows (or groups) rendered inside the list above / below the options, e.g. an "Any" row or a "Clear" row. */
  before?: React.ReactNode;
  after?: React.ReactNode;
  /** Controls the search box text (pair with `onSearch`, e.g. to reset it when the popover closes). */
  query?: string;
  /** Tighter trigger and a fixed 16rem list, as the role and row pickers use. */
  compact?: boolean;
  size?: React.ComponentProps<typeof Button>["size"];
  /** Extra classes for the trigger. */
  className?: string;
  /** Show `renderValue` even when nothing is in `selected` (e.g. an "Any member" choice). */
  showValue?: boolean;
  /** Rendered next to the trigger inside the same wrapper (e.g. a visually hidden label `aria-labelledby` points at). */
  accessory?: React.ReactNode;
  "aria-labelledby"?: string;
  "aria-label"?: string;
}) {
  const [open, setOpenState] = React.useState(false);
  const setOpen = (o: boolean) => {
    setOpenState(o);
    onOpenChange?.(o);
  };
  // A server-searched list is replaced as a whole while the popover is open. cmdk keeps pointing the search box's
  // aria-activedescendant at the id of the row that was active before the swap (an id that no longer exists), so the
  // active row is held here and moved to the first row whenever the set of rows changes.
  const first = options[0] ? `${options[0].label} ${options[0].key}` : "";
  const sig = options.map((o) => o.key).join("\u0000");
  const [active, setActive] = React.useState(first);
  React.useEffect(() => {
    if (onSearch) setActive(first);
  }, [sig]);
  // cmdk records the id of the active row only when it moves the selection itself (pointer, keys), never when the `value` prop
  // changes. So when the row the pointer rests on is replaced, the search box and the list keep naming it
  // (aria-activedescendant, an id that no longer exists: axe aria-valid-attr-value). Drop such a dangling reference; cmdk
  // writes the next one as soon as the selection moves.
  const commandRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    for (const el of commandRef.current?.querySelectorAll("[aria-activedescendant]") ?? []) {
      const id = el.getAttribute("aria-activedescendant");
      if (id && !document.getElementById(id)) el.removeAttribute("aria-activedescendant");
    }
  }, [sig, active]);
  const labels = selected.map((k) => options.find((o) => o.key === k)?.label ?? k);
  const hasValue = showValue || selected.length > 0;
  const groups = new Map<string, ComboOption[]>();
  for (const o of options) groups.set(o.group ?? "", [...(groups.get(o.group ?? "") ?? []), o]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className="relative">
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            size={size}
            role="combobox"
            aria-expanded={open}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            aria-labelledby={labelledBy}
            aria-label={labelledBy ? undefined : ariaLabel}
            aria-required={ariaRequired}
            disabled={disabled}
            className={cn("h-auto min-h-8 w-full justify-between py-1 font-normal", compact ? "px-2" : "px-2.5", hasValue && onClear && "pr-14", className)}
          >
            <span className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-1 text-left", !hasValue && "text-muted-foreground")}>
              {hasValue ? (renderValue ? renderValue() : <span className="truncate">{labels.join(", ")}</span>) : placeholder}
            </span>
            <ChevronsUpDownIcon className={compact ? "size-3.5 opacity-50" : "text-muted-foreground"} />
          </Button>
        </PopoverTrigger>
        {accessory}
        {hasValue && onClear && !disabled && (
          <button
            type="button"
            aria-label="Clear"
            onClick={onClear}
            className="absolute top-1/2 right-7 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent"
          >
            <XIcon className="size-3.5" />
          </button>
        )}
      </div>
      <PopoverContent className={cn("p-0", compact ? "w-64" : "w-(--radix-popover-trigger-width) min-w-56")} align="start">
        <Command ref={commandRef} shouldFilter={!onSearch} {...(onSearch ? { value: active, onValueChange: setActive } : {})}>
          <CommandInput placeholder={searchPlaceholder} onValueChange={onSearch} {...(query !== undefined ? { value: query } : {})} className={compact ? "h-8" : undefined} />
          {/* the list scrolls inside the room the popover has (the search row stays on screen on a short phone); the 10rem floor lets a side with less room overflow so the popover flips to the roomier one */}
          <CommandList className="max-h-[min(300px,max(10rem,calc(var(--radix-popover-content-available-height)-4rem)))]">
            {loading ? (
              <div className="flex items-center justify-center py-4 text-muted-foreground">
                <Loader2Icon className="size-4 animate-spin" />
              </div>
            ) : (
              <CommandEmpty>{emptyText}</CommandEmpty>
            )}
            {before}
            {[...groups].map(([heading, items]) => (
              <CommandGroup key={heading} heading={heading || undefined}>
                {items.map((o) => {
                  const isSel = selected.includes(o.key);
                  return (
                    <CommandItem
                      key={o.key}
                      value={`${o.label} ${o.key}`}
                      keywords={o.keywords}
                      onSelect={() => {
                        onToggle(o.key);
                        if (!multiple) setOpen(false);
                      }}
                    >
                      {itemStyle === "checkbox" && <ComboCheck checked={isSel} />}
                      {o.icon}
                      <span className="flex-1 truncate" title={o.title}>{o.label}</span>
                      {o.hint && <span className="text-xs text-muted-foreground">{o.hint}</span>}
                      {itemStyle === "check" && <CheckIcon className={cn("size-4", isSel ? "opacity-100" : "opacity-0")} />}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
            {after}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
