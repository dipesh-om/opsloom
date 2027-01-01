// TEST ONLY. A stand-in `CalcSource` (Track R Task 28) holding calc specs in memory, keyed by table id, until Task 45
// gives columns and tables a `calc` and `checks` of their own. Never imported by production code.
import type { CalcSpec, ColumnType, RowCheck } from '@wb/types';
import type { CalcColumn, CalcSource } from '../calc-source.port';

export class StandinCalcSource implements CalcSource {
  readonly #cols = new Map<string, CalcColumn[]>();
  readonly #checks = new Map<string, RowCheck[]>();

  setColumn(tableId: string, key: string, calc: CalcSpec, type: ColumnType = 'number'): this {
    const rest = (this.#cols.get(tableId) ?? []).filter((c) => c.key !== key);
    this.#cols.set(tableId, [...rest, { key, calc, type }]);
    return this;
  }
  setChecks(tableId: string, checks: RowCheck[]): this {
    this.#checks.set(tableId, checks);
    return this;
  }
  clear(): void {
    this.#cols.clear();
    this.#checks.clear();
  }
  async calcColumns(_tx: unknown, tableId: string): Promise<CalcColumn[]> {
    return this.#cols.get(tableId) ?? [];
  }
  async rowChecks(_tx: unknown, tableId: string): Promise<RowCheck[]> {
    return this.#checks.get(tableId) ?? [];
  }
  async columnFor(_tx: unknown, tableId: string, key: string): Promise<CalcColumn | null> {
    return (this.#cols.get(tableId) ?? []).find((c) => c.key === key) ?? null;
  }
}
