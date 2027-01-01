import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import { assertSessionMode } from './ddl-pool';
import { type MetadataCache, metadataCache } from './metadata-cache';

export const METADATA_CHANNEL = 'wb_metadata';

/**
 * Early-drop half of the metadata cache's invalidation (the authority is the per-workspace metadata version, see
 * metadata-cache.ts): one dedicated session-mode connection (`DATABASE_URL_DDL`)
 * `LISTEN`s to `wb_metadata`, which a trigger on every metadata table NOTIFYs (delivered at COMMIT, so a reader that
 * sees the notification sees the committed data). While the connection is down the cache is bypassed (fail closed); on
 * every (re)connect it is cleared. Reconnects with back-off.
 */
export class MetadataListener {
  readonly #logger = new Logger('MetadataListener');
  readonly #url: string | null;
  readonly #cache: MetadataCache;
  #client: Client | null = null;
  #stopped = false;
  #timer: NodeJS.Timeout | null = null;
  #attempt = 0;

  constructor(url: string | undefined, cache: MetadataCache = metadataCache) {
    this.#url = url ? assertSessionMode(url) : null; // LISTEN needs a session-mode connection, never the transaction pooler
    this.#cache = cache;
  }

  start(): void {
    if (this.#cache.ttlMs <= 0 || this.#url === null) return; // disabled / no session-mode URL: the cache never serves (fail closed)
    this.#cache.requireListener(true);
    void this.#connect();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    const c = this.#client;
    this.#client = null;
    this.#cache.listenerDown();
    await c?.end().catch(() => undefined);
  }

  async #connect(): Promise<void> {
    if (this.#stopped || this.#url === null) return;
    const client = new Client({ connectionString: this.#url, application_name: 'wb-server-metadata-listen', keepAlive: true });
    const lost = (why: string): void => {
      if (this.#client !== client) return;
      this.#client = null;
      this.#cache.listenerDown();
      this.#logger.warn(`metadata listener lost (${why}); cache bypassed until it reconnects`);
      client.end().catch(() => undefined);
      this.#schedule();
    };
    client.on('error', (e) => lost(e.message));
    client.on('end', () => lost('connection ended'));
    client.on('notification', (m) => {
      if (m.channel === METADATA_CHANNEL) this.#cache.receive(m.payload);
    });
    try {
      await client.connect();
      await client.query(`listen ${METADATA_CHANNEL}`);
      if (this.#stopped) {
        await client.end().catch(() => undefined);
        return;
      }
      this.#client = client;
      this.#attempt = 0;
      this.#cache.listenerUp();
    } catch (e) {
      this.#logger.warn(`metadata listener connect failed: ${(e as Error).message}`);
      client.removeAllListeners();
      client.on('error', () => undefined);
      await client.end().catch(() => undefined);
      this.#schedule();
    }
  }

  #schedule(): void {
    if (this.#stopped || this.#timer) return;
    const delay = Math.min(30_000, 500 * 2 ** this.#attempt++);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#connect();
    }, delay);
    this.#timer.unref();
  }
}
