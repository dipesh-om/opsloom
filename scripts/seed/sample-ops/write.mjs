// Writes generated Sample Ops lines to `<dir>/<table>.jsonl` (cleanup-2 plan, Task 9), in the order they are generated (link order), and
// returns the per-table counts and a sha256 over every line in stream order, so a rerun with the same seed is checkable.

import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';

/**
 * @param {string} dir
 * @param {AsyncIterable<{ table: string }>} lines
 * @returns {Promise<{ files: Record<string, number>, lines: number, sha256: string }>}
 */
export async function writeLines(dir, lines) {
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256');
  const streams = new Map();
  const files = {};
  let total = 0;
  try {
    for await (const l of lines) {
      let out = streams.get(l.table);
      if (!out) {
        out = createWriteStream(join(dir, `${l.table}.jsonl`));
        streams.set(l.table, out);
      }
      const text = `${JSON.stringify(l)}\n`;
      hash.update(text);
      files[l.table] = (files[l.table] ?? 0) + 1;
      total++;
      if (!out.write(text)) await once(out, 'drain');
    }
  } finally {
    await Promise.all([...streams.values()].map((s) => new Promise((resolve, reject) => { s.once('error', reject); s.end(resolve); })));
  }
  return { files, lines: total, sha256: hash.digest('hex') };
}
