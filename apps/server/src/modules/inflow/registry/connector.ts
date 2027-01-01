import type { ConnectionTestResult, InflowConnectorManifest, StreamManifest } from '@wb/types';
import type { PageState } from '../runtime/pagination';

// Track E Task 2: the one interface every Inflow connector implements. E ships `rest` (Task 10); H plugs in
// google_sheets through `InflowRegistry.register`.

export type { PageState } from '../runtime/pagination';

/** A connection as a connector sees it. Secrets are read on demand from Vault and never cached here. */
export interface ConnectionRuntime {
  id: string;
  workspaceId: string;
  connectorKey: string;
  config: Record<string, unknown>;
  getSecret(): Promise<string | null>;
  /** OAuth kinds only (H). May refresh an expiring token. */
  getAccessToken(): Promise<string | null>;
  /** The stored access token as is, never refreshing (error-path scrubbing must not call the provider). Absent: none. */
  peekAccessToken?(): Promise<string | null>;
}

/**
 * The HTTP surface a connector fetches through. Task 8's `InflowHttp` class implements it (SSRF-guarded
 * `performRequest`, 5 MB / 30 s limits, token bucket, scrubbing, connection auth); this file only names the shape so
 * connectors can be typed before Task 8 lands. `auth: 'connection'` (the default) applies the connection's auth.
 */
export interface InflowHttpClient {
  request(
    conn: ConnectionRuntime,
    req: {
      url: string;
      method: 'GET' | 'POST';
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: unknown;
      auth?: 'connection' | 'none';
      /** Overrides the run limits' request timeout for this call, ms. */
      timeoutMs?: number;
    },
  ): Promise<{ status: number; headers: Record<string, string>; json: unknown; url: string }>;
}

export interface FetchContext {
  connection: ConnectionRuntime;
  stream: StreamManifest;
  params: Record<string, unknown>;
  mode: 'full' | 'incremental';
  cursorValue: string | null;
  page: PageState;
  http: InflowHttpClient;
}

export interface PageResult {
  records: unknown[];
  /** null: this was the last page. */
  next: PageState | null;
}

export interface InflowConnectorImpl {
  manifest: InflowConnectorManifest;
  fetchPage(ctx: FetchContext): Promise<PageResult>;
  test(ctx: Omit<FetchContext, 'stream' | 'params' | 'mode' | 'cursorValue' | 'page'>): Promise<ConnectionTestResult>;
}
