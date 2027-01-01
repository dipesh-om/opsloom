import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { TruncatedText } from "./truncated-text";
import { expect } from "storybook/test";
import { expectNoHorizontalOverflow, expectInside } from "../stories/assert-fit";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/TruncatedText", component: TruncatedText } satisfies Meta<typeof TruncatedText>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { children: "Short text that fits", className: "w-64" } };

export const Stress: Story = {
  render: () => (
    <div data-testid="box" className="flex w-48 flex-col gap-2">
      <TruncatedText>{LONG_UNBROKEN}</TruncatedText>
      <TruncatedText>{PSEUDO_LABEL}</TruncatedText>
      <TruncatedText focusable={false}>{LONG_UNBROKEN}</TruncatedText>
    </div>
  ),
  play: async ({ canvas }) => {
    const box = canvas.getByTestId("box");
    expectNoHorizontalOverflow(box);
    expectInside(box, Array.from(box.querySelectorAll("*")));
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual(192);
  },
};
