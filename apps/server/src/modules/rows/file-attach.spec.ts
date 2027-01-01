import { FILE_LIMITS } from '@wb/types';
import { RATE_LIMIT_KEY, type RouteRateLimit } from '../../common/rate-limit';
import { attachProblem } from './file-attach';
import { RowsController } from './rows.controller';

describe('[rows] attachProblem (CE-M5b)', () => {
  test('an allowed type within the cap has no problem for a file cell', () => {
    expect(attachProblem({ size: 5, mime: 'text/plain' }, 'a.txt', 'file')).toBeNull();
    expect(attachProblem({ size: FILE_LIMITS.maxBytes, mime: 'application/pdf' }, 'a.pdf', 'file')).toBeNull();
  });
  test('over the size cap is file_too_large (as upload-url), a blocked type or long name is mime_not_allowed', () => {
    expect(attachProblem({ size: FILE_LIMITS.maxBytes + 1, mime: 'text/plain' }, 'a.txt', 'file')).toBe('file_too_large');
    expect(attachProblem({ size: 5, mime: 'text/html' }, 'a.html', 'file')).toBe('mime_not_allowed');
    expect(attachProblem({ size: 5, mime: 'text/plain' }, 'x'.repeat(FILE_LIMITS.maxName + 1), 'file')).toBe('mime_not_allowed');
  });
  test('a photo checklist takes photos only', () => {
    expect(attachProblem({ size: 5, mime: 'image/png' }, 'a.png', 'photo_checklist')).toBeNull();
    expect(attachProblem({ size: 5, mime: 'text/plain' }, 'a.txt', 'photo_checklist')).toBe('mime_not_allowed');
  });
});

describe('[rows] the attach route is rate limited (each call can copy up to 25 MB)', () => {
  test('a per-workspace bucket of its own', () => {
    const meta = Reflect.getMetadata(RATE_LIMIT_KEY, RowsController.prototype.attachFile) as RouteRateLimit | undefined;
    expect(meta).toMatchObject({ bucket: 'file-attach' });
    expect(meta?.perCaller).toBeUndefined();
    expect(meta!.capacity).toBeLessThanOrEqual(60);
  });
});
