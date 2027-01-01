import { Controller, Get } from '@nestjs/common';
import type { PermissionInfoDTO } from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { PermissionInfoDTOSchema } from '@wb/types';
import { sql } from 'kysely';
import { getRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { requireUserActor } from '../tenant/tenant.service';

@Controller('v1/permissions')
export class PermissionsController {
  constructor(private readonly db: DbService) {}

  /** GET /v1/permissions: signed in → PermissionInfoDTO[] (the global catalog, in catalog order). */
  @Get()
  @Contract({ response: z.array(PermissionInfoDTOSchema) })
  list(): Promise<PermissionInfoDTO[]> {
    return this.db.withUser(requireUserActor(), getRequestContext().requestId, async (tx) => {
      const r = await sql<PermissionInfoDTO>`
        select key, label, description, group_key as "group"
        from public.permission_catalog
        order by position, key`.execute(tx);
      return r.rows;
    });
  }
}
