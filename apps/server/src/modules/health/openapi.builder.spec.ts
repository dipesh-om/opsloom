import { AuditQuerySchema, CreateWorkspaceRequestSchema, CreateInvitationResultDTOSchema, MeDTOSchema, WorkspaceSummaryDTOSchema } from '@wb/types';
import { z } from 'zod';
import type { ContractSpec } from '../../common/contract';
import { buildOpenApi, type DiscoveredRoute } from './openapi.builder';

function route(method: string, path: string, contract: ContractSpec | null, flags: Partial<DiscoveredRoute> = {}): DiscoveredRoute {
  return { method, path, contract, isPublic: false, isInternal: false, handler: `Test.${method}${path}`, ...flags };
}

const SERVER = 'http://127.0.0.1:3003';

describe('[platform] OpenAPI builder', () => {
  test('document header, servers and bearer security scheme', () => {
    const doc = buildOpenApi([], { serverUrl: SERVER });
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.title).toBe('workflow-builder platform');
    expect(doc.servers).toEqual([{ url: SERVER }]);
    expect(doc.components.securitySchemes.bearer).toEqual({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
  });

  test('uses the @wb/types export name for components and $refs', () => {
    const doc = buildOpenApi([route('GET', '/v1/workspaces/:ws/me', { response: MeDTOSchema })], { serverUrl: SERVER });
    expect(doc.paths['/v1/workspaces/{ws}/me'].get.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/MeDTO' });
    expect(doc.components.schemas.MeDTO.properties.permissions.type).toBe('array');
    expect(doc.components.schemas.MeDTO.$schema).toBeUndefined();
  });

  test('path segments become required string path parameters', () => {
    const doc = buildOpenApi([route('GET', '/v1/workspaces/:ws/me', { response: MeDTOSchema })], { serverUrl: SERVER });
    expect(doc.paths['/v1/workspaces/{ws}/me'].get.parameters).toEqual([{ name: 'ws', in: 'path', required: true, schema: { type: 'string' } }]);
  });

  test('nested named schemas are referenced, unnamed ones inlined, unused ones left out', () => {
    const inline = z.object({ items: z.array(WorkspaceSummaryDTOSchema), total: z.number() });
    const doc = buildOpenApi(
      [route('GET', '/v1/a', { response: CreateInvitationResultDTOSchema }), route('GET', '/v1/b', { response: inline })],
      { serverUrl: SERVER },
    );
    expect(doc.components.schemas.CreateInvitationResultDTO.properties.invitation).toEqual({ $ref: '#/components/schemas/InvitationDTO' });
    expect(doc.components.schemas.InvitationDTO).toBeDefined();
    const b = doc.paths['/v1/b'].get.responses['200'].content['application/json'].schema;
    expect(b.type).toBe('object');
    expect(b.properties.items.items).toEqual({ $ref: '#/components/schemas/WorkspaceSummaryDTO' });
    expect(doc.components.schemas.MeDTO).toBeUndefined();
  });

  test('public routes have no security; others require bearer', () => {
    const doc = buildOpenApi(
      [route('GET', '/health', { response: null }, { isPublic: true }), route('GET', '/v1/workspaces', { response: z.array(WorkspaceSummaryDTOSchema) })],
      { serverUrl: SERVER },
    );
    expect(doc.paths['/health'].get.security).toEqual([]);
    expect(doc.paths['/v1/workspaces'].get.security).toEqual([{ bearer: [] }]);
  });

  test('every operation has a default ErrorEnvelope response', () => {
    const doc = buildOpenApi(
      [route('GET', '/v1/workspaces', { response: z.array(WorkspaceSummaryDTOSchema) }), route('DELETE', '/v1/x/:id', { response: null, status: 204 })],
      { serverUrl: SERVER },
    );
    for (const op of [doc.paths['/v1/workspaces'].get, doc.paths['/v1/x/{id}'].delete]) {
      expect(op.responses.default.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/ErrorEnvelope' });
    }
    expect(doc.components.schemas.ErrorEnvelope.properties.code.enum).toContain('not_found');
  });

  test('request bodies use input schemas and status overrides the success code', () => {
    const doc = buildOpenApi([route('POST', '/v1/workspaces', { body: CreateWorkspaceRequestSchema, response: WorkspaceSummaryDTOSchema, status: 201 })], { serverUrl: SERVER });
    const op = doc.paths['/v1/workspaces'].post;
    expect(op.requestBody).toEqual({ required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateWorkspaceRequest' } } } });
    expect(Object.keys(op.responses).sort()).toEqual(['201', 'default']);
    expect(op.responses['201'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/WorkspaceSummaryDTO' });
  });

  test('null response means no content', () => {
    const doc = buildOpenApi([route('DELETE', '/v1/x/:id', { response: null, status: 204 })], { serverUrl: SERVER });
    expect(doc.paths['/v1/x/{id}'].delete.responses['204']).toEqual({ description: 'No Content' });
  });

  test('query objects become query parameters (input shape, optional unless required)', () => {
    const doc = buildOpenApi([route('GET', '/v1/workspaces/:ws/audit', { query: AuditQuerySchema, response: null })], { serverUrl: SERVER });
    const params = doc.paths['/v1/workspaces/{ws}/audit'].get.parameters ?? [];
    expect(params.find((p) => p.name === 'limit')).toEqual({
      name: 'limit',
      in: 'query',
      required: false,
      schema: expect.objectContaining({ type: 'integer', minimum: 1, maximum: 200 }),
    });
    expect(params.filter((p) => p.in === 'path').map((p) => p.name)).toEqual(['ws']);
  });

  test('a params schema documents path parameters', () => {
    const doc = buildOpenApi([route('GET', '/v1/t/:tableId', { params: z.object({ tableId: z.uuid() }), response: null })], { serverUrl: SERVER });
    const [p] = doc.paths['/v1/t/{tableId}'].get.parameters ?? [];
    expect(p).toMatchObject({ name: 'tableId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
  });

  test('input and output shapes that differ get separate components', () => {
    const doc = buildOpenApi(
      [route('POST', '/v1/a', { body: MeDTOSchema, response: MeDTOSchema })],
      { serverUrl: SERVER },
    );
    const op = doc.paths['/v1/a'].post;
    expect(op.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/MeDTO' });
    expect(op.requestBody?.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/MeDTOInput' });
    expect(doc.components.schemas.MeDTO.additionalProperties).toBe(false);
    expect(doc.components.schemas.MeDTOInput.additionalProperties).toBeUndefined();
  });

  test('(Rev 7 H6) @Idempotent routes document the optional Idempotency-Key header', () => {
    const doc = buildOpenApi(
      [route('POST', '/v1/tables/:id/rows', { response: MeDTOSchema, status: 201 }, { idempotent: 'rows.create' }), route('GET', '/v1/tables/:id/rows', { response: MeDTOSchema })],
      { serverUrl: SERVER },
    );
    const post = doc.paths['/v1/tables/{id}/rows'].post;
    expect(post.parameters).toContainEqual(
      expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{8,128}$' } }),
    );
    expect(post['x-wb-idempotent']).toBe('rows.create');
    const get = doc.paths['/v1/tables/{id}/rows'].get;
    expect(get.parameters?.some((p) => p.in === 'header')).toBe(false);
    expect(get['x-wb-idempotent']).toBeUndefined();
  });

  test('internal routes and routes without a contract are left out; methods share a path item', () => {
    const doc = buildOpenApi(
      [
        route('GET', '/v1/workspaces', { response: z.array(WorkspaceSummaryDTOSchema) }),
        route('POST', '/v1/workspaces', { body: CreateWorkspaceRequestSchema, response: WorkspaceSummaryDTOSchema }),
        route('POST', '/v1/internal/x', { response: null }, { isInternal: true }),
        route('GET', '/v1/nocontract', null),
      ],
      { serverUrl: SERVER },
    );
    expect(Object.keys(doc.paths)).toEqual(['/v1/workspaces']);
    expect(Object.keys(doc.paths['/v1/workspaces']).sort()).toEqual(['get', 'post']);
    expect(doc.paths['/v1/workspaces'].get.operationId).toBe('Test.GET/v1/workspaces');
  });
});
