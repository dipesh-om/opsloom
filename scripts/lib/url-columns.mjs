// The URL-bearing columns of the schema, shared by the live restore (box URLs to live ones) and the snapshot restore (one stack's ports to another's).
/**
 * The columns that hold a box URL after a demo build. DERIVED FROM THE SCHEMA AND THE SEED CODE, NOT FROM A SCAN OF A DUMP:
 *  - db/migrations/0001_init.sql: the tables with a URL-bearing text column (`connectors.base_url`, `payment_requests.payment_url` and
 *    `qr_url`) or a config/params jsonb that an integration writes a base, token or webhook URL into (`connectors.auth_config`,
 *    `default_headers`, `inflow_connections.config` with `baseUrl` and `tokenUrl`, `inflow_syncs.params`, `invokers.config` for webhook invokers,
 *    `emitters.config`, `payment_connectors.config`, `vendor_connectors.config`, `workspaces.settings`);
 *  - the seeds' connector and inflow connection configs (`baseUrl` = MOCKS_URL, the mocks).
 * Task 4's rehearsal scan of a real release dump must CONFIRM this list. Until then the box-scan step is the safety net: it scans EVERY
 * text, varchar, citext, json and jsonb column, so a box URL in a column missing here stops the restore before the server starts.
 */
export const URL_COLUMNS = Object.freeze([
  { table: 'public.connectors', column: 'base_url' },
  { table: 'public.connectors', column: 'auth_config', json: true },
  { table: 'public.connectors', column: 'default_headers', json: true },
  { table: 'public.inflow_connections', column: 'config', json: true },
  { table: 'public.inflow_syncs', column: 'params', json: true },
  { table: 'public.invokers', column: 'config', json: true },
  { table: 'public.emitters', column: 'config', json: true },
  { table: 'public.payment_connectors', column: 'config', json: true },
  { table: 'public.vendor_connectors', column: 'config', json: true },
  { table: 'public.payment_requests', column: 'payment_url' },
  { table: 'public.payment_requests', column: 'qr_url' },
  { table: 'public.workspaces', column: 'settings', json: true },
].map((c) => Object.freeze(c)));
