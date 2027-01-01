import * as React from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect } from "storybook/test";
import { DataGrid, type DataGridColumn, type DataGridProps } from "./data-grid";
import { expectNoHorizontalOverflow } from "../stories/assert-fit";
import { EmptyState } from "./empty-state";
import { LONG_UNBROKEN, pseudoLocale, stressColumns } from "../stories/stress-fixtures";

type Row = Record<string, string>;

// DataGrid is generic; pin the row type so args are checked instead of cast.
const meta = {
  title: "Blocks/DataGrid",
  component: DataGrid<Row>,
  decorators: [(Story) => <div data-testid="grid-frame" className="flex h-96 flex-col"><Story /></div>],
} satisfies Meta<DataGridProps<Row>>;
export default meta;
type Story = StoryObj<typeof meta>;

const rows = (cols: { id: string }[], n = 20): Row[] => Array.from({ length: n }, (_, r) => ({ id: `r${r}`, ...Object.fromEntries(cols.map((c) => [c.id, `${c.id} / row ${r + 1}`])) }));
const toColumns = (cols: { id: string; header: string }[]): DataGridColumn<Row>[] =>
  cols.map((c) => ({ id: c.id, header: c.header, accessor: (r) => r[c.id], sortable: true }));

const basic = [{ id: "name", header: "Name" }, { id: "owner", header: "Owner" }, { id: "state", header: "State" }];
const common = { getRowId: (r: Row) => r.id, "aria-label": "Workflows" } satisfies Partial<DataGridProps<Row>>;

export const Default: Story = { args: { ...common, columns: toColumns(basic), data: rows(basic) } };

/** 30 columns (every fifth a 140% header), an 80-char unbroken cell, plus empty / loading below. */
export const Stress: Story = {
  // The grid scrolls inside itself: 30 columns and an unbroken cell must not widen the page or its frame.
  play: async ({ canvas }) => {
    expectNoHorizontalOverflow(canvas.getByTestId("grid-frame"));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);
  },
  args: (() => {
    const cols = stressColumns(30);
    const data = rows(cols).map((r, i) => (i === 0 ? { ...r, "col-1": LONG_UNBROKEN } : r));
    return { ...common, columns: toColumns(cols), data };
  })(),
};

export const StressEmpty: Story = {
  args: { ...common, columns: toColumns(stressColumns(6)), data: [], emptyState: <EmptyState title={pseudoLocale("Nothing here yet")} description={LONG_UNBROKEN} /> },
};

export const StressLoading: Story = { args: { ...common, columns: toColumns(stressColumns(6)), data: [], loading: true } };

/** One header strip and two bodies under it: the header is drawn once, the bodies keep it for a screen reader, and all three scroll sideways together. */
export const SharedHeader: Story = {
  render: function Render(args) {
    const [left, setLeft] = React.useState(0);
    const shared = { columns: args.columns, getRowId: args.getRowId, scrollLeft: left, onScrollLeftChange: setLeft, className: "[scrollbar-gutter:stable]" };
    return (
      <div data-testid="grid-frame" className="flex h-96 flex-col">
        <div className="flex h-8 flex-col overflow-hidden">
          <div className="flex h-14 flex-col">
            <DataGrid<Row> {...shared} aria-label="Workflows columns" data={[]} emptyState={<></>} />
          </div>
        </div>
        {["Active", "Paused"].map((name, i) => (
          <div key={name} className="flex h-32 flex-col border-b">
            <DataGrid<Row> {...shared} header="screen-reader" aria-label={`Workflows: ${name}`} data={args.data.slice(i * 4, i * 4 + 4)} />
          </div>
        ))}
      </div>
    );
  },
  args: { ...common, columns: toColumns(stressColumns(12)), data: rows(stressColumns(12), 8) },
};
