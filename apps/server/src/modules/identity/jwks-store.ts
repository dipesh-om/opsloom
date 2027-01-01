import type { Pool } from 'pg';

/** What the Better Auth `jwt` plugin calls a stored key (`Jwk`); `alg` and `crv` are not columns, see `rowToJwk`. */
export interface StoredJwk {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Date;
  expiresAt?: Date;
  alg: 'ES256';
  crv: 'P-256';
}

interface Row {
  id: string;
  public_key: string;
  private_key: string;
  created_at: Date;
  expires_at: Date | null;
}

const rowToJwk = (r: Row): StoredJwk => ({
  id: r.id,
  publicKey: r.public_key,
  privateKey: r.private_key,
  createdAt: r.created_at,
  ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
  alg: 'ES256',
  crv: 'P-256',
});

/**
 * `identity.jwks` access for the `jwt` plugin's `adapter` option. Migration 0021 has no `alg` and `crv` columns (the
 * only key type is ES256, `auth.ts` pins it), which Better Auth 1.7.7's default adapter would write, so storage is
 * ours. The bootstrap path (`createJwk`) takes an advisory lock and inserts only while the table is empty, so two
 * servers starting together, or a retried `IDENTITY_KEY_INIT`, never leave two keys. Key rotation (spec 9.4) is not
 * implemented here: it is a later runbook step.
 */
export class JwksStore {
  constructor(private readonly pool: Pool) {}

  async getJwks(): Promise<StoredJwk[]> {
    const r = await this.pool.query<Row>('select id, public_key, private_key, created_at, expires_at from identity.jwks order by created_at, id');
    return r.rows.map(rowToJwk);
  }

  async count(): Promise<number> {
    const r = await this.pool.query<{ n: string }>('select count(*) as n from identity.jwks');
    return Number(r.rows[0].n);
  }

  /** The plugin's bootstrap hook: creates the key only if there is none, else returns the existing newest one. */
  async createJwk(data: { publicKey: string; privateKey: string; expiresAt?: Date }): Promise<StoredJwk> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query("select pg_advisory_xact_lock(hashtext('identity.jwks'))");
      const existing = await client.query<Row>('select id, public_key, private_key, created_at, expires_at from identity.jwks order by created_at desc, id limit 1');
      let row = existing.rows[0];
      if (!row) {
        const ins = await client.query<Row>(
          'insert into identity.jwks (public_key, private_key, expires_at) values ($1, $2, $3) returning id, public_key, private_key, created_at, expires_at',
          [data.publicKey, data.privateKey, data.expiresAt ?? null],
        );
        row = ins.rows[0];
      }
      await client.query('commit');
      return rowToJwk(row);
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}
