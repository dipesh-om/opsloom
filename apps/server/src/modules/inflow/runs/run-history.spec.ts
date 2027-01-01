import type { InflowRunDetailDTO } from '@wb/types';
import { redactDetail } from './run-history.service';

const dto = (rowRef: string | null): InflowRunDetailDTO => ({ run: { id: 'r' } as never, errors: [{ id: 'e', runId: 'r', rowRef, reason: 'bad', sample: { secret: 'x' } }] });

describe('[inflow] run detail redaction', () => {
  test('nothing hidden: unchanged', () => {
    const d = dto('k1');
    expect(redactDetail(d, false, true)).toBe(d);
  });
  test('hidden columns: the sample goes; a visible key stays', () => {
    expect(redactDetail(dto('k1'), true, true).errors[0]).toMatchObject({ rowRef: 'k1', sample: null });
  });
  test('hidden key: only a line number survives', () => {
    expect(redactDetail(dto('k1'), true, false).errors[0]!.rowRef).toBeNull();
    expect(redactDetail(dto('{"line":4,"key":"k9"}'), true, false).errors[0]!.rowRef).toBe('{"line":4}');
  });
});
