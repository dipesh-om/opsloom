import type { InflowConnectorManifest, TypeSchema } from '@wb/types';

// Track E Task 2: the built-in connector manifests. Code is the source of truth: `GET /v1/inflow/connector-types` serves
// `InflowRegistry.manifests()`; there is no connector-types table.

const str = (wbType: TypeSchema['x-wb-type'] = 'text', extra: Partial<TypeSchema> = {}): TypeSchema => ({
  type: 'string',
  'x-wb-type': wbType,
  ...extra,
});

const NO_CONFIG: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {}, additionalProperties: false };

const REST_AUTH = ['none', 'api_key', 'bearer', 'basic', 'oauth2_client_credentials'] as const;

/**
 * Generic REST pull. `RestConfig` (Task 10): the secret is the key, the token, the password or the client secret.
 * The one stream `endpoint` is a template: the sync's `params` (`RestSyncParams`) override its path, method,
 * recordPath and pagination.
 */
export const REST_MANIFEST: InflowConnectorManifest = {
  key: 'rest',
  name: 'REST API',
  version: 1,
  auth: [...REST_AUTH],
  configSchema: {
    type: 'object',
    'x-wb-type': 'object',
    properties: {
      baseUrl: str('url', { format: 'uri', title: 'Base URL' }),
      auth: str('select', { enum: [...REST_AUTH], 'x-wb-options': [...REST_AUTH], title: 'Authentication' }),
      header: str('text', { title: 'API key header', description: 'api_key: header carrying the key (default X-API-Key)' }),
      queryParam: str('text', { title: 'API key query parameter', description: 'api_key: send the key as this query parameter instead of a header' }),
      username: str('text', { title: 'Username', description: 'basic' }),
      tokenUrl: str('url', { format: 'uri', title: 'Token URL', description: 'oauth2_client_credentials' }),
      clientId: str('text', { title: 'Client ID', description: 'oauth2_client_credentials' }),
      scope: str('text', { title: 'Scope', description: 'oauth2_client_credentials' }),
    },
    required: ['baseUrl', 'auth'],
    additionalProperties: false,
  },
  streams: [
    {
      key: 'endpoint',
      name: 'Endpoint',
      path: '/',
      method: 'GET',
      recordPath: '$',
      pagination: { kind: 'none' },
    },
  ],
};

/** Inbound webhook (Task 13): records are pushed to `POST /v1/inflow/webhooks/:syncId`, never pulled. */
const WEBHOOK_MANIFEST: InflowConnectorManifest = {
  key: 'webhook',
  name: 'Inbound webhook',
  version: 1,
  auth: [],
  configSchema: NO_CONFIG,
  streams: [{ key: 'payload', name: 'Payload', path: '', method: 'POST', recordPath: '$', pagination: { kind: 'none' } }],
};

/** CSV import (Task 12): an uploaded file read in 5k-row chunks by `inflow.csv_chunk`, never pulled. */
const CSV_MANIFEST: InflowConnectorManifest = {
  key: 'csv',
  name: 'CSV import',
  version: 1,
  auth: [],
  configSchema: NO_CONFIG,
  streams: [{ key: 'file', name: 'File', path: '', method: 'GET', recordPath: '$', pagination: { kind: 'none' } }],
};

/** A Google spreadsheet id, or the docs.google.com URL of one (the connector reduces the URL to its id). Any other host fails. */
const SPREADSHEET_ID_PATTERN = '^(?:[A-Za-z0-9_-]{1,128}|https://docs\\.google\\.com/spreadsheets/(?:u/\\d+/)?d/[A-Za-z0-9_-]{1,128}(?:[/?#].*)?)$';

/**
 * Google Sheets (Track H Task 2): OAuth authorization code (Task 1 connects it). The one stream `rows` reads a sheet range
 * in blocks of 1000 rows: `params.range` (`Sheet1!A:Z`) and `params.headerRow` (default 1). The config is strict: only
 * `spreadsheetId` (an id or a sheet URL), so no endpoint or credential field can be smuggled in.
 */
export const GOOGLE_SHEETS_MANIFEST: InflowConnectorManifest = {
  key: 'google_sheets',
  name: 'Google Sheets',
  version: 1,
  auth: ['oauth2_authorization_code'],
  configSchema: {
    type: 'object',
    'x-wb-type': 'object',
    properties: {
      spreadsheetId: str('text', { title: 'Spreadsheet', description: 'The spreadsheet id, or its URL', pattern: SPREADSHEET_ID_PATTERN, maxLength: 512 }),
    },
    required: ['spreadsheetId'],
    additionalProperties: false,
  },
  streams: [
    {
      key: 'rows',
      name: 'Rows',
      path: '/',
      method: 'GET',
      recordPath: '$',
      pagination: { kind: 'page', param: 'page' },
    },
  ],
  rateLimit: { requestsPerMinute: 60 },
};

export const BUILTIN_MANIFESTS: readonly InflowConnectorManifest[] = [REST_MANIFEST, WEBHOOK_MANIFEST, CSV_MANIFEST, GOOGLE_SHEETS_MANIFEST];
