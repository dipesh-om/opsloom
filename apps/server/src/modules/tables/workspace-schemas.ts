import { type Transaction, sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { cacheWorkspace, metadataCache } from '../../db/metadata-cache';
import type { DB } from '../../db/schema.generated';

/**
 * The one place that names a workspace's data schema for callers without a `TableMeta`: `data_<workspaces.key>`. The key
 * is immutable and validated by the database, so the name is read, never recomputed from the id. Callers never compute
 * the name themselves.
 */
export class WorkspaceSchemas {
  static async of(tx: Transaction<DB>, ws: string): Promise<string> {
    // Cached only for the workspace the transaction acts in (another workspace's name is always read from the database).
    // `workspaces.key` is immutable, so the entry needs no metadata version, only the cache's TTL/listener rules.
    const cws = cacheWorkspace(tx) === ws ? ws : null;
    const hit = metadataCache.get<string>(cws, 'schema', ws, 'any');
    if (hit !== undefined) return hit;
    const name = await WorkspaceSchemas.#read(tx, ws);
    metadataCache.put(cws, 'schema', ws, 'any', name);
    return name;
  }

  static async #read(tx: Transaction<DB>, ws: string): Promise<string> {
    const row = (await sql<{ schema: string }>`select 'data_' || key as schema from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
    if (!row) throw new PlatformError('not_found', 'Not found');
    return row.schema;
  }
}
