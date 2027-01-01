// Prints the Better Auth (scrypt `salt:key`) hash of the live demo password, for live-restore.mjs. The password comes from the private
// file named by SEED_DEMO_PASSWORD_FILE (never an argument or the environment) and is never printed; only the hash is.
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readDemoPasswordFile } from './lib/demo-password.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
try {
  const file = process.env.SEED_DEMO_PASSWORD_FILE;
  if (!file) throw new Error('SEED_DEMO_PASSWORD_FILE is not set');
  const password = readDemoPasswordFile(file);
  const href = pathToFileURL(createRequire(path.join(root, 'apps/server/package.json')).resolve('better-auth/crypto')).href;
  const { hashPassword } = await import(href);
  process.stdout.write(`${await hashPassword(password)}\n`);
} catch (e) {
  process.stderr.write(`live-password-hash: ${e.message}\n`);
  process.exit(1);
}
