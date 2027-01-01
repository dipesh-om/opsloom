import type * as React from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { PlusIcon } from "lucide-react";
import { Button } from "../components/button";
import { Input } from "../components/input";
import { Toolbar, type ToolbarItem } from "./toolbar";
import { expect } from "storybook/test";
import { expectInside, expectNoHorizontalOverflow, expectNoOverlap } from "../stories/assert-fit";
import { phoneFrame } from "../stories/phone-frame";
import { LONG_UNBROKEN, stressItems } from "../stories/stress-fixtures";

const meta = { title: "Blocks/Toolbar", component: Toolbar, parameters: { layout: "fullscreen" } } satisfies Meta<typeof Toolbar>;
export default meta;
type Story = StoryObj<typeof meta>;

const search = <Input aria-label="Search" placeholder="Search" />;
const toItem = (i: { id: string; label: string }, n: number): ToolbarItem => ({
  id: i.id,
  label: i.label,
  priority: n === 0 ? 1 : n % 2 ? 2 : 3,
  onSelect: () => {},
  content: (
    <Button type="button" size="sm" variant="outline">
      {n === 0 ? <PlusIcon /> : null}
      {i.label}
    </Button>
  ),
});

export const Default: Story = { args: { search, items: stressItems(3).map(toItem), count: "1,204 rows" } };

/** 12 items with a 140% label, an 80-char unbroken count, and a phone-width frame: items must move into More or scroll, never overlap. */
export const Stress: Story = {
  args: { search, items: stressItems(12).map(toItem), count: LONG_UNBROKEN },
  decorators: [phoneFrame],
  play: async ({ canvas }) => {
    const frame = canvas.getByTestId("phone");
    expectNoHorizontalOverflow(frame);
    expectNoOverlap(Array.from(frame.querySelectorAll("button")));
    expect(frame.getBoundingClientRect().width).toBe(375);
    // the count box keeps its max-w-2/5 cap (40% of the bar's content width, 24 px of padding): the room it reserves for itself must not win over the cap
    const bar = canvas.getByRole("group", { name: "Toolbar" });
    const box = canvas.getByText(LONG_UNBROKEN);
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual((bar.clientWidth - 24) * 0.4 + 0.5);
  },
};

const framed = (width: number) => (Story: () => React.ReactElement) => (
  <div data-testid="frame" style={{ width }} className="max-w-full overflow-visible">
    <Story />
  </div>
);

const tableItems: ToolbarItem[] = [
  { id: "group", priority: 1, label: "Group by", content: <Button type="button" size="sm" variant="outline" className="max-w-32"><span className="truncate">Group by: Amount payable to driver</span></Button> },
  { id: "sort", priority: 1, label: "Sort", content: <Button type="button" size="sm" variant="outline">Sort (2)</Button> },
  { id: "export", priority: 2, label: "Export CSV", onSelect: () => {}, content: <Button type="button" size="sm" variant="outline">Export CSV</Button> },
  { id: "import", priority: 3, label: "Import", onSelect: () => {}, content: <Button type="button" size="sm" variant="outline">Import</Button> },
];

/** A phone in landscape or a small tablet (~540px, no sidebar): the table toolbar's real items (two priority-1 menus, Export, a priority-3 action) and a row count must fit with nothing scrolled or clipped inside the bar. */
export const Width540: Story = {
  args: { search, items: tableItems, count: "about 10,000 rows" },
  decorators: [framed(540)],
  play: async ({ canvas }) => {
    const bar = canvas.getByRole("group", { name: "Toolbar" });
    expect(bar.getBoundingClientRect().width).toBe(540);
    const items = bar.children[1] as HTMLElement; // the item group scrolls sideways when it does not fit
    expectNoHorizontalOverflow(items);
    expectNoHorizontalOverflow(bar);
    expectNoOverlap(Array.from(bar.querySelectorAll("button, input")));
  },
};

/** A phone in portrait (375px): the same real items. Nothing may scroll sideways, inside the bar or the page, or be clipped by the bar's edge. */
export const Width375: Story = {
  args: { search, items: tableItems, count: "about 10,000 rows" },
  decorators: [framed(375)],
  play: async ({ canvas }) => {
    const bar = canvas.getByRole("group", { name: "Toolbar" });
    expect(bar.getBoundingClientRect().width).toBe(375);
    expectNoHorizontalOverflow(bar);
    expectNoHorizontalOverflow(bar.children[1] as HTMLElement);
    expectNoHorizontalOverflow(document.documentElement);
    expectInside(bar, Array.from(bar.querySelectorAll("button, input")));
    expectNoOverlap(Array.from(bar.querySelectorAll("button, input")));
  },
};
