import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CommentDTO,
  CommentDTOSchema,
  type CreateCommentRequest,
  CreateCommentRequestSchema,
  type UpdateCommentRequest,
  UpdateCommentRequestSchema,
} from '@wb/types';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { TenantFrom } from '../tenant/tenant.decorators';
import { tenantContext } from '../tenant/tenant.guard';
import { requireUserActor } from '../tenant/tenant.service';
import { CommentsService } from './comments.service';

const CommentListQuerySchema = z.strictObject({ kind: z.enum(['comment', 'note']).optional() });
type CommentListQuery = z.infer<typeof CommentListQuerySchema>;

/** 02-interfaces.md §3 CollabModule: comments and internal notes on a row. */
@Controller('v1')
export class CommentsController {
  constructor(private readonly comments: CommentsService) {}

  /** POST /v1/tables/:id/rows/:rowId/comments: `t:comment` → CommentDTO; `empty_body`, `too_long`, `not_active_member` */
  @Post('tables/:id/rows/:rowId/comments')
  @Contract({ body: CreateCommentRequestSchema, response: CommentDTOSchema, status: 201 })
  @TenantFrom('table', 'id')
  create(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Body(new ZodValidationPipe(CreateCommentRequestSchema)) body: CreateCommentRequest,
  ): Promise<CommentDTO> {
    requireUserActor();
    return this.comments.create(tenantContext(), tableId, rowId.toLowerCase(), body);
  }

  /** PATCH /v1/comments/:id: author + `t:comment` → CommentDTO; `not_author`, `empty_body`, `too_long`, `not_active_member` */
  @Patch('comments/:id')
  @Contract({ body: UpdateCommentRequestSchema, response: CommentDTOSchema })
  @TenantFrom('comment', 'id')
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateCommentRequestSchema)) body: UpdateCommentRequest): Promise<CommentDTO> {
    requireUserActor();
    return this.comments.update(tenantContext(), id, body);
  }

  /** DELETE /v1/comments/:id: author or owner/admin → 204; `not_author` */
  @Delete('comments/:id')
  @HttpCode(204)
  @Contract({ response: null, status: 204 })
  @TenantFrom('comment', 'id')
  async remove(@Param('id') id: string): Promise<void> {
    requireUserActor();
    await this.comments.remove(tenantContext(), id);
  }

  /** GET /v1/tables/:id/rows/:rowId/comments?kind: `t:view` → CommentDTO[], newest first */
  @Get('tables/:id/rows/:rowId/comments')
  @Contract({ query: CommentListQuerySchema, response: z.array(CommentDTOSchema) })
  @TenantFrom('table', 'id')
  list(
    @Param('id') tableId: string,
    @Param('rowId') rowId: string,
    @Query(new ZodValidationPipe(CommentListQuerySchema)) q: CommentListQuery,
  ): Promise<CommentDTO[]> {
    requireUserActor();
    return this.comments.list(tenantContext(), tableId, rowId.toLowerCase(), q.kind);
  }
}
