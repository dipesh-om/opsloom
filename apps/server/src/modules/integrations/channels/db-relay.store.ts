import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { SecretBox } from '../../../common/secrets/secret-box';
import { emailSmtpSecretName, sealedOf, type SealedRow } from '../../../common/secrets/secret-names';
import type { DbService } from '../../../db/db.service';
import type { RelayConfig, RelayStore } from './workspace-relay.sender';

interface Row {
  revision: number;
  host: string;
  port: number;
  security: RelayConfig['security'];
  username: string | null;
  from_address: string;
}

/**
 * Reads a workspace's relay in a worker transaction of that workspace (claim `wb_worker` + workspace; the read wrapper accepts it and
 * no break-glass or platform claim). The revision is read every time; the settings and the password only when the caller has no
 * transport for that revision.
 */
export class DbRelayStore implements RelayStore {
  constructor(
    private readonly db: DbService,
    private readonly box: SecretBox,
  ) {}

  load(ws: string, needConfig: (revision: number) => boolean): Promise<{ revision: number; config: RelayConfig | null } | null> {
    return this.db.withWorker(ws, randomUUID(), async (tx) => {
      const r = (await sql<Row>`select revision, host, port, security, username, from_address from public.workspace_email_settings where workspace_id = ${ws}::uuid`.execute(tx)).rows[0];
      if (!r) return null;
      if (!needConfig(r.revision)) return { revision: r.revision, config: null };
      const s = (await sql<SealedRow>`select * from private.email_smtp_secret_value(${ws}::uuid)`.execute(tx)).rows[0];
      const f = sealedOf(s);
      const password = f ? await this.box.open(tx, ws, emailSmtpSecretName(ws), f.id, f.sealed) : null;
      return { revision: r.revision, config: { revision: r.revision, host: r.host, port: r.port, security: r.security, username: r.username, from: r.from_address, password } };
    });
  }
}
