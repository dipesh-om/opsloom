import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Badge } from "./badge";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Components/Badge", component: Badge } satisfies Meta<typeof Badge>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { children: "Beta" } };

const VARIANTS = ["default", "secondary", "destructive", "outline", "ghost"] as const;
/** Badge clips overflow (overflow-hidden, nowrap): inside a bounded parent the 80-char value must not push the layout. */
export const Stress: Story = {
  render: () => (
    <div className="flex max-w-xs flex-wrap gap-2">
      {VARIANTS.map((v) => (
        <Badge key={v} variant={v}>{PSEUDO_LABEL}</Badge>
      ))}
      <Badge className="max-w-full">{LONG_UNBROKEN}</Badge>
    </div>
  ),
};
