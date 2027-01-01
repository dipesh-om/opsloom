import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { ErrorState } from "./error-state";
import { phoneFrame } from "../stories/phone-frame";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/ErrorState", component: ErrorState } satisfies Meta<typeof ErrorState>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { title: "Couldn't load workflows", description: "Check your connection.", onRetry: () => {} } };

export const Stress: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <ErrorState title={PSEUDO_LABEL} description={LONG_UNBROKEN} onRetry={() => {}} />
      <ErrorState variant="inline" title={PSEUDO_LABEL} description={LONG_UNBROKEN} onRetry={() => {}} retrying />
    </div>
  ),
  decorators: [phoneFrame],
};
