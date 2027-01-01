import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "./button";
import { PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Components/Button", component: Button } satisfies Meta<typeof Button>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { children: "Save" } };

const VARIANTS = ["default", "destructive", "outline", "secondary", "ghost", "link"] as const;
/** One button per variant row, plus a single button in a fixed w-40 parent: the 140% label must stay inside that box. */
export const Stress: Story = {
  render: () => (
    <div className="flex max-w-sm flex-wrap gap-2">
      {VARIANTS.map((v) => (
        <Button key={v} variant={v}>{PSEUDO_LABEL}</Button>
      ))}
      <Button disabled>{PSEUDO_LABEL}</Button>
      <div data-testid="fixed" className="w-40">
        <Button className="max-w-full">{PSEUDO_LABEL}</Button>
      </div>
    </div>
  ),
};
