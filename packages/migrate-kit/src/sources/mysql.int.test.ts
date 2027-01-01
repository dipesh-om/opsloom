import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { openSource } from './source.ts';

// Runs only against a MySQL the operator points it at (a read-only account on a throwaway database): MIGKIT_MYSQL_URL.
const url = process.env.MIGKIT_MYSQL_URL;

describe('[platform] migrate-kit mysql source (live)', { skip: url === undefined ? 'MIGKIT_MYSQL_URL is not set' : false }, () => {
  test('opens read-only and reads a batch', async () => {
    const src = await openSource('mysql', url!);
    try {
      let n = 0;
      for await (const b of src.batches({ table: 'information_schema.tables', columns: ['table_name'], id: 'table_name' })) n += b.length;
      assert.ok(n > 0);
    } finally {
      await src.close();
    }
  });
});
