import type { Page } from '@playwright/test';

const LABEL = {
  connector: /^Call a connector operation/,
  event: /^Publish an event/,
  invoker: /^Call another workflow's initiator/,
  webhook: /^POST a webhook/,
  notify: /^Notify people/,
  create_row: /^Create a row/,
  update_row: /^Update a row/,
};

/** Adds a post-action of `target` through the transition editor's one "Add a post-action" menu (the After step must be open). */
export async function addPostAction(page: Page, target: keyof typeof LABEL) {
  await page.getByRole('button', { name: 'Add a post-action' }).click();
  await page.getByRole('menuitem', { name: LABEL[target] }).click();
}
