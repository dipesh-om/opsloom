"use client";

import * as React from "react";
import { cn } from "@wb/ui/lib/utils";
import { Badge } from "@wb/ui/components/badge";
import { CommandGroup, CommandItem, CommandSeparator } from "@wb/ui/components/command";
import { Combobox, ComboCheck, type ComboOption } from "@wb/ui/blocks/combobox";

export type RoleOption = { key: string; name: string; is_system?: boolean; description?: string | null };

/**
 * Multi-select of workspace roles (system + custom), e.g. a transition's `allowed_roles`.
 * `value = null` means "any role" when `allowAny` is set; otherwise an array of role keys.
 * Unknown keys in `value` (a deleted role) still render, marked, so they can be removed.
 */
export function RolePicker({
  roles,
  value,
  onChange,
  allowAny = false,
  anyLabel = "Any member",
  placeholder = "Pick roles",
  disabled,
  exclude = [],
  className,
  size = "default",
  id,
  "aria-label": ariaLabel = "Roles",
}: {
  roles: RoleOption[];
  value: string[] | null;
  onChange: (value: string[] | null) => void;
  allowAny?: boolean;
  anyLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Role keys not offered (e.g. "owner" where it's implied). */
  exclude?: string[];
  className?: string;
  size?: "default" | "sm";
  id?: string;
  "aria-label"?: string;
}) {
  const any = allowAny && value === null;
  const selected = value ?? [];
  const byKey = new Map(roles.map((r) => [r.key, r]));
  const options: ComboOption[] = roles
    .filter((r) => !exclude.includes(r.key))
    .map((r) => ({
      key: r.key,
      label: r.name,
      keywords: [r.key],
      group: r.is_system ? "System" : "Custom",
      hint: <span className="font-mono">{r.key}</span>,
    }))
    // System roles first, as the catalog groups them
    .sort((a, b) => Number(a.group === "Custom") - Number(b.group === "Custom"));

  function toggle(key: string) {
    const next = selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key];
    // Keep the catalog order so the stored array is stable.
    const order = roles.map((r) => r.key);
    next.sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
    onChange(next);
  }

  return (
    <Combobox
      id={id}
      aria-label={ariaLabel}
      multiple
      compact
      itemStyle="checkbox"
      size={size}
      className={cn(size === "sm" && "min-h-7", className)}
      options={options}
      // "Any" shows no ticks on the roles
      selected={any ? [] : selected}
      onToggle={toggle}
      disabled={disabled}
      placeholder={placeholder}
      searchPlaceholder="Search roles…"
      emptyText="No roles."
      showValue={any}
      renderValue={() =>
        any ? (
          <span className="text-foreground">{anyLabel}</span>
        ) : (
          selected.map((k) => (
            <Badge
              key={k}
              variant={byKey.has(k) ? "secondary" : "destructive"}
              className="rounded-sm px-1.5 font-normal"
              title={byKey.has(k) ? k : "This role no longer exists"}
            >
              {byKey.get(k)?.name ?? k}
            </Badge>
          ))
        )
      }
      before={
        allowAny ? (
          <>
            <CommandGroup>
              <CommandItem value="__any" onSelect={() => onChange(any ? [] : null)}>
                <ComboCheck checked={any} />
                {anyLabel}
              </CommandItem>
            </CommandGroup>
            <CommandSeparator />
          </>
        ) : null
      }
    />
  );
}
