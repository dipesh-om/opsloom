import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { StatusBadge, type StatusTone } from "./status-badge";
import { PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/StatusBadge", component: StatusBadge } satisfies Meta<typeof StatusBadge>;
export default meta;
type Story = StoryObj<typeof meta>;

const TONES: StatusTone[] = ["neutral", "info", "success", "warning", "danger", "accent-2"];

export const Default: Story = { args: { tone: "success", children: "Active" } };

/** Every tone with a 140% label (badges are whitespace-nowrap, so they must sit in a wrapping row). */
export const Stress: Story = {
  render: () => (
    <div className="flex max-w-sm flex-wrap gap-2">
      {TONES.map((t) => (
        <StatusBadge key={t} tone={t}>{PSEUDO_LABEL}</StatusBadge>
      ))}
    </div>
  ),
};
