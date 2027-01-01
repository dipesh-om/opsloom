import { registerTx } from '../db/metadata-cache';
import { assertTxWorkspace, TxWorkspaceMismatchError } from './assert-tx-workspace';

const ctx = (workspaceId: string) => ({ workspaceId }) as never;

describe('[platform] assertTxWorkspace', () => {
  it('passes when the transaction was opened for the context workspace', () => {
    const tx = {};
    registerTx(tx, { workspaceId: 'ws-a' });
    expect(() => assertTxWorkspace(tx as never, ctx('ws-a'))).not.toThrow();
  });
  it('compares workspace ids case-insensitively', () => {
    const tx = {};
    registerTx(tx, { workspaceId: 'aaaa-bbbb' });
    expect(() => assertTxWorkspace(tx as never, ctx('AAAA-BBBB'))).not.toThrow();
  });
  it('throws a typed internal error for another workspace, without naming it', () => {
    const tx = {};
    registerTx(tx, { workspaceId: 'ws-a' });
    let err: unknown;
    try {
      assertTxWorkspace(tx as never, ctx('ws-b'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxWorkspaceMismatchError);
    expect(err).toMatchObject({ code: 'internal' });
    expect(String((err as Error).message)).not.toMatch(/ws-[ab]/);
  });
  it('throws for a transaction the database service never registered', () => {
    expect(() => assertTxWorkspace({} as never, ctx('ws-a'))).toThrow(TxWorkspaceMismatchError);
  });
});
