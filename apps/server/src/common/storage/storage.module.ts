import { Module } from '@nestjs/common';
import { LocalStorageController } from './local-storage.controller';
import { StorageService } from './storage.service';

/**
 * Provides `StorageService` (needs the global `EnvModule`). Imported by the rows, attachments and Inflow modules.
 * Also hosts the token-authorized `/v1/storage/local/*` routes of the local-disk backend (404 under the GCS backend).
 */
@Module({ controllers: [LocalStorageController], providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
