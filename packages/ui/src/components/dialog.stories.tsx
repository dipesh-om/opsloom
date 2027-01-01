import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "./button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./dialog";
import { LONG_UNBROKEN, PSEUDO_LABEL } from "../stories/stress-fixtures";

const meta = { title: "Components/Dialog", component: Dialog } satisfies Meta<typeof Dialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Dialog open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete workflow</DialogTitle>
          <DialogDescription>This cannot be undone.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline">Cancel</Button>
          <Button variant="destructive">Delete</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
};

/** Dialogs portal out of any wrapper. Below md the dialog is a full-width bottom sheet (left alone, so the phone baseline shows the real sheet); from md up it is pinned to 343px (the phone content width) to stress the wrapping. */
export const Stress: Story = {
  render: () => (
    <Dialog open>
      <DialogContent className="md:w-[343px] md:max-w-none">
        <DialogHeader>
          <DialogTitle>{PSEUDO_LABEL}</DialogTitle>
          <DialogDescription>{LONG_UNBROKEN}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline">{PSEUDO_LABEL}</Button>
          <Button variant="destructive">{PSEUDO_LABEL}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
};
