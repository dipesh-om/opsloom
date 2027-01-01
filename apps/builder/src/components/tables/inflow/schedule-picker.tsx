"use client";

import * as React from "react";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { isValidCron, normalizeCron, SCHEDULE_PRESETS } from "@/components/inflow/schedule";

const CUSTOM = "__custom__";

/**
 * A preset (Every 5 minutes, Hourly, ...) or a custom five-field cron, validated as it is typed. Sync schedules run in UTC
 * (track E `nextRunAt`). The value is the cron text ('' when none); the server has the last word.
 */
export function SchedulePicker({ value, onChange, disabled, error, label = "Schedule" }: { value: string; onChange: (cron: string) => void; disabled?: boolean; error?: string; label?: string }) {
  const [forceCustom, setForceCustom] = React.useState(false);
  const cron = normalizeCron(value);
  const preset = SCHEDULE_PRESETS.find((p) => p.cron === cron);
  const custom = forceCustom || (cron !== "" && !preset);
  const selected = custom ? CUSTOM : (preset?.cron ?? "");
  const invalid = custom && value.trim() !== "" && !isValidCron(value);
  return (
    <div className="space-y-1.5">
      <Select
        value={selected}
        disabled={disabled}
        onValueChange={(v) => {
          if (v === CUSTOM) {
            setForceCustom(true);
          } else {
            setForceCustom(false);
            onChange(v);
          }
        }}
      >
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder="Pick a schedule" />
        </SelectTrigger>
        <SelectContent>
          {SCHEDULE_PRESETS.map((p) => (
            <SelectItem key={p.cron} value={p.cron}>
              {p.label}
            </SelectItem>
          ))}
          <SelectItem value={CUSTOM}>Custom cron…</SelectItem>
        </SelectContent>
      </Select>
      {custom && (
        <Input
          aria-label="Custom cron expression"
          aria-invalid={invalid || undefined}
          className="font-mono"
          placeholder="minute hour day-of-month month day-of-week, e.g. 7 3 * * *"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {invalid && (
        <p role="alert" data-testid="cron-invalid" className="text-xs text-destructive">
          Not a valid five-field cron (minute hour day-of-month month day-of-week).
        </p>
      )}
      {error && !invalid && <p className="text-xs text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">Schedules run in UTC.</p>
    </div>
  );
}
