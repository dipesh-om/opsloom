"use client";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";

/** Inserts a `{{token}}` at the end of a template. The value is always empty: choosing appends, then it resets. */
export function TokenPicker({ tokens, onPick, label, disabled }: { tokens: string[]; onPick: (token: string) => void; label: string; disabled?: boolean }) {
  return (
    <Select value="" disabled={disabled} onValueChange={onPick}>
      <SelectTrigger size="sm" className="w-28" aria-label={label}>
        <SelectValue placeholder="Insert…" />
      </SelectTrigger>
      <SelectContent>
        {tokens.map((t) => (
          <SelectItem key={t} value={t} className="font-mono text-xs">
            {t}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
