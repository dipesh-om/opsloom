"use client";

import * as React from "react";
import { toast } from "sonner";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { describeError } from "@/lib/errors";
import { useSaveSchedule } from "@/lib/reports-api";
import type { ReportDTO } from "@/lib/reports-dto";
import { Panel, selectClass } from "./panel";
import { formatIst } from "./reports-list-model";
import { checkCron, describeCron, nextRuns, SCHEDULE_PRESETS } from "./schedule-model";
import { Checkbox } from "@wb/ui/components/checkbox";

/** 7. Refresh: a preset or a cron in IST with its UTC time and the next three runs; "Refresh after changes" is hidden for time in state. */
/** Mounted with a `key` of the saved schedule, so a refetch resets the local edits to what the server has. */
export function SchedulePanel({ report, stateTime }: { report: ReportDTO; stateTime: boolean }) {
  const save = useSaveSchedule(report.id);
  const [cron, setCron] = React.useState<string | null>(report.schedule);
  const [onChange, setOnChange] = React.useState(report.refreshOnChange);
  const [debounce, setDebounce] = React.useState(report.debounceSeconds);
  const [custom, setCustom] = React.useState(false);
  const preset = SCHEDULE_PRESETS.find((p) => p.cron === cron);
  const check = cron ? checkCron(cron) : { ok: true as const };
  const runs = cron && check.ok ? nextRuns(cron, new Date(), 3) : [];
  const debounceOk = Number.isInteger(debounce) && debounce >= 60 && debounce <= 3600;
  const unchanged = cron === report.schedule && (stateTime ? false : onChange) === report.refreshOnChange && debounce === report.debounceSeconds;
  return (
    <Panel title="7. Refresh" hint="Times are India Standard Time (IST)." testId="report-schedule">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Schedule" data-testid="schedule-preset" className={selectClass} value={custom || !preset ? "custom" : preset.label}
          onChange={(e) => {
            if (e.target.value === "custom") return setCustom(true);
            setCustom(false);
            setCron(SCHEDULE_PRESETS.find((p) => p.label === e.target.value)?.cron ?? null);
          }}>
          {SCHEDULE_PRESETS.map((p) => (
            <option key={p.label} value={p.label}>{p.label}</option>
          ))}
          <option value="custom">Custom cron…</option>
        </select>
        {(custom || (!preset && cron)) && (
          <Input aria-label="Cron (IST)" data-testid="schedule-cron" className="h-8 w-48 font-mono" value={cron ?? ""} onChange={(e) => setCron(e.target.value.trim() || null)} />
        )}
      </div>
      <p className="text-sm" data-testid="schedule-text">{describeCron(cron)}</p>
      {!check.ok && <p className="text-xs text-destructive" role="alert" data-testid="schedule-error">{check.error}</p>}
      {runs.length > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="schedule-next">Next: {runs.map((d) => formatIst(d.toISOString())).join(" · ")}</p>
      )}
      {!stateTime && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm">
            <Checkbox checked={onChange} onCheckedChange={(v) => setOnChange(v === true)} data-testid="schedule-on-change" />
            Refresh after changes
          </label>
          {onChange && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              wait
              <Input type="number" min={60} max={3600} aria-label="Debounce (seconds)" data-testid="schedule-debounce" className="h-8 w-24" value={debounce} onChange={(e) => setDebounce(Number(e.target.value))} />
              seconds (60 to 3600) after the last change
            </label>
          )}
        </div>
      )}
      {!debounceOk && !stateTime && onChange && <p className="text-xs text-destructive" role="alert">The wait is 60 to 3600 seconds.</p>}
      <Button type="button" size="sm" disabled={!check.ok || save.isPending || unchanged || (!stateTime && onChange && !debounceOk)} data-testid="schedule-save"
        onClick={() => save.mutate({ cron, refreshOnChange: stateTime ? false : onChange, debounceSeconds: debounceOk ? debounce : report.debounceSeconds }, { onSuccess: () => toast.success("Schedule saved"), onError: (e) => toast.error(describeError(e).title) })}>
        Save schedule
      </Button>
      {!unchanged && <span className="ml-2 text-xs text-muted-foreground">Unsaved</span>}
    </Panel>
  );
}
