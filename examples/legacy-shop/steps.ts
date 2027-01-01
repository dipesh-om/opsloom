import { defineStep, type Check, type Row, type Step } from '@wb/migrate-kit';

// The three steps of the legacy-shop example: customers, then orders (each order is put into the workflow state its legacy status names),
// then the status history. Each step sends only what the target tables hold; a legacy row that disappears is marked `legacy_deleted`.

export interface ShopStepOptions {
  /** the order workflow of the target; its state keys are the legacy statuses */
  workflowId: string;
  /** the author's own measures for the checks: live legacy rows and live (not `legacy_deleted`) target rows of a step */
  counts: { legacy: (table: string) => Promise<number>; target: (table: string) => Promise<number> };
}

// a step is typed by its own row shape; the runner holds them as plain `Step`s
const asStep = (s: Step<Row, Record<string, unknown>>): Step => s as unknown as Step;
const iso = (v: unknown): string => new Date(String(v)).toISOString();

export function buildSteps(o: ShopStepOptions): Step[] {
  const countCheck = (table: string): Check => ({ id: `${table}_count`, kind: 'count', stop: true, expected: () => o.counts.legacy(table), actual: () => o.counts.target(table) });
  const deleted = { legacy_deleted: true };
  return [
    asStep(defineStep<Row, Record<string, unknown>>({
      id: 'customers',
      source: { source: 'legacy', sql: 'customers' },
      query: { table: 'customers', columns: ['id', 'name', 'email', 'updated_at'], id: 'id', updatedAt: 'updated_at' },
      transform: (r) => ({ rows: [{ name: r.name, email: r.email }] }),
      target: { table: 'customers', legacyKey: 'id', deleted },
      checks: [countCheck('customers')],
    })),
    asStep(defineStep<Row, Record<string, unknown>>({
      id: 'orders',
      dependsOn: ['customers'],
      source: { source: 'legacy', sql: 'orders' },
      query: { table: 'orders', columns: ['id', 'customer_id', 'total_cents', 'status', 'placed_at', 'updated_at'], id: 'id', updatedAt: 'updated_at' },
      transform: (r) => ({ rows: [{ ref: `ORD-${String(r.id)}`, total: Number(r.total_cents) / 100, customer_ref: `Customer ${String(r.customer_id)}` }] }),
      target: { table: 'orders', legacyKey: 'id', deleted, run: (r) => ({ workflowId: o.workflowId, stateKey: String(r.status), startedAt: iso(r.placed_at) }) },
      checks: [countCheck('orders')],
    })),
    asStep(defineStep<Row, Record<string, unknown>>({
      id: 'history',
      dependsOn: ['orders'],
      source: { source: 'legacy', sql: 'order_status_history' },
      query: { table: 'order_status_history', columns: ['id', 'order_id', 'status', 'updated_at'], id: 'id', updatedAt: 'updated_at' },
      transform: (r) => ({ rows: [{ order_ref: `ORD-${String(r.order_id)}`, status: r.status }] }),
      target: { table: 'order_status_history', legacyKey: 'id', deleted },
      checks: [countCheck('order_status_history')],
    })),
  ];
}
