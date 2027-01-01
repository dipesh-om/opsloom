import { Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  type RevokeOtherSessionsResult,
  RevokeOtherSessionsResultSchema,
  type SecurityEventDTO,
  SecurityEventDTOSchema,
  type SecurityStatusDTO,
  SecurityStatusDTOSchema,
  type UserSessionDTO,
  UserSessionDTOSchema,
} from '@wb/types';
import type { Request } from 'express';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { getRequestContext } from '../../common/request-context';
import { requireUserActor } from '../tenant/tenant.service';
import { SecurityService } from './security.service';

/** SP1-01: the signed-in user's own security surface (sessions, second-factor status, security trail). Per user, no workspace. */
@Controller('v1/me')
export class SecurityController {
  constructor(private readonly security: SecurityService) {}

  #caller(req: Request) {
    const actor = requireUserActor();
    const jwt = getRequestContext().jwt;
    return { userId: actor.userId!, aal: jwt?.aal ?? 'aal1', sid: jwt?.sid, ip: req.ip?.replace(/^::ffff:/i, '') ?? null, userAgent: req.headers['user-agent'] ?? null };
  }

  /** GET /v1/me/security → second-factor status of the caller and of this session. */
  @Get('security')
  @Contract({ response: SecurityStatusDTOSchema })
  status(@Req() req: Request): Promise<SecurityStatusDTO> {
    return this.security.status(this.#caller(req));
  }

  /** GET /v1/me/sessions → the caller's live sessions (no tokens), most recently used first. */
  @Get('sessions')
  @Contract({ response: z.array(UserSessionDTOSchema) })
  sessions(@Req() req: Request): Promise<UserSessionDTO[]> {
    return this.security.sessions(this.#caller(req));
  }

  /** POST /v1/me/sessions/revoke-others → every session but this one ends; `mfa_required` for an enrolled user on an aal1 session. */
  @Post('sessions/revoke-others')
  @HttpCode(200)
  @Contract({ response: RevokeOtherSessionsResultSchema })
  revokeOthers(@Req() req: Request): Promise<RevokeOtherSessionsResult> {
    return this.security.revokeOthers(this.#caller(req));
  }

  /** DELETE /v1/me/sessions/:id → 204; another user's session is a plain 404. Revoking this session signs this device out. */
  @Delete('sessions/:id')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  async revoke(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await this.security.revoke(this.#caller(req), id);
  }

  /** GET /v1/me/security-events → the last 50 events of the caller's second factor and sessions, newest first. */
  @Get('security-events')
  @Contract({ response: z.array(SecurityEventDTOSchema) })
  events(@Req() req: Request): Promise<SecurityEventDTO[]> {
    return this.security.events(this.#caller(req));
  }
}
