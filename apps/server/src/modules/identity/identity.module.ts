import { Global, Module } from '@nestjs/common';
import { CHANNEL_SENDER_PROVIDER } from '../integrations/channels/sender.port';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';
import { LoginBrandingController } from './login-branding.controller';
import { LoginBrandingLimiter } from './login-branding.limiter';
import { SecurityController } from './security.controller';
import { SecurityService } from './security.service';

/**
 * Better Auth inside NestJS (Supabase reduction A2, spec 9). Global so `InviteMailer` (and A3's `JwtGuard`) can inject
 * `IdentityService`. Better Auth is the only sign-in.
 */
@Global()
@Module({ controllers: [IdentityController, LoginBrandingController, SecurityController], providers: [IdentityService, SecurityService, LoginBrandingLimiter, CHANNEL_SENDER_PROVIDER], exports: [IdentityService] })
export class IdentityModule {}
