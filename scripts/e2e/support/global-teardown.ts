import { removeRunFixtures } from './cleanup.ts';

export default async function globalTeardown(): Promise<void> {
  await removeRunFixtures();
}
