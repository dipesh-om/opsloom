// Writes one JSON Schema per file kind to packages/config-format/schemas/<kind>.schema.json, from the zod file schemas.
// Run with `npm run schemas`; the output is deterministic (committed, and CI checks it has no diff).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { FILE_SCHEMAS } from '../src/schemas/index.ts';

const dir = join(import.meta.dirname, '..', 'schemas');
mkdirSync(dir, { recursive: true });
for (const [kind, schema] of Object.entries(FILE_SCHEMAS)) {
  // `input`: fields with defaults are optional in a file; `any`: refinements and custom types are not representable and accept anything
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  writeFileSync(join(dir, `${kind}.schema.json`), `${JSON.stringify(json, null, 2)}\n`);
}
