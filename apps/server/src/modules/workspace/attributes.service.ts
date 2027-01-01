import { Injectable } from '@nestjs/common';
import type { AttributeDefinitionDTO, JsonLogic, UpsertAttributeRequest } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { notFound, PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { scopeRefs } from '../access/scope';
import { assertSourceValid } from './attribute-source';
import { AuditService } from './audit.service';
import { lockWorkspaceRow } from './workspace-lock';

/** `^[a-z][a-z0-9_]{0,40}$` (spec §5.2 "Member attribute definitions"; shorter minimum than `ROLE_KEY_RE`). */
export const ATTRIBUTE_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
const SELECT_TYPES: ReadonlySet<string> = new Set(['select', 'multi_select']);

/** One place an attribute definition is still referenced (`attribute_in_use` details). */
export interface AttributeRef {
  kind: 'table_access' | 'module_access' | 'workflow_access' | 'transition' | 'form' | 'member' | 'invitation';
  id: string;
}

/** `select`/`multi_select` need at least one option with unique values; other types ignore `options` (stored as given). */
function assertOptions(type: string, options: UpsertAttributeRequest['options'], source: UpsertAttributeRequest['source']): void {
  if (source) {
    if (!SELECT_TYPES.has(type)) throw new PlatformError('invalid_options', 'Only select attributes can take their options from a table.');
    if (options != null) throw new PlatformError('invalid_options', 'A table-sourced attribute has no fixed options.');
    return;
  }
  if (!SELECT_TYPES.has(type)) return;
  if (!options || options.length === 0) throw new PlatformError('invalid_options', 'Select attributes need at least one option.');
  const values = options.map((o) => o.value);
  if (new Set(values).size !== values.length) throw new PlatformError('invalid_options', 'Option values must not repeat.');
}

/** Whether any of `scopes`' JSONLogic values (an action → rule map, possibly `{}`/null entries) reads `actor.attributes.<key>`. */
function scopesReferenceAttribute(scopes: Record<string, JsonLogic | null> | null, key: string): boolean {
  if (!scopes) return false;
  return Object.values(scopes).some((rule) => rule != null && scopeRefs(rule).actorAttributes.includes(key));
}

/**
 * Member attribute definitions (spec §5.2 "Member attribute definitions", plan Task 7). Typed so ABAC rules can
 * reference `actor.attributes.<key>` safely; deleting a definition still referenced by a scope, condition or form is
 * refused (`attribute_in_use`).
 */
@Injectable()
export class AttributesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  /** `GET …/attributes`: every definition of the workspace, by `position`. */
  async list(ctx: TenantContext): Promise<AttributeDefinitionDTO[]> {
    return this.db.withTenant(ctx, (tx) => this.#all(tx, ctx.workspaceId));
  }

  /** `PUT …/attributes/:key`: `invalid_key` (not `ATTRIBUTE_KEY_RE`), `invalid_options`. Audited `attribute.upsert {label, type}`. */
  async upsert(ctx: TenantContext, key: string, body: UpsertAttributeRequest): Promise<AttributeDefinitionDTO> {
    this.#checkUpsert(key, body);
    const { dto, post } = await this.db.withTenant(ctx, (tx) => this.upsertInTx(tx, ctx, key, body));
    await runPostCommit(post);
    return dto;
  }

  /**
   * Transaction-composable `upsert`: inside the caller's transaction, NO permission check (the route checks `manage_access`; a caller of this
   * helper must have checked it). There is no membership check either, so a system actor is not refused here. The same errors and audit rows
   * as `upsert`. Lock order: the workspace row (`for no key update`) FIRST, then the attribute row (`for update`), both before anything is
   * read; a caller composing several attributes takes them in key order. No post-commit work: `post` is empty and exists for the shared shape.
   */
  async upsertInTx(tx: Transaction<DB>, ctx: TenantContext, key: string, body: UpsertAttributeRequest): Promise<{ dto: AttributeDefinitionDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    const source = this.#checkUpsert(key, body);
    await lockWorkspaceRow(tx, ctx.workspaceId);
    const prior = (
      await sql<{ type: string; source: AttributeDefinitionDTO['source'] }>`
        select type, options_source as source from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid and key = ${key} for update`.execute(tx)
    ).rows[0];
    const existed = prior !== undefined;
    const priorSource = prior?.source ?? null;
    const sourceChanged = !existed || priorSource?.table?.toLowerCase() !== source?.table || priorSource?.labelColumn !== source?.labelColumn;
    const typeChanged = !existed || prior.type !== body.type;
    // Only a new or re-typed / re-sourced attribute is validated against the live source table, so label and position
    // edits keep working after the source table went stale.
    if (source && (sourceChanged || typeChanged)) await assertSourceValid(tx, ctx.workspaceId, source);
    if (existed) {
      if (sourceChanged || typeChanged) {
        // Scopes / conditions / forms compile against the old type and source, so they pin both; stored values pin them too.
        const refs = [...(await this.#references(tx, ctx.workspaceId, key)), ...(await this.#valueHolders(tx, ctx.workspaceId, key))];
        if (refs.length > 0) {
          throw new PlatformError('attribute_in_use', `"${key}" is still in use; its type and option source can't change.`, { references: refs });
        }
      }
    }
    await sql`
      insert into public.workspace_attributes (workspace_id, key, label, type, options, options_source, position)
      values (${ctx.workspaceId}::uuid, ${key}, ${body.label}, ${body.type}, ${JSON.stringify(body.options)}::jsonb,
              ${source ? JSON.stringify(source) : null}::jsonb, ${body.position})
      on conflict (workspace_id, key) do update
        set label = excluded.label, type = excluded.type, options = excluded.options, options_source = excluded.options_source,
            position = excluded.position`.execute(tx);
    await this.audit.write(tx, ctx, { action: 'attribute.upsert', targetType: 'attribute', targetId: key, data: { label: body.label, type: body.type, created: !existed } });
    return { dto: await this.#row(tx, ctx.workspaceId, key), post: [] };
  }

  /** `invalid_key` and `invalid_options` (pure checks); returns the normalised option source. */
  #checkUpsert(key: string, body: UpsertAttributeRequest): { table: string; labelColumn: string } | null {
    if (!ATTRIBUTE_KEY_RE.test(key)) throw new PlatformError('invalid_key', `"${key}" is not a valid attribute key.`, { key });
    const source = body.source ? { table: body.source.table.toLowerCase(), labelColumn: body.source.labelColumn } : null;
    assertOptions(body.type, body.options, source);

    return source;
  }

  /**
   * `DELETE …/attributes/:key`: refused (`attribute_in_use`, `details {references}`) while `table_access.scopes`,
   * `module_access.scopes`, `workflow_access.start_condition`, `transitions.condition` or `form_versions.definition`
   * reads `actor.attributes.<key>`. Audited `attribute.delete {label}`.
   */
  async remove(ctx: TenantContext, key: string): Promise<void> {
    const { post } = await this.db.withTenant(ctx, (tx) => this.removeInTx(tx, ctx, key));
    await runPostCommit(post);
  }

  /**
   * Transaction-composable `remove`: inside the caller's transaction, NO permission check (the route checks `manage_access`; a caller of this
   * helper must have checked it). No membership check either. The same errors (`not_found`, `attribute_in_use`) and audit row as `remove`.
   * Lock order: the workspace row (`for no key update`) FIRST, then the attribute row (`for update`), both before the references are read;
   * a caller composing several attributes takes them in key order. No post-commit work: `post` is empty and exists for the shared shape.
   */
  async removeInTx(tx: Transaction<DB>, ctx: TenantContext, key: string): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await lockWorkspaceRow(tx, ctx.workspaceId);
    const row = await sql<{ label: string }>`
      select label from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid and key = ${key} for update`.execute(tx);
    if (!row.rows[0]) throw notFound();

    const refs = [...(await this.#references(tx, ctx.workspaceId, key)), ...(await this.#valueHolders(tx, ctx.workspaceId, key))];
    if (refs.length > 0) throw new PlatformError('attribute_in_use', `"${key}" is still referenced and can't be deleted.`, { references: refs });

    await sql`delete from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid and key = ${key}`.execute(tx);
    await this.audit.write(tx, ctx, { action: 'attribute.delete', targetType: 'attribute', targetId: key, data: { label: row.rows[0].label } });
    return { post: [] };
  }

  /** Members and pending invitations whose stored attributes hold a value for `key`. */
  async #valueHolders(tx: Transaction<DB>, ws: string, key: string): Promise<AttributeRef[]> {
    // One statement: members and invitations are read from a single snapshot.
    const r = await sql<{ kind: 'member' | 'invitation'; id: string }>`
      (select 'member' as kind, user_id::text as id from public.workspace_members
        where workspace_id = ${ws}::uuid and jsonb_exists(attributes, ${key}::text) limit 20)
      union all
      (select 'invitation' as kind, id::text as id from public.workspace_invitations
        where workspace_id = ${ws}::uuid and accepted_at is null and revoked_at is null and jsonb_exists(attributes, ${key}::text) limit 20)`.execute(tx);
    return r.rows.map((x) => ({ kind: x.kind, id: x.id }));
  }

  async #references(tx: Transaction<DB>, ws: string, key: string): Promise<AttributeRef[]> {
    const refs: AttributeRef[] = [];

    const tableRows = await sql<{ tableId: string; scopes: Record<string, JsonLogic | null> | null }>`
      select table_id as "tableId", scopes from public.table_access where workspace_id = ${ws}::uuid`.execute(tx);
    for (const r of tableRows.rows) if (scopesReferenceAttribute(r.scopes, key)) refs.push({ kind: 'table_access', id: r.tableId });

    const moduleRows = await sql<{ moduleId: string; scopes: Record<string, JsonLogic | null> | null }>`
      select module_id as "moduleId", scopes from public.module_access where workspace_id = ${ws}::uuid`.execute(tx);
    for (const r of moduleRows.rows) if (scopesReferenceAttribute(r.scopes, key)) refs.push({ kind: 'module_access', id: r.moduleId });

    const waRows = await sql<{ workflowId: string; startCondition: JsonLogic | null }>`
      select workflow_id as "workflowId", start_condition as "startCondition"
      from public.workflow_access where workspace_id = ${ws}::uuid and start_condition is not null`.execute(tx);
    for (const r of waRows.rows) if (scopeRefs(r.startCondition).actorAttributes.includes(key)) refs.push({ kind: 'workflow_access', id: r.workflowId });

    const trRows = await sql<{ id: string; condition: JsonLogic | null; hubScope: JsonLogic | null }>`
      select id, condition, hub_scope as "hubScope" from public.transitions where workspace_id = ${ws}::uuid and (condition is not null or hub_scope is not null)`.execute(tx);
    for (const r of trRows.rows) if (scopeRefs(r.condition).actorAttributes.includes(key) || scopeRefs(r.hubScope).actorAttributes.includes(key)) refs.push({ kind: 'transition', id: r.id });

    // Form definitions are a free-form UI schema, not JSONLogic: a boundary-checked text search (never a bare
    // substring match) avoids `region` colliding with a form that only names `region2`.
    const attrRe = new RegExp(`actor\\.attributes\\.${key}(?![a-z0-9_])`);
    const formRows = await sql<{ formId: string; definition: unknown }>`
      select form_id as "formId", definition from public.form_versions where workspace_id = ${ws}::uuid`.execute(tx);
    for (const r of formRows.rows) if (attrRe.test(JSON.stringify(r.definition ?? {}))) refs.push({ kind: 'form', id: r.formId });

    return refs;
  }

  async #all(tx: Transaction<DB>, ws: string): Promise<AttributeDefinitionDTO[]> {
    const r = await sql<AttributeDefinitionDTO>`
      select key, label, type, options, options_source as source, position from public.workspace_attributes where workspace_id = ${ws}::uuid
      order by position`.execute(tx);
    return r.rows;
  }

  async #row(tx: Transaction<DB>, ws: string, key: string): Promise<AttributeDefinitionDTO> {
    const r = await sql<AttributeDefinitionDTO>`
      select key, label, type, options, options_source as source, position from public.workspace_attributes where workspace_id = ${ws}::uuid and key = ${key}`.execute(tx);
    if (!r.rows[0]) throw notFound();
    return r.rows[0];
  }
}
