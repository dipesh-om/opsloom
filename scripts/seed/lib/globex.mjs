// The outsider workspace Globex (db/seed.dev.sql builds the workspace and its owner zed at every tier): module `ops`, table
// `tickets` (subject, severity), three rows created as zed. Exists to prove tenant isolation: nothing of the home workspace is
// visible from here and vice versa. Idempotent per key (module, table, columns and rows are looked up before they are created).
// The core seed (scripts/seed/core.mjs) and the old demo seed both run it.

import { apiAs, WS, idemKey } from '../lib/api.mjs';

export const GLOBEX_TICKETS = [
  { subject: 'Printer offline on floor 2', severity: 'low' },
  { subject: 'VPN drops every hour', severity: 'medium' },
  { subject: 'Payroll export fails', severity: 'high' },
];

/** @param {{ws?: string; ids: Record<string, string>; as?: (u: string) => Promise<any>; globexWs?: string}} ctx */
export async function seedGlobex(ctx) {
  const zed = ctx.as ? await ctx.as('zed') : await apiAs('zed');
  const ws = ctx.globexWs ?? WS.globex;
  const mods = await zed.get(`/v1/workspaces/${ws}/modules`);
  let mod = mods.find((m) => m.key === 'ops');
  if (!mod) mod = await zed.post(`/v1/workspaces/${ws}/modules`, { key: 'ops', name: 'Ops' }, { idempotencyKey: idemKey('seed', 'globex', ws, 'module', 'ops') });
  let table = mod.tables?.find((t) => t.key === 'tickets');
  if (!table) table = await zed.post(`/v1/modules/${mod.id}/tables`, { key: 'tickets', name: 'Tickets', recordPrefix: 'TKT' }, { idempotencyKey: idemKey('seed', 'globex', ws, 'table', 'tickets') });
  const full = () => zed.get(`/v1/tables/${table.id}`);
  let t = await full();
  const has = (k) => t.columns.find((c) => c.key === k);
  if (!has('subject')) await zed.post(`/v1/tables/${table.id}/columns`, { key: 'subject', label: 'Subject', type: 'text', required: true }, { idempotencyKey: idemKey('seed', 'globex', ws, 'column', 'subject') });
  if (!has('severity')) {
    await zed.post(`/v1/tables/${table.id}/columns`, {
      key: 'severity', label: 'Severity', type: 'single_select',
      options: { choices: ['low', 'medium', 'high'].map((v) => ({ value: v, label: v.charAt(0).toUpperCase() + v.slice(1) })) },
    }, { idempotencyKey: idemKey('seed', 'globex', ws, 'column', 'severity') });
  }
  t = await full();
  const subject = has('subject');
  if (t.titleColumnId !== subject.id) await zed.patch(`/v1/tables/${table.id}`, { titleColumnId: subject.id, recordPrefix: 'TKT' });

  ctx.ids['globex:module:ops'] = mod.id;
  ctx.ids['globex:table:tickets'] = table.id;
  const existing = await zed.get(`/v1/tables/${table.id}/rows?limit=100`);
  const have = new Set(existing.rows.map((r) => r.values?.subject));
  for (const row of GLOBEX_TICKETS) {
    if (have.has(row.subject)) continue;
    const made = await zed.post(`/v1/tables/${table.id}/rows`, { values: row }, { idempotencyKey: idemKey('seed', 'globex', 'tickets', row.subject) });
    ctx.ids[`globex:row:tickets/${row.subject}`] = made.id;
  }
}
