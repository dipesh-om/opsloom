import { rulesVersionOf } from './form-rules';
import { Injectable } from '@nestjs/common';
import type { FormDefinition, FormDTO, FormSummaryDTO, FormVersionDTO, TableRulesDTO } from '@wb/types';
import { type Selectable, sql, type Transaction } from 'kysely';
import type { DB, Forms, FormVersions } from '../../db/schema.generated';

type FormRow = Selectable<Forms>;
type VersionRow = Selectable<FormVersions>;

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export const toFormSummary = (r: FormRow): FormSummaryDTO => ({
  id: r.id,
  key: r.key,
  name: r.name,
  tableId: r.table_id,
  publishedVersionId: r.published_version_id,
  archivedAt: iso(r.archived_at),
});

export const toFormDTO = (r: FormRow, draftVersionId: string | null): FormDTO => ({
  ...toFormSummary(r),
  description: r.description,
  draftVersionId,
});

/** `rules`: the published rule versions the definition calls and their callees (Track R Task 57); left out when it calls none. */
export const toFormVersion = (r: VersionRow, rules?: TableRulesDTO['rules']): FormVersionDTO => ({
  id: r.id,
  formId: r.form_id,
  version: r.version,
  status: r.status as FormVersionDTO['status'],
  definition: r.definition as unknown as FormDefinition,
  publishedAt: iso(r.published_at),
  ...(rules && rules.length > 0 ? { rules, rulesVersion: rulesVersionOf(rules) } : {}),
});

/** Forms and form_versions queries. Every method takes the caller's tenant transaction (`DbService.withTenant`). */
@Injectable()
export class FormsRepo {
  list(tx: Transaction<DB>, ws: string): Promise<FormRow[]> {
    return tx.selectFrom('forms').selectAll().where('workspace_id', '=', ws).orderBy('key').execute();
  }

  /** The form row; `lock` takes `for update` (serialises drafts and archives of one form). */
  find(tx: Transaction<DB>, ws: string, formId: string, lock: boolean = false, share: boolean = false): Promise<FormRow | undefined> {
    const q = tx.selectFrom('forms').selectAll().where('workspace_id', '=', ws).where('id', '=', formId);
    return (lock ? q.forUpdate() : share ? q.forShare() : q).executeTakeFirst();
  }

  insert(tx: Transaction<DB>, values: { ws: string; key: string; name: string; description: string | null; tableId: string | null; createdBy: string | null }): Promise<FormRow> {
    return tx
      .insertInto('forms')
      .values({
        workspace_id: values.ws,
        key: values.key,
        name: values.name,
        description: values.description,
        table_id: values.tableId,
        created_by: values.createdBy,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Stamps `archived_at` once; archiving an archived form keeps the first stamp. */
  async archive(tx: Transaction<DB>, ws: string, formId: string): Promise<FormRow> {
    return tx
      .updateTable('forms')
      .set({ archived_at: sql<Date>`coalesce(archived_at, now())` })
      .where('workspace_id', '=', ws)
      .where('id', '=', formId)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async tableExists(tx: Transaction<DB>, ws: string, tableId: string): Promise<boolean> {
    const r = await tx.selectFrom('data_tables').select('id').where('workspace_id', '=', ws).where('id', '=', tableId).executeTakeFirst();
    return r !== undefined;
  }

  versionsOf(tx: Transaction<DB>, ws: string, formId: string): Promise<VersionRow[]> {
    return tx.selectFrom('form_versions').selectAll().where('workspace_id', '=', ws).where('form_id', '=', formId).orderBy('version', 'desc').execute();
  }

  async draftId(tx: Transaction<DB>, ws: string, formId: string): Promise<string | null> {
    const r = await tx
      .selectFrom('form_versions')
      .select('id')
      .where('workspace_id', '=', ws)
      .where('form_id', '=', formId)
      .where('status', '=', 'draft')
      .executeTakeFirst();
    return r?.id ?? null;
  }

  findVersion(tx: Transaction<DB>, ws: string, versionId: string, lock = false): Promise<VersionRow | undefined> {
    const q = tx.selectFrom('form_versions').selectAll().where('workspace_id', '=', ws).where('id', '=', versionId);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }

  insertVersion(
    tx: Transaction<DB>,
    v: { ws: string; formId: string; version: number; definition: unknown; createdBy: string | null },
  ): Promise<VersionRow> {
    return tx
      .insertInto('form_versions')
      .values({
        workspace_id: v.ws,
        form_id: v.formId,
        version: v.version,
        status: 'draft',
        definition: JSON.stringify(v.definition),
        created_by: v.createdBy,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** A version that is born published (a replacement of the published definition, which must not need the one draft slot of the form). */
  insertPublished(tx: Transaction<DB>, v: { ws: string; formId: string; version: number; definition: unknown; by: string | null }): Promise<VersionRow> {
    return tx
      .insertInto('form_versions')
      .values({
        workspace_id: v.ws,
        form_id: v.formId,
        version: v.version,
        status: 'published',
        definition: JSON.stringify(v.definition),
        created_by: v.by,
        published_at: sql<Date>`now()`,
        published_by: v.by,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  updateDefinition(tx: Transaction<DB>, ws: string, versionId: string, definition: unknown): Promise<VersionRow> {
    return tx
      .updateTable('form_versions')
      .set({ definition: JSON.stringify(definition) })
      .where('workspace_id', '=', ws)
      .where('id', '=', versionId)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Status-only update (the one change `form_version_frozen` allows on a non-draft version). */
  async setVersionStatus(tx: Transaction<DB>, ws: string, versionId: string, status: 'archived'): Promise<void> {
    await tx.updateTable('form_versions').set({ status }).where('workspace_id', '=', ws).where('id', '=', versionId).execute();
  }

  /** Moves a version to another number (the caller makes sure the number is free: `(form_id, version)` is unique). */
  async setVersionNumber(tx: Transaction<DB>, ws: string, versionId: string, version: number): Promise<void> {
    await tx.updateTable('form_versions').set({ version }).where('workspace_id', '=', ws).where('id', '=', versionId).execute();
  }

  publishVersion(tx: Transaction<DB>, ws: string, versionId: string, by: string | null): Promise<VersionRow> {
    return tx
      .updateTable('form_versions')
      .set({ status: 'published', published_at: sql<Date>`now()`, published_by: by })
      .where('workspace_id', '=', ws)
      .where('id', '=', versionId)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async setPublished(tx: Transaction<DB>, ws: string, formId: string, versionId: string): Promise<void> {
    await tx.updateTable('forms').set({ published_version_id: versionId }).where('workspace_id', '=', ws).where('id', '=', formId).execute();
  }
}
