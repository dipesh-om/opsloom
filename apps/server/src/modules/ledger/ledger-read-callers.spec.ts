import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// PAY-GAP-8b: forms and reports read no ledger balances today. If a caller outside the ledger module ever needs the read service,
// it must route through `visibleAccounts` and this guard (and the owned-reader tests for that caller) must be updated with it.

const SRC = join(__dirname, '..', '..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });

describe('[platform] ledger read callers', () => {
  test('no code outside the ledger module uses the ledger read service, and the module does not export it', () => {
    const outside = files(SRC).filter((f) => !f.includes(`${join('modules', 'ledger')}`) && readFileSync(f, 'utf8').includes('LedgerReadService'));
    expect(outside).toEqual([]);
    const mod = readFileSync(join(SRC, 'modules', 'ledger', 'ledger.module.ts'), 'utf8');
    expect(/exports:\s*\[[^\]]*LedgerReadService/.test(mod)).toBe(false);
  });
});
