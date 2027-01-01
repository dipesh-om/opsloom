import { Injectable } from '@nestjs/common';
import type { MigrationMemberReason, MigrationMemberRow, MigrationMembersResult } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';
import { linkOrCreateUser } from '../identity/link-or-create-user';
import { phoneEmail } from '../identity/phone';
import { AuditService } from '../workspace/audit.service';
import { assertSourcedRowsExist, validateAttributes } from '../workspace/attribute-values';
import { canonical, checkRowShape, fingerprint, invitationBlocks, wouldHoldUnmask } from './member-rules';

type Role = { key: string; permissions: string[] };
type Def = { key: string; type: string; options: unknown; source: string | null };
type Invite = { email: string; accepted_at: Date | null; revoked_at: Date | null; expires_at: Date };
type Env = { roles: Role[]; defs: Def[]; invites: Invite[]; now: Date };
type Membership = { role: string; role_keys: string[]; attributes: Record<string, unknown>; status: 'active' | 'suspended' };

/** A row that cannot become a member. Carries a reason code only, never a phone, key, name or email. */
class Refused extends Error {
  constructor(readonly reason: MigrationMemberReason) {
    super(reason);
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
const json = (v: unknown): string => JSON.stringify(canonical(v));

/**
 * The first pass of the members writer (spec "First pass"): each row, in its own savepoint, finds or makes the person from the phone
 * alone (D21), keys them by the caller's opaque key and writes the membership. A row refused for anything about one person undoes
 * that row (a user the helper just made included) and never the request. It sends nothing and writes no credential.
 */
@Injectable()
export class MemberWriter {
  constructor(private readonly audit: AuditService) {}

  async write(tx: Transaction<DB>, ctx: TenantContext, batch: { id: string; source: string }, rows: readonly MigrationMemberRow[]): Promise<MigrationMembersResult> {
    const env: Env = {
      roles: (await sql<Role>`select key, permissions from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)).rows,
      defs: (await sql<Def>`select key, type, options, options_source as source from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid for share`.execute(tx)).rows,
      invites: (await sql<Invite>`select email, accepted_at, revoked_at, expires_at from public.workspace_invitations where workspace_id = ${ctx.workspaceId}::uuid and accepted_at is null and revoked_at is null`.execute(tx)).rows,
      now: new Date(),
    };
    const out: MigrationMembersResult = { results: [], inserted: 0, updated: 0, unchanged: 0, refused: 0 };
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.key)) {
        out.results.push({ key: row.key, status: 'refused', reason: 'duplicate_key_in_request' });
        out.refused += 1;
        continue;
      }
      seen.add(row.key);
      await sql`savepoint member_row`.execute(tx);
      try {
        const status = await this.#one(tx, ctx, batch, row, env);
        await sql`release savepoint member_row`.execute(tx);
        out.results.push({ key: row.key, status });
        out[status] += 1;
      } catch (e) {
        await sql`rollback to savepoint member_row`.execute(tx);
        await sql`release savepoint member_row`.execute(tx);
        const reason: MigrationMemberReason = e instanceof Refused ? e.reason : e instanceof PlatformError && e.code === 'bad_attributes' ? 'bad_attributes' : 'internal';
        // a constraint or platform error is about this row (refused as `internal`); anything else (a lost connection) is not about one person: the request fails
        const aboutRow = e instanceof Refused || e instanceof PlatformError || /^23/.test(String((e as { code?: unknown }).code ?? ''));
        if (!aboutRow) throw e;
        out.results.push({ key: row.key, status: 'refused', reason });
        out.refused += 1;
      }
    }
    await sql`update public.migration_batches set inserted = inserted + ${out.inserted}, updated = updated + ${out.updated}, unchanged = unchanged + ${out.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
    return out;
  }

  async #isMember(tx: Transaction<DB>, ws: string, userId: string): Promise<boolean> {
    return (await sql`select 1 from public.workspace_members where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid`.execute(tx)).rows.length > 0;
  }

  async #one(tx: Transaction<DB>, ctx: TenantContext, batch: { id: string; source: string }, row: MigrationMemberRow, env: Env): Promise<'inserted' | 'updated' | 'unchanged'> {
    const ws = ctx.workspaceId;
    const shape = checkRowShape(row);
    if (shape) throw new Refused(shape);
    const phone = row.phone!.trim();

    // a key whose member was removed is a tombstone: the owner removed that person, so nothing is written, the helper not even called
    const named = (await sql<{ user_id: string; written: string; written_keys: string[] }>`
      select user_id, written, written_keys from public.migration_member_ids
      where workspace_id = ${ws}::uuid and legacy_source = ${batch.source} and legacy_id = ${row.key}`.execute(tx)).rows[0];
    if (named && !(await this.#isMember(tx, ws, named.user_id))) throw new Refused('removed_by_owner');

    // the helper gets the phone and the name only: the real email is never passed, never matched and never stored (D21)
    const person = await linkOrCreateUser(tx, ws, { phone, name: row.name });
    if (person.outcome === 'refused') throw new Refused(person.reason === 'bad_phone' ? 'invalid_phone' : person.reason === 'conflict' ? 'user_conflict' : 'internal');
    const userId = person.userId;

    const key = named;
    if (key && key.user_id !== userId) throw new Refused('legacy_id_conflict');
    if (!key) {
      // a key of this person under any source: with no membership left it is a tombstone (the caller picks the source, so it cannot be scoped to it)
      const keyed = (await sql<{ legacy_source: string }>`select legacy_source from public.migration_member_ids where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid`.execute(tx)).rows;
      if (keyed.length > 0 && !(await this.#isMember(tx, ws, userId))) throw new Refused('removed_by_owner');
      if (keyed.some((k) => k.legacy_source === batch.source)) throw new Refused('person_already_keyed');
    }

    const stored = (await sql<Membership>`
      select role, role_keys, attributes, status from public.workspace_members
      where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid for update`.execute(tx)).rows[0];
    if (stored && stored.role !== 'member') throw new Refused('existing_privileged_member');
    if (!key) {
      const standIn = phoneEmail(phone);
      if (env.invites.some((i) => invitationBlocks({ email: i.email, acceptedAt: i.accepted_at, revokedAt: i.revoked_at, expiresAt: i.expires_at }, env.now, row.email, standIn))) throw new Refused('pending_invitation');
      if (stored) throw new Refused('existing_member_not_migrated');
    }
    if (key && stored && fingerprint({ status: stored.status, roleKeys: stored.role_keys, attributes: stored.attributes }, key.written_keys) !== key.written) throw new Refused('changed_since_migration');

    // a field the row leaves out keeps what the member holds (a later row without `status` never reactivates a suspended member)
    const roleKeys = [...new Set(row.roleKeys ?? stored?.role_keys ?? [])];
    const known = new Set(env.roles.map((r) => r.key));
    if (roleKeys.some((k) => !known.has(k))) throw new Refused('unknown_role');
    if (wouldHoldUnmask(roleKeys, env.roles as never)) throw new Refused('unmask_role_refused');

    const given = row.attributes ?? {};
    const memberKeys = new Set(env.defs.filter((d) => d.type === 'member').map((d) => d.key));
    if (Object.keys(given).some((k) => memberKeys.has(k))) throw new Refused('member_attribute_in_first_pass');
    const values = validateAttributes(env.defs as never, given);
    await assertSourcedRowsExist(tx, ws, env.defs as never, values);
    const attributes: Record<string, unknown> = { ...(stored?.attributes ?? {}), ...values };
    for (const [k, v] of Object.entries(given)) if (v === null) delete attributes[k];

    const status = row.status ?? stored?.status ?? 'active';
    const writtenKeys = [...new Set([...(key?.written_keys ?? []), ...Object.keys(given)])].sort();
    const written = fingerprint({ status, roleKeys, attributes }, writtenKeys);

    let result: 'inserted' | 'updated' | 'unchanged';
    const changed: string[] = [];
    if (!stored) {
      await sql`insert into public.workspace_members (workspace_id, user_id, role, role_keys, attributes, status) values (${ws}::uuid, ${userId}::uuid, 'member', ${roleKeys}::text[], ${JSON.stringify(attributes)}::jsonb, ${status})`.execute(tx);
      result = 'inserted';
      changed.push('created');
    } else {
      if (stored.status !== status) changed.push('status');
      if (!sameSet(stored.role_keys, roleKeys)) changed.push('roleKeys');
      if (json(stored.attributes) !== json(attributes)) changed.push('attributes');
      if (changed.length > 0) {
        await sql`update public.workspace_members set role_keys = ${roleKeys}::text[], attributes = ${JSON.stringify(attributes)}::jsonb, status = ${status} where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid`.execute(tx);
      }
      result = changed.length > 0 ? 'updated' : 'unchanged';
    }

    if (!key) {
      await sql`insert into public.migration_member_ids (workspace_id, legacy_source, legacy_id, user_id, batch_id, written, written_keys) values (${ws}::uuid, ${batch.source}, ${row.key}, ${userId}::uuid, ${batch.id}::uuid, ${written}, ${writtenKeys}::text[])`.execute(tx);
    } else {
      await sql`update public.migration_member_ids set batch_id = ${batch.id}::uuid, written = ${written}, written_keys = ${writtenKeys}::text[] where workspace_id = ${ws}::uuid and legacy_source = ${batch.source} and legacy_id = ${row.key}`.execute(tx);
    }

    if (result !== 'unchanged') {
      const before = stored ? wouldHoldUnmask(stored.role_keys, env.roles as never) : false;
      const after = wouldHoldUnmask(roleKeys, env.roles as never);
      await this.audit.write(tx, ctx, {
        action: 'member.migrate',
        targetType: 'member',
        targetId: userId,
        data: {
          batchId: batch.id,
          created: person.outcome === 'created',
          changed,
          roleKeys: { added: roleKeys.filter((k) => !(stored?.role_keys ?? []).includes(k)), removed: (stored?.role_keys ?? []).filter((k) => !roleKeys.includes(k)) },
          status: { from: stored?.status ?? null, to: status },
          grantsUnmask: after && !before,
          revokesUnmask: before && !after,
        },
      });
    }
    return result;
  }
}
