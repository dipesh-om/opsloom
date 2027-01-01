import type { LedgerStatementLineDTO } from '@wb/types';
import { csvLine, csvText } from '../rows/query/csv';

// CSV cells of a ledger statement export. Text goes through the formula-injection guard (`csvText`); an amount that is a
// plain integer (negative too) stays a number, anything else is guarded like text. The account key and label are not in the file.

const INTEGER = /^-?\d+$/;
const amount = (v: string): string => (INTEGER.test(v) ? v : csvText(v));

export function statementCsvHeader(): string {
  return csvLine(['Seq', 'Effective at', 'Kind', 'Entry', 'Bucket', 'Currency', 'Amount (minor)', 'Running (minor)', 'Tag']);
}

export function statementCsvLine(l: LedgerStatementLineDTO): string {
  return csvLine([amount(l.seq), csvText(l.effectiveAt), csvText(l.kind), csvText(l.entryId), csvText(l.bucket), csvText(l.currency), amount(l.amountMinor), amount(l.runningMinor), csvText(l.tag ?? '')]);
}

/** With a period start the first running value is opening + amount, so each bucket gets a row that shows the opening: kind `opening balance`, dated `from`, no seq, entry or amount, the opening in Running. */
export function statementCsvOpeningLine(b: { bucket: string; currency: string; openingMinor: string }, from: string): string {
  return csvLine(['', csvText(from), 'opening balance', '', csvText(b.bucket), csvText(b.currency), '', amount(b.openingMinor), '']);
}

/** `ledger-statement-<YYYYMMDD>.csv`: no account key or label, which can identify a person. */
export function statementCsvFilename(now: Date): string {
  return `ledger-statement-${now.toISOString().slice(0, 10).replaceAll('-', '')}.csv`;
}
