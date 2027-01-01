import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Input } from "../components/input";
import { Field } from "./field";
import { phoneFrame } from "../stories/phone-frame";
import { expectInside, expectNoHorizontalOverflow } from "../stories/assert-fit";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/Field", component: Field } satisfies Meta<typeof Field>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { label: "Name", help: "Shown in lists.", children: <Input defaultValue="Onboarding" /> } };

export const Stress: Story = {
  args: { children: null },
  render: () => (
    <div data-testid="fields" className="flex max-w-xs flex-col gap-4">
      <Field label={PSEUDO_LABEL} help={PSEUDO_LABEL} required>
        <Input defaultValue={LONG_UNBROKEN} />
      </Field>
      <Field label={PSEUDO_LABEL} error={LONG_UNBROKEN}>
        <Input defaultValue={LONG_UNBROKEN} />
      </Field>
    </div>
  ),
  decorators: [phoneFrame],
  play: async ({ canvas }) => {
    const form = canvas.getByTestId("fields");
    expectNoHorizontalOverflow(form);
    expectInside(form, Array.from(form.querySelectorAll("input, label, p")));
  },
};
