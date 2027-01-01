import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { NativeInput, NativeOperation, NativeRequest } from '../../native-operation.port';
import { bad, is2xx, ok, only, parseJson, refuse, text, transportFailure } from '../../payments/operation-kit';
import { NativeOperationRegistry } from '../../payments/native-operations';

// CE-I3: the Uber Fleet pack. `search_fleet` (read), `assign_vehicle` and `unassign_vehicle` (write; the call's idempotency key is
// forwarded so a retry is the same assignment). The Bearer token comes from the connector's client-credentials flow, added by the
// guarded transport; this file never sees a credential. The vendor's own text is never echoed.

const PROVIDER = 'uber';
const ID_MAX = 64;
const PAGE_MAX = 10_000;
const SIZE_MAX = 500;

const Vehicle = z.object({ vehicle_id: z.string(), registration: z.string(), city: z.string(), assigned_driver_id: z.string().nullable() });
const Search = z.object({ items: z.array(Vehicle).max(SIZE_MAX), page: z.number().int().min(1), size: z.number().int().min(1), total: z.number().int().min(0) });
const Assigned = z.object({ ok: z.literal(true), ref: z.string().min(1).max(100) });

const whole = (key: string, v: unknown, path: string, max: number): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw bad(key, path, `must be a whole number from 1 to ${max}`);
  return v;
};

@Injectable()
export class UberOperations implements OnModuleInit {
  constructor(private readonly registry: NativeOperationRegistry) {}

  onModuleInit(): void {
    for (const op of this.operations()) this.registry.register(op);
  }

  operations(): NativeOperation[] {
    return [this.#search(), this.#fleet('assign_vehicle', '/fleet/assign'), this.#fleet('unassign_vehicle', '/fleet/unassign')];
  }

  #search(): NativeOperation {
    const key = 'search_fleet';
    return {
      provider: PROVIDER,
      key,
      readOnly: true,
      prepare: async (_tx, _ctx, raw: NativeInput) => {
        only(key, raw, ['q', 'city', 'page', 'size']);
        const q = text(key, raw.q, '/q', ID_MAX, false);
        const city = text(key, raw.city, '/city', ID_MAX, false);
        const page = whole(key, raw.page, '/page', PAGE_MAX);
        const size = whole(key, raw.size, '/size', SIZE_MAX);
        const query: Record<string, string> = {};
        if (q !== undefined) query.q = q;
        if (city !== undefined) query.city = city;
        if (page !== undefined) query.page = String(page);
        if (size !== undefined) query.size = String(size);
        return { state: { query } };
      },
      perform: async (st, http) => {
        const req: NativeRequest = { method: 'GET', path: '/fleet/search', query: (st as { query: Record<string, string> }).query };
        return { kind: 'response', result: await http.send(req) };
      },
      finish: async (_tx, ctx, _state, result) => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        if (!is2xx(res)) return refuse(`The fleet service answered ${res.status}`, res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent', res.status);
        const parsed = Search.safeParse(parseJson(res.text));
        if (!parsed.success) return refuse('The fleet service answered in a format this platform does not know', 'permanent', res.status);
        return ok(parsed.data);
      },
    };
  }

  #fleet(key: 'assign_vehicle' | 'unassign_vehicle', path: string): NativeOperation {
    return {
      provider: PROVIDER,
      key,
      readOnly: false,
      // a vehicle and a driver id are not personal data on their own, but the ledger keeps nothing of them beyond the call's own record
      ledgerInputs: () => ({}),
      prepare: async (_tx, ctx, raw: NativeInput) => {
        only(key, raw, ['vehicle_id', 'driver_id']);
        const vehicle_id = text(key, raw.vehicle_id, '/vehicle_id', ID_MAX)!;
        const driver_id = text(key, raw.driver_id, '/driver_id', ID_MAX)!;
        return { state: { vehicle_id, driver_id, idempotencyKey: ctx.idempotencyKey } };
      },
      perform: async (st, http) => {
        const s = st as { vehicle_id: string; driver_id: string; idempotencyKey: string | null };
        const req: NativeRequest = { method: 'POST', path, body: { vehicle_id: s.vehicle_id, driver_id: s.driver_id }, ...(s.idempotencyKey ? { headers: { 'Idempotency-Key': s.idempotencyKey } } : {}) };
        return { kind: 'response', result: await http.send(req) };
      },
      finish: async (_tx, ctx, _state, result) => {
        if (result.kind === 'error') return transportFailure(ctx, result);
        const res = result.result;
        if (!is2xx(res)) return refuse(`The fleet service answered ${res.status}`, res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent', res.status);
        const parsed = Assigned.safeParse(parseJson(res.text));
        if (!parsed.success) return refuse('The fleet service did not confirm the change', 'permanent', res.status);
        return ok({ ref: parsed.data.ref });
      },
    };
  }
}
