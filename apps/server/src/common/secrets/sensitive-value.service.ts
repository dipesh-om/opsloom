import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { sensitiveValueName } from './secret-names';
import { PlatformError } from '../errors';
import { SecretBox, type SealedSecret } from './secret-box';
import type { MemoryKeyStore } from './memory-key-store';

/** The largest value `write` accepts, in bytes (an ID number or account number is far smaller). */
export const MAX_SENSITIVE_VALUE_BYTES = 4096;

/**
 * The database side of the sensitive-value vault (SP-CB-01): sealed values in `private.secrets` under the `sv:` name,
 * reached through tenant-checked helpers. The store only ever sees ciphertext. Tests use `MemorySensitiveStore`.
 */
export interface SensitiveStore {
  put(tx: Transaction<DB>, ws: string, token: string, sealed: SealedSecret): Promise<void>;
  get(tx: Transaction<DB>, ws: string, token: string): Promise<SealedSecret | null>;
  delete(tx: Transaction<DB>, ws: string, token: string): Promise<void>;
}
export const SENSITIVE_STORE = Symbol('SENSITIVE_STORE');

/**
 * Seals and opens sensitive row values (design 2026-10-19). A data cell keeps only the token; the value is sealed with the
 * workspace DEK under `sv:<ws>:<token>`, so a ciphertext moved to another token or workspace does not open.
 *
 * The plain value passes through `write` (in) and `unmask` (out) only. Callers of `unmask` must have checked the
 * `unmask_data` permission and written the audit entry first; this service never logs, caches or returns it elsewhere.
 */
@Injectable()
export class SensitiveValueService {
  constructor(
    private readonly box: SecretBox,
    @Inject(SENSITIVE_STORE) private readonly store: SensitiveStore,
  ) {}

  /** Seals `value` under a new token and returns the token. A KEK failure is a 503 `not_ready` and nothing is stored. */
  async write(tx: Transaction<DB>, ws: string, value: string): Promise<string> {
    // the messages never echo the value; an empty cell is cleared with `delete`, not sealed
    if (value === '') throw new PlatformError('validation_failed', 'A sensitive value must not be empty');
    if (Buffer.byteLength(value, 'utf8') > MAX_SENSITIVE_VALUE_BYTES) throw new PlatformError('validation_failed', 'A sensitive value is too long');
    const token = randomUUID();
    const sealed = await this.box.seal(tx, ws, sensitiveValueName(ws, token), token, value);
    await this.store.put(tx, ws, token, sealed);
    return token;
  }

  /** The plain value, or null when there is no such token in this workspace. */
  async unmask(tx: Transaction<DB>, ws: string, token: string): Promise<string | null> {
    const sealed = await this.store.get(tx, ws, token);
    return sealed ? this.box.open(tx, ws, sensitiveValueName(ws, token), token.toLowerCase(), sealed) : null;
  }

  /** A replaced value is gone, not versioned: seals the new one under a new token, then removes the old. */
  async replace(tx: Transaction<DB>, ws: string, oldToken: string | null, value: string): Promise<string> {
    const token = await this.write(tx, ws, value);
    if (oldToken) await this.store.delete(tx, ws, oldToken);
    return token;
  }

  /** No-op when the token does not exist. */
  delete(tx: Transaction<DB>, ws: string, token: string): Promise<void> {
    return this.store.delete(tx, ws, token);
  }
}

/**
 * In-memory `SensitiveStore` for unit tests. With a `backing` `MemoryKeyStore` the rows live in its `secrets` list (as
 * `private.secrets` holds them), so `SecretsAdminService.rotate` sees and re-encrypts them.
 */
export class MemorySensitiveStore implements SensitiveStore {
  rows = new Map<string, SealedSecret>();
  constructor(private readonly backing?: MemoryKeyStore) {}
  private k = (ws: string, token: string) => `${ws.toLowerCase()}:${token.toLowerCase()}`;
  async put(_tx: Transaction<DB>, ws: string, token: string, sealed: SealedSecret): Promise<void> {
    if (!this.backing) {
      this.rows.set(this.k(ws, token), sealed);
      return;
    }
    this.backing.secrets.push({ ws: ws.toLowerCase(), id: token.toLowerCase(), name: sensitiveValueName(ws, token), ...sealed });
  }
  async get(_tx: Transaction<DB>, ws: string, token: string): Promise<SealedSecret | null> {
    if (!this.backing) return this.rows.get(this.k(ws, token)) ?? null;
    return this.backing.secrets.find((s) => s.ws === ws.toLowerCase() && s.id === token.toLowerCase()) ?? null;
  }
  async delete(_tx: Transaction<DB>, ws: string, token: string): Promise<void> {
    if (!this.backing) this.rows.delete(this.k(ws, token));
    else this.backing.secrets = this.backing.secrets.filter((s) => !(s.ws === ws.toLowerCase() && s.id === token.toLowerCase()));
  }
}
