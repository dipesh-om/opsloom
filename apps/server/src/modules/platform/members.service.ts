import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type PlatformMemberDTO,
  PlatformMemberDTOSchema,
  type PlatformRole,
  type PlatformUserDTO,
  PlatformUserDTOSchema,
  type RemovePlatformMemberRequest,
  type SetPlatformMemberRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import type { PlatformContext } from './platform-context';
import { PlatformAuditService } from './platform-audit.service';

interface EffectRow {
  previous_role: PlatformRole | null;
  revoked_grants: string[];
}

/**
 * Platform members (02 §12.4 `members`, `users`; D1 "Grant and revoke"). Every statement goes through a `private.platform_*`
 * helper: the tables have no `wb_app` policy. The helpers lock the owner rows FIRST and then re-check the caller's rank (owner for writes and lookup) on what is committed, so a concurrently demoted owner is refused;
 * the audit row is written between lock and effect (a self-removal deletes the role the audit needs); the helpers revoke the user's live break-glass grants when the role drops below admin, and the
 * `keep_last_platform_owner` trigger raises `PT409 last_platform_owner` (mapped by `mapPgError`). Effect and audit row share one
 * transaction, so a refusal leaves no audit row.
 */
@Injectable()
export class PlatformMembersService {
  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
  ) {}

  list(ctx: PlatformContext): Promise<PlatformMemberDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => (await this.#members(tx, null)).map((d) => PlatformMemberDTOSchema.parse(d)));
  }

  /**
   * Exact (case-insensitive) email only: zero or one row, and never a prefix match. A successful lookup is audited, coalesced per
   * actor and minute and searched address (a short sha256 prefix, never the address itself), so enumeration leaves a trace.
   */
  lookup(ctx: PlatformContext, email: string): Promise<PlatformUserDTO[]> {
    return this.db.withPlatform(ctx, async (tx) => {
      const rows = await sql<{ dto: unknown }>`select dto from private.platform_user_lookup(${email})`.execute(tx);
      const emailHash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 12);
      await this.audit.write(tx, ctx, {
        action: 'platform.users.lookup',
        targetType: 'user',
        data: { emailHash },
        coalesceKey: `${new Date().toISOString().slice(0, 16)}:${emailHash}`,
      });
      return rows.rows.map((r) => PlatformUserDTOSchema.parse(r.dto));
    });
  }

  set(ctx: PlatformContext, userId: string, body: SetPlatformMemberRequest): Promise<PlatformMemberDTO> {
    return this.db.withPlatform(ctx, async (tx) => {
      // lock first, audit second, effect last: the audit row needs the caller's role, which a self-removal deletes
      const prep = await this.#prepare(tx, userId);
      const expectRevoked = body.role === 'platform_viewer' ? prep.live : [];
      await this.audit.write(tx, ctx, {
        action: 'platform.member.set',
        targetType: 'platform_member',
        targetId: userId,
        reason: body.reason,
        data: { before: prep.before, after: body.role, revokedGrants: expectRevoked },
      });
      await this.#effect(() => sql<EffectRow>`select previous_role, revoked_grants from private.platform_set_member(${userId}::uuid, ${body.role})`.execute(tx), prep, expectRevoked);
      const after = (await this.#members(tx, userId))[0];
      if (!after) throw new PlatformError('internal', 'member row missing after set');
      return PlatformMemberDTOSchema.parse(after);
    });
  }

  remove(ctx: PlatformContext, userId: string, body: RemovePlatformMemberRequest): Promise<void> {
    return this.db.withPlatform(ctx, async (tx) => {
      const prep = await this.#prepare(tx, userId);
      if (prep.before === null) throw new PlatformError('not_found', 'not_found');
      await this.audit.write(tx, ctx, {
        action: 'platform.member.remove',
        targetType: 'platform_member',
        targetId: userId,
        reason: body.reason,
        data: { before: prep.before, revokedGrants: prep.live },
      });
      await this.#effect(() => sql<EffectRow>`select previous_role, revoked_grants from private.platform_remove_member(${userId}::uuid)`.execute(tx), prep, prep.live);
    });
  }

  /** Takes the owner locks and re-checks the caller's rank under them; returns the target's current role and live grants. */
  async #prepare(tx: Transaction<DB>, userId: string): Promise<{ before: PlatformRole | null; live: string[] }> {
    const r = await sql<{ previous_role: PlatformRole | null; live_grants: string[] }>`
      select previous_role, live_grants from private.platform_member_prepare(${userId}::uuid)`.execute(tx);
    return { before: r.rows[0].previous_role, live: r.rows[0].live_grants };
  }

  /**
   * Runs the effect and checks it did what the audit row says: same previous role (the owner locks make this certain) and no
   * revoked grant missing from the row. A mismatch rolls the whole transaction back, audit row included.
   */
  async #effect(run: () => Promise<{ rows: EffectRow[] }>, prep: { before: PlatformRole | null; live: string[] }, audited: string[]): Promise<void> {
    const r = await run();
    const row = r.rows[0];
    if (row.previous_role !== prep.before || row.revoked_grants.some((g) => !audited.includes(g))) {
      throw new PlatformError('internal', 'member change diverged from its audit row');
    }
  }

  async #members(tx: Transaction<DB>, userId: string | null): Promise<Array<PlatformMemberDTO & { role: PlatformRole }>> {
    const r = await sql<{ dto: PlatformMemberDTO }>`select dto from private.platform_members_list(${userId}::uuid)`.execute(tx);
    return r.rows.map((x) => x.dto) as Array<PlatformMemberDTO & { role: PlatformRole }>;
  }
}
