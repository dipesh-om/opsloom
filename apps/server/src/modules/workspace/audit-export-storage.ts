import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

/** (SP1-05b) Where the finished background export is kept. A port, so an object store can replace the database later. */
export const AUDIT_EXPORT_STORAGE = Symbol('AUDIT_EXPORT_STORAGE');

export interface AuditExportFileRef {
  workspaceId: string;
  jobId: string;
  requestedBy: string;
}

/** Every method runs in the caller's transaction, under the role the caller chose (the tenant wall and the owner rule apply). */
export interface AuditExportStorage {
  /** Stores part `seq` of the file; answers its size in bytes. */
  append(tx: Transaction<DB>, file: AuditExportFileRef, seq: number, text: string): Promise<number>;
  /** Parts `from`..`from + count - 1` that exist, in order, as text. Parts are cut at row ends, so each decodes on its own. */
  read(tx: Transaction<DB>, workspaceId: string, jobId: string, from: number, count: number): Promise<string[]>;
  remove(tx: Transaction<DB>, workspaceId: string, jobId: string): Promise<void>;
}

/** The parts live in `public.audit_export_files`, one row each (at most 4 MiB). */
export class DbAuditExportStorage implements AuditExportStorage {
  async append(tx: Transaction<DB>, file: AuditExportFileRef, seq: number, text: string): Promise<number> {
    const data = Buffer.from(text, 'utf8');
    await sql`insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data)
              values (${file.workspaceId}::uuid, ${file.jobId}::uuid, ${seq}, ${file.requestedBy}::uuid, ${data})`.execute(tx);
    return data.length;
  }

  async read(tx: Transaction<DB>, workspaceId: string, jobId: string, from: number, count: number): Promise<string[]> {
    const r = await sql<{ data: Buffer }>`select data from public.audit_export_files
      where workspace_id = ${workspaceId}::uuid and job_id = ${jobId}::uuid and seq >= ${from} and seq < ${from + count} order by seq`.execute(tx);
    return r.rows.map((x) => x.data.toString('utf8'));
  }

  async remove(tx: Transaction<DB>, workspaceId: string, jobId: string): Promise<void> {
    await sql`delete from public.audit_export_files where workspace_id = ${workspaceId}::uuid and job_id = ${jobId}::uuid`.execute(tx);
  }
}
