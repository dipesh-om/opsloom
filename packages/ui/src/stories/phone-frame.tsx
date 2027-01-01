import type { Decorator } from "@storybook/nextjs-vite";

/** Explicit 375px frame. The Storybook viewport global is a no-op under the vitest runner, so Stress stories that claim phone width wrap themselves. */
export const PHONE_WIDTH = 375;

export const phoneFrame: Decorator = (Story) => (
  <div data-testid="phone" className="w-[375px] max-w-full overflow-visible">
    <Story />
  </div>
);
