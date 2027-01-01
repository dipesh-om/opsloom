import { Controller, Get } from '@nestjs/common';
import { type PlatformMeDTO, PlatformMeDTOSchema } from '@wb/types';
import { Contract } from '../../common/contract';
import { platformContext } from './platform-context';
import { PlatformRoute } from './platform-route.decorator';

@Controller('v1/platform')
export class PlatformMeController {
  /**
   * GET /v1/platform/me: the one platform route open to every signed-in user. A non-member gets `role: null` and no
   * permissions (200), which is how the console tells "not staff" from "signed out". It confirms nothing else.
   */
  @Get('me')
  @Contract({ response: PlatformMeDTOSchema })
  @PlatformRoute('signed_in', { action: 'me' })
  me(): PlatformMeDTO {
    const p = platformContext();
    return { userId: p.userId, role: p.role, permissions: p.permissions, mfa: p.aal };
  }
}
