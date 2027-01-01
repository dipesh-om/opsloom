import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { isPgError, mapPgError } from '../../../db/pg-errors';
import { assertPermission } from '../../tables/permission';
import { AuditService } from '../../workspace/audit.service';
import { IntegrationsRepo, type OperationValues } from '../integrations.repo';
import { deriveInputSchema } from '../operation-schema';
import { SecretsService } from '../secrets.service';
import { type VendorProvider, vendorBaseUrl } from './vendor-native-resolver';

// CE-I4/CE-I3: installing a vendor pack connector (a `connectors` row plus a `vendor_connectors` row). The credential goes
// to Vault and is never returned, listed or audited; the base URL is the one pinned on the server (`vendorBaseUrl`). Every
// method needs `manage_integrations`. Only the providers whose operations exist are installable; the rest are added with them.

/** The OCR service's key: `inv_` and a token. It is the only credential of the connector (sent as a Bearer header). */
export const OCR_KEY_RE = /^inv_[A-Za-z0-9_-]{8,256}$/;

const CONNECTOR_TIMEOUT_MS = 20_000;

export const InstallVendorConnectorBodySchema = z.object({
  provider: z.enum(['ocr', 'uber']),
  environment: z.enum(['sandbox', 'live']),
  name: z.string().trim().min(1).max(120),
  /** Uber only: the OAuth2 client id (not a secret; the secret below is the client secret). */
  clientId: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/, 'printable characters, no spaces').optional(),
  secret: z.string().min(1),
});
export type InstallVendorConnectorBody = z.infer<typeof InstallVendorConnectorBodySchema>;

export const VendorConnectorDtoSchema = z.object({
  id: z.string(),
  provider: z.string(),
  environment: z.string(),
  name: z.string(),
  /** The key, masked (`inv_…abcd`): enough to tell two keys apart, never the key. */
  secretHint: z.string().nullable(),
  createdAt: z.string(),
});
export type VendorConnectorDto = z.infer<typeof VendorConnectorDtoSchema>;

const op = (key: string, name: string, method: string, path: string, readOnly: boolean, idempotent: boolean): OperationValues => ({
  key, name, description: null, method, path, query: '{}', headers: '{}', body: null, inputs: '[]', inputSchema: JSON.stringify(deriveInputSchema([])),
  outputMapping: '{}', outputSchema: '{}', successCondition: null, errorMessage: null, readOnly, idempotent,
});

/** The operation rows seeded at install: descriptive only, the code is a registered native operation (which must agree on `readOnly`). */
export const SEEDED: Record<'ocr' | 'uber', OperationValues[]> = {
  ocr: [op('extract_odometer', 'Read an odometer photo', 'POST', '/api/odometer/extract', true, true)],
  uber: [
    op('search_fleet', 'Search the fleet', 'GET', '/fleet/search', true, true),
    op('assign_vehicle', 'Assign a driver to a vehicle', 'POST', '/fleet/assign', false, true),
    op('unassign_vehicle', 'Unassign a driver from a vehicle', 'POST', '/fleet/unassign', false, true),
  ],
};

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
const invalid = (message: string): PlatformError => new PlatformError('invalid_config', message);
const toIso = (d: unknown): string => (d instanceof Date ? d : new Date(String(d))).toISOString();

/** Uber's client secret: printable, no spaces. */
export const UBER_SECRET_RE = /^[\x21-\x7e]{8,256}$/;

/** `inv_…abcd`: the prefix and the last four characters. */
export const maskOcrKey = (key: string): string => `inv_…${key.slice(-4)}`;
const maskSecret = (provider: string, secret: string): string => (provider === 'ocr' ? maskOcrKey(secret) : `…${secret.slice(-4)}`);

function assertKey(provider: VendorProvider, secret: string): void {
  if (provider === 'ocr' && !OCR_KEY_RE.test(secret)) throw invalid('The OCR key starts with inv_ and holds letters, digits, _ and - only');
  if (provider === 'uber' && !UBER_SECRET_RE.test(secret)) throw invalid('The client secret is 8 to 256 printable characters without spaces');
}

/** A PlatformError stays; a driver error becomes its mapped code without the driver's message (it could carry a value). */
function mapSafely(err: unknown): PlatformError {
  if (err instanceof PlatformError) return err;
  if (isPgError(err)) return mapPgError(err);
  throw err;
}

@Injectable()
export class VendorInstallService {
  constructor(
    private readonly db: DbService,
    private readonly repo: IntegrationsRepo,
    private readonly secrets: SecretsService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async install(ctx: TenantContext, input: InstallVendorConnectorBody): Promise<VendorConnectorDto> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      assertKey(input.provider, input.secret);
      if ((input.provider === 'uber') !== (input.clientId !== undefined)) throw invalid(input.provider === 'uber' ? 'An Uber connector needs a client id' : 'Only an Uber connector has a client id');
      const baseUrl = vendorBaseUrl(this.env, input.provider, input.environment);
      if (!baseUrl) throw new PlatformError('not_ready', 'This connector is not configured on this server');
      try {
        const conn = await this.repo.insertConnector(
          tx,
          ctx.workspaceId,
          { key: `${input.provider}_${randomBytes(4).toString('hex')}`, name: input.name, description: null, baseUrl, authType: input.provider === 'uber' ? 'oauth2_client_credentials' : 'bearer', authConfig: input.provider === 'uber' ? { clientId: input.clientId, tokenUrl: `${baseUrl.replace(/\/+$/, '')}/oauth/token` } : {}, defaultHeaders: {}, timeoutMs: CONNECTOR_TIMEOUT_MS },
          ctx.actor.userId,
        );
        await this.secrets.set(tx, ctx.workspaceId, conn.id, input.secret);
        const vc = await tx
          .insertInto('vendor_connectors')
          .values({ workspace_id: ctx.workspaceId, connector_id: conn.id, provider: input.provider, environment: input.environment })
          .returning(['created_at'])
          .executeTakeFirstOrThrow();
        for (const v of SEEDED[input.provider]) await this.repo.insertOperation(tx, ctx.workspaceId, conn.id, v);
        await this.audit.write(tx, ctx, { action: 'vendor_connector.installed', targetType: 'connector', targetId: conn.id, data: { provider: input.provider, environment: input.environment } });
        return { id: conn.id, provider: input.provider, environment: input.environment, name: conn.name, secretHint: maskSecret(input.provider, input.secret), createdAt: toIso(vc.created_at) };
      } catch (err) {
        throw mapSafely(err);
      }
    });
  }

  list(ctx: TenantContext): Promise<VendorConnectorDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const rows = await tx
        .selectFrom('vendor_connectors as vc')
        .innerJoin('connectors as c', (j) => j.onRef('c.workspace_id', '=', 'vc.workspace_id').onRef('c.id', '=', 'vc.connector_id'))
        .select(['vc.connector_id', 'vc.provider', 'vc.environment', 'vc.created_at', 'c.name'])
        .where('vc.workspace_id', '=', ctx.workspaceId)
        .orderBy('vc.created_at', 'desc')
        .orderBy('vc.connector_id')
        .execute();
      // the key itself is write-only: no hint is derivable once stored
      return rows.map((r) => ({ id: r.connector_id, provider: r.provider, environment: r.environment, name: r.name, secretHint: null, createdAt: toIso(r.created_at) }));
    });
  }

  /** `PUT .../:id/secret`: replaces the key (write-only). */
  setSecret(ctx: TenantContext, id: string, secret: string): Promise<{ secretHint: string }> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const vc = await this.#find(tx, ctx.workspaceId, id);
      assertKey(vc.provider as VendorProvider, secret);
      try {
        await this.secrets.set(tx, ctx.workspaceId, id, secret);
      } catch (err) {
        throw mapSafely(err);
      }
      await this.audit.write(tx, ctx, { action: 'connector.secret_set', targetType: 'connector', targetId: id });
      return { secretHint: maskSecret(vc.provider, secret) };
    });
  }

  remove(ctx: TenantContext, id: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const vc = await this.#find(tx, ctx.workspaceId, id);
      await this.repo.deleteConnector(tx, ctx.workspaceId, id);
      await this.audit.write(tx, ctx, { action: 'vendor_connector.deleted', targetType: 'connector', targetId: id, data: { provider: vc.provider } });
    });
  }

  async #find(tx: Transaction<DB>, ws: string, id: string): Promise<{ provider: string; environment: string }> {
    // a malformed id is "not found", not a driver error
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw notFound();
    // row lock: a rotation and a removal of the same connector run one after the other
    const r = await tx.selectFrom('vendor_connectors').select(['provider', 'environment']).where('workspace_id', '=', ws).where('connector_id', '=', id).forUpdate().executeTakeFirst();
    if (!r) throw notFound();
    return r;
  }
}
