import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "../components/button";
import { PageHeader } from "./page-header";
import { phoneFrame } from "../stories/phone-frame";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/PageHeader", component: PageHeader, parameters: { layout: "fullscreen" } } satisfies Meta<typeof PageHeader>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { crumbs: [{ label: "Workflows", href: "/workflows" }, { label: "Onboarding" }], actions: <Button size="sm">New run</Button> },
};

/** Deep trail ending in an 80-char unbroken title, 140% action labels, at phone width. */
export const Stress: Story = {
  args: {
    crumbs: [{ label: "Workflows", href: "/workflows" }, { label: PSEUDO_LABEL, href: "/x" }, { label: LONG_UNBROKEN }],
    actions: (
      <>
        <Button size="sm" variant="outline">{PSEUDO_LABEL}</Button>
        <Button size="sm">{PSEUDO_LABEL}</Button>
      </>
    ),
  },
  decorators: [phoneFrame],
};
