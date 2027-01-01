import { Injectable, Inject } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { DbService } from '../../db/db.service';
import { KEY_STORE, type KeyStore } from './key-store';
import { SecretBox } from './secret-box';

export interface RotateResult {
  from: number;
  to: number;
  reencrypted: number;
  /** Versions retired because no secret uses them any more. */
  retired: number[];
}

const ROTATE_BATCH = 100;

/**
 * DEK lifecycle (spec 12.3): rotation of one workspace's DEK and re-wrapping after a KEK rotation. Platform-admin
 * operations: callers authorise (the `POST /admin/workspaces/:ws/secrets/rotate` route does not exist on this branch yet,
 * see the report) and run them in a transaction of that workspace (`withWorker`).
 */
@Injectable()
export class SecretsAdminService {
  constructor(
    private readonly box: SecretBox,
    @Inject(KEY_STORE) private readonly store: KeyStore,
    private readonly db: DbService,
  ) {}

  /** One transaction per workspace: the new DEK, every re-encryption and the retirement commit together. */
  rotateWorkspace(ws: string, requestId: string): Promise<RotateResult | null> {
    return this.db.withWorker(ws, requestId, (tx) => this.rotate(tx, ws));
  }

  /**
   * Creates DEK n+1 and re-encrypts every secret of the workspace under it, `batch` rows at a time (rows are locked as they
   * are read), then retires the versions no secret uses. Null when the workspace has no DEK (nothing to rotate).
   */
  async rotate(tx: Transaction<DB>, ws: string, batch: number = ROTATE_BATCH): Promise<RotateResult | null> {
    ws = ws.toLowerCase();
    const keys = await this.box.rotateDek(tx, ws);
    if (!keys) return null;
    let reencrypted = 0;
    let after: string | null = null;
    for (;;) {
      const rows = await this.store.secretsBelow(tx, ws, keys.to, after, batch);
      if (rows.length === 0) break;
      for (const r of rows) {
        const pt = await this.box.openBytes(tx, ws, r.name, r.id, r);
        try {
          const s = await this.box.sealBytes(tx, ws, r.name, r.id, pt);
          // false: the row changed meanwhile (it is locked, so this is not expected); its old version then stays unretired
          if (await this.store.reencrypt(tx, ws, r.id, r.dekVersion, s.dekVersion, s.nonce, s.ciphertext)) reencrypted++;
        } finally {
          pt.fill(0);
        }
      }
      after = rows[rows.length - 1]!.id;
    }
    const retired = await this.store.retireUnused(tx, ws, keys.to);
    return { from: keys.from, to: keys.to, reencrypted, retired };
  }

  /** `secrets.rewrap` for one workspace: DEKs wrapped by an older KEK version are re-wrapped with the primary. */
  rewrap(tx: Transaction<DB>, ws: string): Promise<number> {
    return this.box.rewrapDeks(tx, ws);
  }
}
