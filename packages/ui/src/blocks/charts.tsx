"use client";

import * as React from "react";
import {
  Bar,
  BarChart as RBarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart as RLineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@wb/ui/lib/utils";
import { capSeries, chartSummary, chooseChartKind, formatTick, seriesDash, type ChartRow } from "./charts-data.ts";

export type { ChartRow };

export type ChartProps = {
  /** One object per x value; each series is a numeric column. */
  data: ChartRow[];
  /** The column used for the x axis. */
  xKey: string;
  /** Series columns. More than 12 are folded into "Other". */
  series: string[];
  height?: number;
  className?: string;
  /** Accessible name; defaults to a summary of the series and x range. */
  ariaLabel?: string;
};

const PALETTE = Array.from({ length: 12 }, (_, i) => `var(--chart-${(i % 5) + 1})`);
// Beyond the five theme colours, vary lightness so adjacent series stay distinguishable.
const colour = (i: number) =>
  i < 5 ? PALETTE[i]! : `color-mix(in oklab, var(--chart-${(i % 5) + 1}) ${100 - Math.floor(i / 5) * 25}%, var(--foreground))`;
const OTHER_COLOUR = "var(--muted-foreground)";

const axisProps = {
  tick: { fill: "var(--muted-foreground)", fontSize: 12 },
  stroke: "var(--border)",
} as const;

const tooltipStyle = {
  background: "var(--popover)",
  color: "var(--popover-foreground)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  fontSize: 12,
} as const;

/** The sr-only data table stops here, so a long series does not double the DOM. */
const TABLE_ROWS = 200;
const REDUCED = "(prefers-reduced-motion: reduce)";
const mediaQuery = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(REDUCED) : null);
/** True when the user asks for less motion; recharts animates by default, which CSS cannot stop. */
function useReducedMotion() {
  return React.useSyncExternalStore(
    (notify) => {
      const mq = mediaQuery();
      mq?.addEventListener("change", notify);
      return () => mq?.removeEventListener("change", notify);
    },
    () => mediaQuery()?.matches ?? false,
    () => false,
  );
}

function useCapped({ data, xKey, series }: ChartProps) {
  return React.useMemo(() => capSeries(data, series, xKey), [data, series, xKey]);
}

const seriesColour = (name: string, i: number, otherKey?: string) => (otherKey !== undefined && name === otherKey ? OTHER_COLOUR : colour(i));

function Frame({
  height = 320,
  className,
  ariaLabel,
  rows,
  series,
  xKey,
  children,
}: Pick<ChartProps, "height" | "className" | "ariaLabel" | "xKey"> & { rows: ChartRow[]; series: string[]; children: React.ReactElement }) {
  return (
    <div data-slot="chart" className={cn("relative w-full", className)} style={{ height }}>
      <div role="img" aria-label={ariaLabel ?? chartSummary(rows, series, xKey)} className="size-full">
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
      <table className="sr-only">
        <caption>Data</caption>
        <thead>
          <tr>
            <th scope="col">{xKey}</th>
            {series.map((s) => (
              <th key={s} scope="col">{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, TABLE_ROWS).map((r, i) => (
            <tr key={i}>
              <th scope="row">{String(r[xKey] ?? "")}</th>
              {series.map((s) => (
                <td key={s}>{r[s] ?? ""}</td>
              ))}
            </tr>
          ))}
        </tbody>
        {rows.length > TABLE_ROWS && (
          <tfoot>
            <tr>
              <td colSpan={series.length + 1}>Showing {TABLE_ROWS} of {rows.length} rows</td>
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

export function LineChart(props: ChartProps) {
  const { rows, series, otherKey } = useCapped(props);
  const animate = !useReducedMotion();
  return (
    <Frame height={props.height} className={props.className} ariaLabel={props.ariaLabel} rows={rows} series={series} xKey={props.xKey}>
      <RLineChart data={rows}>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey={props.xKey} {...axisProps} />
        <YAxis {...axisProps} tickFormatter={formatTick} />
        <Tooltip contentStyle={tooltipStyle} />
        <Legend />
        {series.map((s, i) => (
          <Line key={s} type="monotone" dataKey={s} stroke={seriesColour(s, i, otherKey)} strokeWidth={2} strokeDasharray={seriesDash(i)} dot={rows.length === 1} isAnimationActive={animate} />
        ))}
      </RLineChart>
    </Frame>
  );
}

export function BarChart(props: ChartProps) {
  const { rows, series, otherKey } = useCapped(props);
  const animate = !useReducedMotion();
  return (
    <Frame height={props.height} className={props.className} ariaLabel={props.ariaLabel} rows={rows} series={series} xKey={props.xKey}>
      <RBarChart data={rows}>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey={props.xKey} {...axisProps} />
        <YAxis {...axisProps} tickFormatter={formatTick} />
        <Tooltip contentStyle={tooltipStyle} cursor={{ fill: "var(--muted)" }} />
        <Legend />
        {series.map((s, i) => (
          <Bar key={s} dataKey={s} fill={seriesColour(s, i, otherKey)} radius={[3, 3, 0, 0]} isAnimationActive={animate} />
        ))}
      </RBarChart>
    </Frame>
  );
}

/** Picks a line chart for a date x-axis and bars otherwise. */
export function AutoChart(props: ChartProps) {
  const kind = chooseChartKind(props.data.map((r) => r[props.xKey]));
  return kind === "line" ? <LineChart {...props} /> : <BarChart {...props} />;
}
