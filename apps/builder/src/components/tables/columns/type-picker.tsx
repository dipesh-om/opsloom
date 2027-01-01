"use client";

import { COLUMN_TYPES, type ColumnType } from "@wb/types";
import { cn } from "@wb/ui/lib/utils";

const GROUPS: { title: string; types: ColumnType[] }[] = [
  { title: "Text", types: ["text", "long_text", "email", "url", "phone"] },
  { title: "Number", types: ["number", "currency"] },
  { title: "Date", types: ["date", "datetime"] },
  { title: "Choice", types: ["checkbox", "single_select", "multi_select"] },
  { title: "People and links", types: ["member", "link"] },
  { title: "Files", types: ["file"] },
  { title: "Place", types: ["location"] },
  { title: "Private", types: ["sensitive"] },
];

/** The addable column types, grouped; the chosen one is `aria-pressed`. */
export function TypePicker({ value, onChange }: { value: ColumnType; onChange: (t: ColumnType) => void }) {
  return (
    <div className="space-y-2">
      {GROUPS.map((g) => (
        <div key={g.title} className="flex flex-wrap items-center gap-1.5">
          <span className="w-28 shrink-0 text-xs text-muted-foreground">{g.title}</span>
          {g.types.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={value === t}
              onClick={() => onChange(t)}
              className={cn(
                "rounded-md border px-2 py-1 text-xs hover:bg-muted",
                value === t && "border-primary bg-primary/10 font-medium",
              )}
            >
              {COLUMN_TYPES.get(t).label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
