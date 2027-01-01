import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { InboxIcon } from "lucide-react";
import { Button } from "../components/button";
import { EmptyState } from "./empty-state";
import { phoneFrame } from "../stories/phone-frame";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Blocks/EmptyState", component: EmptyState } satisfies Meta<typeof EmptyState>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { icon: <InboxIcon />, title: "No workflows yet", description: "Create one to get started.", action: <Button size="sm">New workflow</Button> } };

export const Stress: Story = {
  args: { icon: <InboxIcon />, title: PSEUDO_LABEL, description: LONG_UNBROKEN, action: <Button size="sm">{PSEUDO_LABEL}</Button> },
  decorators: [phoneFrame],
};
