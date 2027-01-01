import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type AttachmentDTO,
  AttachmentDTOSchema,
  type AttachmentUploadUrlRequest,
  AttachmentUploadUrlRequestSchema,
  type RegisterAttachmentRequest,
  RegisterAttachmentRequestSchema,
  type SignedUploadDTO,
  SignedUploadDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { RateLimit } from '../../common/rate-limit';
import { UPLOAD_LINK_CAP } from '../../common/storage/storage-common';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { AttachmentsService } from './attachments.service';

const DownloadUrlSchema = z.object({ url: z.string(), expiresAt: z.string() });

/** 02-interfaces.md §3 CollabModule: row attachments (service-only downloads). */
@Controller('v1')
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  /** POST /v1/tables/:id/rows/:rowId/attachments/upload-url: `t:edit` → SignedUploadDTO; `file_too_large`, `mime_not_allowed`, `rate_limited` (the per-person upload-link cap, `UPLOAD_LINK_CAP`) */
  @Post('tables/:id/rows/:rowId/attachments/upload-url')
  @RateLimit('upload-link', UPLOAD_LINK_CAP) // a per-person cap shared with the other two issuers (#969)
  @Contract({ body: AttachmentUploadUrlRequestSchema, response: SignedUploadDTOSchema, status: 201 })
  @TenantFrom('table', 'id')
  uploadUrl(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Body(new ZodValidationPipe(AttachmentUploadUrlRequestSchema)) body: AttachmentUploadUrlRequest,
  ): Promise<SignedUploadDTO> {
    requireUserActor();
    return this.attachments.uploadUrl(tenantContext(), tableId, rowId.toLowerCase(), body);
  }

  /** POST /v1/tables/:id/rows/:rowId/attachments: `t:edit` → AttachmentDTO; `bad_path`, `not_uploaded`, `file_too_large`, `mime_not_allowed` */
  @Post('tables/:id/rows/:rowId/attachments')
  @Contract({ body: RegisterAttachmentRequestSchema, response: AttachmentDTOSchema, status: 201 })
  @TenantFrom('table', 'id')
  register(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Body(new ZodValidationPipe(RegisterAttachmentRequestSchema)) body: RegisterAttachmentRequest,
  ): Promise<AttachmentDTO> {
    requireUserActor();
    return this.attachments.register(tenantContext(), tableId, rowId.toLowerCase(), body);
  }

  /** GET /v1/attachments/:id/download-url: `t:view` on the row → `{url, expiresAt}` (60 s) */
  @Get('attachments/:id/download-url')
  @Contract({ response: DownloadUrlSchema })
  @TenantFrom('attachment', 'id')
  downloadUrl(@Param('id') id: string): Promise<{ url: string; expiresAt: string }> {
    requireUserActor();
    return this.attachments.downloadUrl(tenantContext(), id);
  }

  /** DELETE /v1/attachments/:id: uploader with `t:edit`, or owner/admin → 204; `not_uploader` */
  @Delete('attachments/:id')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  @TenantFrom('attachment', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    requireUserActor();
    await this.attachments.remove(tenantContext(), id);
  }
}
