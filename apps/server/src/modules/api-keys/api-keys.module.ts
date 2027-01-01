import { Module } from '@nestjs/common';
import { SecretsModule } from '../../common/secrets/secrets.module';
import { AuthModule } from '../auth/auth.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { ApiKeysController } from './api-keys.controller';
import { ApiKeysService } from './api-keys.service';

/** (FF4) Admin endpoints of per-client API keys. The key check itself (`ApiKeyAuthService`) lives in AuthModule, next to JwtGuard. */
@Module({ imports: [AuthModule, WorkspaceModule, SecretsModule], controllers: [ApiKeysController], providers: [ApiKeysService] })
export class ApiKeysModule {}
