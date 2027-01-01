import { MoveError } from './errors';
import type { Query } from './export';
import { verifyKeys } from './import';

const WS = '01a1fcdd-0000-7000-8000-000000000001';
const row = (version: number, extra: Record<string, unknown> = {}) => ({ workspace_id: WS, version, kek_name: 'local:v1', wrapped: 'AAAA', ...extra });
const back = (rows: Record<string, unknown>[]): Query => ({ query: async () => ({ rows: rows.map((r) => ({ r: JSON.stringify(r) })) }) }) as unknown as Query;
const failure = async (p: Promise<void>): Promise<MoveError | undefined> => p.then(() => undefined, (e: MoveError) => e);

describe('[tenancy] verifyKeys (WXI-I6): the key rows read back are the rows of the file', () => {
  it('passes on the same rows, whatever order the file lists them in', async () => {
    await expect(verifyKeys(back([row(1), row(2)]), WS, [row(2), row(1)])).resolves.toBeUndefined();
  });
  it('fails on a row that is missing, naming the table and two counts', async () => {
    const e = await failure(verifyKeys(back([row(1)]), WS, [row(1), row(2)]));
    expect(e?.code).toBe('verify_failed');
    expect(e?.message).toContain('private.workspace_keys: 1 rows on the target, 2 expected');
  });
  it('fails on a changed byte (the same count, another checksum) without printing a value', async () => {
    const e = await failure(verifyKeys(back([row(1, { wrapped: 'BBBB' })]), WS, [row(1)]));
    expect(e?.code).toBe('verify_failed');
    expect(e?.message).not.toContain('BBBB');
  });
  it('fails on a row the file does not have', async () => {
    expect((await failure(verifyKeys(back([row(1), row(2)]), WS, [row(1)])))?.code).toBe('verify_failed');
  });
});
