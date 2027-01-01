import { Controller, Get } from '@nestjs/common';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { Public } from '../../common/decorators';
import { OpenApiBuilder, type OpenApiDocument } from './openapi.builder';

const OpenApiDocumentResponse = z.looseObject({ openapi: z.literal('3.1.0'), paths: z.record(z.string(), z.unknown()) });

@Controller('v1')
@Public()
export class OpenApiController {
  constructor(private readonly builder: OpenApiBuilder) {}

  /** GET /v1/openapi.json (public, N): the OpenAPI 3.1 document built once at bootstrap. */
  @Get('openapi.json')
  @Contract({ response: OpenApiDocumentResponse })
  openapi(): OpenApiDocument {
    return this.builder.document;
  }
}
