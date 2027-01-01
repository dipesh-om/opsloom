import { teardown } from './env.ts';

/** Playwright globalTeardown: deletes this run's workspaces unless `WB_TEST_KEEP=1`. */
export default async function globalTeardown(): Promise<void> {
  await teardown({ keep: process.env.WB_TEST_KEEP === '1' });
}
