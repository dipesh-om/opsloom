import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/**
 * (SP1-05b) Where the finished platform export is kept: `public.platform_audit_export_files`, one row per part (at most 4 MiB). The same
 * shape as the workspace side's `AuditExportStorage`, without a workspace. Every method runs in the caller's transaction, under the
 * requester's claims (the owner rule and the platform-team check of the table apply).
 */
@Injectable()
export class PlatformAuditExportStorage {
  /** Stores part `seq`; answers its size in bytes. */
  async append(tx: Transaction<DB>, jobId: string, requestedBy: string, seq: number, text: string): Promise<number> {
    const data = Buffer.from(text, 'utf8');
    await sql`insert into public.platform_audit_export_files (job_id, seq, requested_by, data) values (${jobId}::uuid, ${seq}, ${requestedBy}::uuid, ${data})`.execute(tx);
    return data.length;
  }

  /** Parts `from`..`from + count - 1` that exist, in order. Parts are cut at row ends, so each decodes on its own. */
  async read(tx: Transaction<DB>, jobId: string, from: number, count: number): Promise<string[]> {
    const r = await sql<{ data: Buffer }>`select data from public.platform_audit_export_files where job_id = ${jobId}::uuid and seq >= ${from} and seq < ${from + count} order by seq`.execute(tx);
    return r.rows.map((x) => x.data.toString('utf8'));
  }

  async remove(tx: Transaction<DB>, jobId: string): Promise<void> {
    await sql`delete from public.platform_audit_export_files where job_id = ${jobId}::uuid`.execute(tx);
  }
}
