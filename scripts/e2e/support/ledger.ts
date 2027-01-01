// The pure parts of fixture cleanup (cleanup.ts does the I/O): ledger parsing, run vs stale scoping, and removal that
// carries on past a failing entry. Kept free of fs, Playwright and the platform client so node --test can cover them.
import { isStaleFixtureKey } from './fixture-keys.ts';

export interface LedgerLine {
  moduleId: string;
  moduleKey: string;
  tableIds: string[];
}

/** The ledger file of one run. */
export const ledgerName = (runId: string): string => `${runId}.jsonl`;

/** Parses a run's ledger. A malformed line (bad JSON or the wrong shape) is reported through `onBad` and skipped. */
export function parseLedger(text: string, onBad: (err: unknown, line: string) => void = () => {}): LedgerLine[] {
  const lines: LedgerLine[] = [];
  for (const raw of text.split('\n').filter((l) => l.trim() !== '')) {
    try {
      const l = JSON.parse(raw) as Partial<LedgerLine> | null;
      if (!l || typeof l.moduleId !== 'string' || !Array.isArray(l.tableIds)) throw new Error('not a ledger line');
      lines.push({ moduleId: l.moduleId, moduleKey: typeof l.moduleKey === 'string' ? l.moduleKey : '', tableIds: l.tableIds.filter((t): t is string => typeof t === 'string') });
    } catch (err) {
      onBad(err, raw);
    }
  }
  return lines;
}

/** Ledger files of earlier or other runs: every `.jsonl` except this run's own. */
export function otherRunLedgers(names: string[], runId: string): string[] {
  return names.filter((n) => n.endsWith('.jsonl') && n !== ledgerName(runId));
}

/** Splits a ledger into the lines older than the stale threshold (removable) and the rest (kept). */
export function partitionStale(lines: LedgerLine[], now: number): { stale: LedgerLine[]; kept: LedgerLine[] } {
  const stale: LedgerLine[] = [];
  const kept: LedgerLine[] = [];
  for (const l of lines) (isStaleFixtureKey(l.moduleKey, now) ? stale : kept).push(l);
  return { stale, kept };
}

/** Removes every line with `remove`; one that throws is reported through `onError` and the rest still run. */
export async function removeLines(
  lines: LedgerLine[],
  remove: (l: LedgerLine) => Promise<void>,
  onError: (l: LedgerLine, err: unknown) => void = () => {},
): Promise<void> {
  for (const l of lines) {
    try {
      await remove(l);
    } catch (err) {
      onError(l, err);
    }
  }
}
