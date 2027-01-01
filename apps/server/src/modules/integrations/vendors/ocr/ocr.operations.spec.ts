import { NativeOperationRegistry } from '../../payments/native-operations';
import { SEEDED } from '../vendor-install.service';
import { OcrOperations } from './ocr.operations';

const reg = new NativeOperationRegistry();
new OcrOperations(reg, {} as never).onModuleInit();
const op = reg.get('ocr', 'extract_odometer')!;
const res = (status: number, body: unknown) => ({ kind: 'response' as const, result: { status, headers: {}, text: typeof body === 'string' ? body : JSON.stringify(body), url: '' } });
const ctx = { context: 'form_action' } as never;
const finish = (r: ReturnType<typeof res>) => op.finish({} as never, ctx, {}, r);

describe('[integrations] ocr.extract_odometer', () => {
  test('is registered, read-only like its seeded row, and the seeded path is the one perform posts to', () => {
    const seeded = SEEDED.ocr.find((o) => o.key === 'extract_odometer')!;
    expect(op.readOnly).toBe(seeded.readOnly);
    expect(seeded).toMatchObject({ method: 'POST', path: '/api/odometer/extract' });
  });

  test('the ledger keeps only the km hint and that a photo was sent, never the path', () => {
    expect(op.ledgerInputs!({ image: [{ path: 'ws/t/r/obj-a.jpg' }], lastKnownKm: 10 })).toEqual({ lastKnownKm: 10, hasImage: true });
    expect(op.ledgerInputs!({ image: 'x', lastKnownKm: 'abc' })).toEqual({ lastKnownKm: null, hasImage: true });
  });

  test('a good answer passes through; a missing reading is always flagged for review', async () => {
    expect(await finish(res(200, { odometer_km: 123, confidence: 0.9, needsReview: false }))).toMatchObject({ ok: true, output: { odometer_km: 123, confidence: 0.9, needsReview: false } });
    expect(await finish(res(200, { odometer_km: null, confidence: 0.1, needsReview: false }))).toMatchObject({ ok: true, output: { odometer_km: null, needsReview: true } });
  });

  test.each([
    ['not JSON', 'oops'],
    ['a negative reading', { odometer_km: -1, confidence: 0.9, needsReview: false }],
    ['a fractional reading', { odometer_km: 1.5, confidence: 0.9, needsReview: false }],
    ['a confidence above 1', { odometer_km: 1, confidence: 7, needsReview: false }],
    ['a missing field', { odometer_km: 1, confidence: 0.9 }],
  ])('refuses %s without echoing it', async (_n, body) => {
    const out = await finish(res(200, body));
    expect(out).toMatchObject({ ok: false, responseClass: 'permanent' });
    expect(JSON.stringify(out)).not.toContain('oops');
  });

  test('a service error never echoes its text; 5xx and 429 are retryable, 4xx permanent', async () => {
    expect(await finish(res(503, 'secret detail'))).toMatchObject({ ok: false, error: 'The odometer service answered 503', responseClass: 'retryable' });
    expect(await finish(res(429, {}))).toMatchObject({ responseClass: 'retryable' });
    expect(await finish(res(401, 'secret detail'))).toMatchObject({ ok: false, responseClass: 'permanent' });
  });

  test('prepare refuses unknown inputs, a bad km, and anything but exactly one photo before touching the database', async () => {
    const tx = { selectFrom: () => { throw new Error('db touched'); } } as never;
    const c = { tenant: { workspaceId: 'w' }, rowRef: undefined } as never;
    for (const input of [{ image: [], }, { image: [{ path: 'a' }, { path: 'b' }] }, { image: [{ path: 'a' }], url: 'x' }, { image: [{ path: 'a' }], lastKnownKm: -1 }, { image: [{ path: 'a' }], lastKnownKm: 1.5 }, {}]) {
      await expect(op.prepare(tx, c, input)).rejects.toMatchObject({ code: expect.stringMatching(/type_mismatch/) });
    }
  });
});
