import { Injectable } from '@nestjs/common';
import type { ProfileDTO, UpdateProfileRequest } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { type Actor, getRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';

const PROFILE_COLUMNS = sql`id, email, coalesce(full_name, '') as "fullName", avatar_url as "avatarUrl"`;

/**
 * The caller's own `profiles` row (C12), through `withUser` (no workspace in scope). wb_app may update only
 * `full_name, email, avatar_url` (column grant) and only its own row (`wb_app_update_self`). `profiles.email` is a
 * display email: the auth email (invitation matching, domain join) is never touched. Not audited (not a spec action).
 */
@Injectable()
export class ProfileService {
  constructor(private readonly db: DbService) {}

  async get(actor: Actor): Promise<ProfileDTO> {
    return this.db.withUser(actor, getRequestContext().requestId, async (tx) => {
      const r = await sql<ProfileDTO>`select ${PROFILE_COLUMNS} from public.profiles where id = ${actor.userId}::uuid`.execute(tx);
      if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
      return r.rows[0];
    });
  }

  /** Only the fields present change (`avatarUrl: null` clears it); an empty body returns the profile unchanged. */
  async update(actor: Actor, body: UpdateProfileRequest): Promise<ProfileDTO> {
    if (body.fullName === undefined && body.email === undefined && body.avatarUrl === undefined) return this.get(actor);
    return this.db.withUser(actor, getRequestContext().requestId, async (tx) => {
      const r = await sql<ProfileDTO>`
        update public.profiles set
          full_name = case when ${body.fullName !== undefined} then ${body.fullName ?? null}::text else full_name end,
          email = case when ${body.email !== undefined} then ${body.email ?? null}::text else email end,
          avatar_url = case when ${body.avatarUrl !== undefined} then ${body.avatarUrl ?? null}::text else avatar_url end
        where id = ${actor.userId}::uuid
        returning ${PROFILE_COLUMNS}`.execute(tx);
      if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
      return r.rows[0];
    });
  }
}
