import { Module } from '@nestjs/common';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { API_KEY_AUTH_OPTIONS, API_KEY_STORE, ApiKeyAuthService } from '../api-keys/api-key-auth.service';
import { DbApiKeyStore } from '../api-keys/api-key.store';
import { AccessTokenVerifier } from './access-token.verifier';
import { InternalTokenService } from './internal-token.service';
import { JwtGuard } from './jwt.guard';

/** JwtGuard (registered globally by AppModule, before TenantGuard) `AccessTokenVerifier` (`verifyAccessToken`, shared with the realtime gateway) (N) InternalTokenService for `x-wb-internal`, and (FF4) ApiKeyAuthService for `Authorization: Bearer wb_…` keys. */
@Module({
  imports: [SecretsModule],
  providers: [AccessTokenVerifier, JwtGuard, InternalTokenService, ApiKeyAuthService, { provide: API_KEY_STORE, useClass: DbApiKeyStore }, { provide: API_KEY_AUTH_OPTIONS, useValue: {} /* defaults; registered so integration specs can override the limits */ }],
  exports: [AccessTokenVerifier, JwtGuard, InternalTokenService, ApiKeyAuthService],
})
export class AuthModule {}
