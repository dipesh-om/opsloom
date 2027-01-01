import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { runWithRequestContext, SYSTEM_ACTOR } from '../../../common/request-context';
import { QueryController } from './query.controller';
import { QueryService } from './query.service';

// [query] A row-id list of a few hundred uuids does not fit a GET query string (Node refuses the request header with 431
// above ~16 KB), so the list, facets, group-counts and export reads also exist as POST `…/query` with the same
// parameters in the body. The handlers are the GET ones: same validation, same service call (access scoping is the service's).
const ids = (n: number): string[] => Array.from({ length: n }, () => randomUUID());
const TABLE = randomUUID();
const COLUMN = randomUUID();

async function appWith(service: Record<string, jest.Mock>): Promise<INestApplication> {
  const mod = await Test.createTestingModule({ controllers: [QueryController], providers: [{ provide: QueryService, useValue: service }] }).compile();
  const app = mod.createNestApplication();
  // what TenantGuard leaves in the request context
  app.use((_req: unknown, _res: unknown, next: () => void) => runWithRequestContext({ requestId: 'r', actor: SYSTEM_ACTOR, workspaceId: randomUUID() }, next));
  await app.init();
  return app;
}

describe('[query] row ids beyond the GET header size', () => {
  let app: INestApplication;
  const list = jest.fn();
  const facets = jest.fn();
  beforeAll(async () => {
    list.mockResolvedValue({ rows: [], nextCursor: null, total: 0, totalIsEstimate: false });
    facets.mockResolvedValue({ values: [] });
    app = await appWith({ listForRequest: list, facetsForRequest: facets });
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  test('a GET with 600 ids is refused by the server before any handler runs (431): the reason for the POST routes', async () => {
    const res = await request(app.getHttpServer()).get(`/v1/tables/${TABLE}/rows`).query({ rowIds: ids(600).join(',') });
    expect(res.status).toBe(431);
    expect(list).not.toHaveBeenCalled();
  });

  test('POST rows/query passes all 600 ids to the same service call as the GET list', async () => {
    const rowIds = ids(600).join(',');
    const res = await request(app.getHttpServer()).post(`/v1/tables/${TABLE}/rows/query`).send({ limit: '100', rowIds });
    expect(res.status).toBe(200);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![1]).toBe(TABLE);
    expect(list.mock.calls[0]![2]).toEqual({ limit: '100', rowIds });
  });

  test('POST facets/group-counts take the same body (600 ids, nothing dropped)', async () => {
    const rowIds = ids(600).join(',');
    for (const [path, mode] of [['facets', 'facets'], ['group-counts', 'groups']] as const) {
      facets.mockClear();
      const res = await request(app.getHttpServer()).post(`/v1/tables/${TABLE}/${path}/${COLUMN}/query`).send({ rowIds });
      expect(res.status).toBe(200);
      expect(facets.mock.calls[0]!.slice(1, 5)).toEqual([TABLE, COLUMN, { rowIds }, mode]);
    }
  });

  test('a body key the GET schema does not know is refused like a GET query key', async () => {
    const res = await request(app.getHttpServer()).post(`/v1/tables/${TABLE}/rows/query`).send({ rowIds: ids(2).join(','), nope: '1' });
    expect(res.status).toBeGreaterThanOrEqual(400); // (the app's exception filter, not installed here, maps validation_failed to 400)
    expect(list).not.toHaveBeenCalled();
  });
});
