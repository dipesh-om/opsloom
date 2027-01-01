// T1 core seed data (seed tiers spec §4, Task 8): one small workspace `core` for per-PR checks. Pure data and builders, no I/O:
// `index.mjs` applies it through /v1. Nothing here is a secret or real tenant data: the people are `<role>@core.example.com`, the
// rows are invented, the connector points at the local mocks with auth `none`.
//
// The identity rows (workspace, roles, users, members) are SQL, like db/seed.dev.sql: the snapshot builder (heavy PR) loads them.
// `USERS` and `ROLES` below are the single source for that file.
//
// Table rows name their links as `{ ref: '<table>/<row key>' }`; `index.mjs` swaps in the created row id.

import { createHash } from 'node:crypto';
import { CreateBindingRequestSchema, FormDefinitionSchema } from '@wb/types';
import { MOCK_OPERATIONS } from '../lib/core-wire.mjs';

/** RFC 4122 name-based (SHA-1) uuid of `name` in the namespace `ns`. */
export function uuidv5(name, ns) {
  const h = createHash('sha1').update(Buffer.from(ns.replace(/-/g, ''), 'hex')).update(name).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Namespace of every id this seed derives (a fixed random uuid; changing it changes every id). */
export const CORE_NS = '5d1c7e0a-6f0b-4c1e-9a52-3c0e5b7a1f10';

export const CORE = Object.freeze({ slug: 'core', id: 'cccccccc-0000-0000-0000-000000000001', name: 'Core', key: 'core' });
export const EMAIL_DOMAIN = 'core.example.com';

/** Custom roles of the workspace (owner, admin and member are the system roles). */
export const ROLES = Object.freeze([
  { key: 'city_manager', name: 'City manager', permissions: ['monitor_runs', 'export_data'] },
  { key: 'driver_manager', name: 'Driver manager', permissions: [] },
  { key: 'delivery_executive', name: 'Delivery executive', permissions: [] },
  { key: 'receiver_executive', name: 'Receiver executive', permissions: [] },
  { key: 'finance', name: 'Finance', permissions: ['export_data', 'monitor_runs'] },
  { key: 'vendor', name: 'Vendor', permissions: [] },
  { key: 'onboarding_agent', name: 'Onboarding agent', permissions: [] },
  { key: 'verification_manager', name: 'Verification manager', permissions: [] },
]);
export const SYSTEM_ROLES = Object.freeze(['owner', 'admin', 'member']);

/** The twelve people. `role` is the workspace role, `roleKeys` the custom ones; `platform` marks the platform member (no workspace seat). */
export const USERS = Object.freeze(
  [
    { name: 'owner', full: 'Core Owner', role: 'owner' },
    { name: 'admin', full: 'Core Admin', role: 'admin' },
    { name: 'city_manager', full: 'Core City Manager', role: 'member', roleKeys: ['city_manager'] },
    { name: 'driver_manager', full: 'Core Driver Manager', role: 'member', roleKeys: ['driver_manager'] },
    { name: 'delivery_executive', full: 'Core Delivery Executive', role: 'member', roleKeys: ['delivery_executive'] },
    { name: 'receiver_executive', full: 'Core Receiver Executive', role: 'member', roleKeys: ['receiver_executive'] },
    { name: 'finance', full: 'Core Finance', role: 'member', roleKeys: ['finance'] },
    { name: 'vendor', full: 'Core Vendor', role: 'member', roleKeys: ['vendor'] },
    { name: 'onboarding_agent', full: 'Core Onboarding Agent', role: 'member', roleKeys: ['onboarding_agent'] },
    { name: 'verification_manager', full: 'Core Verification Manager', role: 'member', roleKeys: ['verification_manager'] },
    { name: 'platform', full: 'Core Platform Member', platform: 'viewer' },
    { name: 'member', full: 'Core Member', role: 'member', roleKeys: [] },
  ].map((u) => ({ roleKeys: [], ...u, email: `${u.name}@${EMAIL_DOMAIN}`, id: uuidv5(`user:${u.name}`, CORE_NS) })),
);

// ---------------------------------------------------------------------------------------------------------------
// Tables.

const text = (key, label, extra = {}) => ({ key, label, type: 'text', ...extra });
const num = (key, label, extra = {}) => ({ key, label, type: 'number', ...extra });
const cur = (key, label, extra = {}) => ({ key, label, type: 'currency', options: { currency: 'INR' }, ...extra });
const date = (key, label, extra = {}) => ({ key, label, type: 'date', ...extra });
const long = (key, label, extra = {}) => ({ key, label, type: 'long_text', ...extra });
const sel = (key, label, values, extra = {}) => ({
  key, label, type: 'single_select', options: { choices: values.map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })) }, ...extra,
});
const link = (key, label, table, extra = {}) => ({ key, label, type: 'link', link: { table, onDelete: 'set_null' }, ...extra });
const ref = (table, key) => ({ ref: `${table}/${key}` });

export const MODULES = Object.freeze([
  { key: 'places', name: 'Places', tables: ['cities', 'hubs'] },
  { key: 'fleet', name: 'Fleet', tables: ['vendors', 'drivers', 'vehicles', 'trips', 'notes'] },
  { key: 'flows', name: 'Flows', tables: ['assignments', 'expenses', 'tickets'] },
]);

/** Ten tables. `title` is the title column and the row key; workflow-bound tables get their status column from the binding. */
export const TABLES = Object.freeze({
  cities: {
    name: 'Cities', recordPrefix: 'CTY', title: 'name',
    columns: [text('name', 'Name', { required: true }), text('code', 'Code', { required: true, unique: true })],
    rows: [
      { key: 'Pune', values: { name: 'Pune', code: 'PNE' } },
      { key: 'Mumbai', values: { name: 'Mumbai', code: 'MUM' } },
      { key: 'Bengaluru', values: { name: 'Bengaluru', code: 'BLR' } },
    ],
  },
  hubs: {
    name: 'Hubs', recordPrefix: 'HUB', title: 'name',
    columns: [text('name', 'Name', { required: true }), text('code', 'Code', { required: true, unique: true }), link('city', 'City', 'cities')],
    rows: [
      { key: 'Pune Central', values: { name: 'Pune Central', code: 'PNE-C', city: ref('cities', 'Pune') } },
      { key: 'Pune East', values: { name: 'Pune East', code: 'PNE-E', city: ref('cities', 'Pune') } },
      { key: 'Mumbai Central', values: { name: 'Mumbai Central', code: 'MUM-C', city: ref('cities', 'Mumbai') } },
      { key: 'Bengaluru North', values: { name: 'Bengaluru North', code: 'BLR-N', city: ref('cities', 'Bengaluru') } },
    ],
  },
  vendors: {
    name: 'Vendors', recordPrefix: 'VND', title: 'name',
    columns: [text('name', 'Name', { required: true }), text('contact', 'Contact'), link('city', 'City', 'cities')],
    rows: [
      { key: 'Acme Fleet', values: { name: 'Acme Fleet', contact: 'acme@core.example.com', city: ref('cities', 'Pune') } },
      { key: 'Globe Motors', values: { name: 'Globe Motors', contact: 'globe@core.example.com', city: ref('cities', 'Mumbai') } },
      { key: 'Southern Cabs', values: { name: 'Southern Cabs', contact: 'southern@core.example.com', city: ref('cities', 'Bengaluru') } },
    ],
  },
  drivers: {
    name: 'Drivers', recordPrefix: 'DRV', title: 'name',
    columns: [text('name', 'Name', { required: true }), text('phone', 'Phone'), link('hub', 'Hub', 'hubs'), sel('state', 'State', ['active', 'inactive'])],
    rows: [
      { key: 'Asha Rao', values: { name: 'Asha Rao', phone: '9000000001', hub: ref('hubs', 'Pune Central'), state: 'active' } },
      { key: 'Bala Iyer', values: { name: 'Bala Iyer', phone: '9000000002', hub: ref('hubs', 'Pune East'), state: 'active' } },
      { key: 'Chitra Nair', values: { name: 'Chitra Nair', phone: '9000000003', hub: ref('hubs', 'Mumbai Central'), state: 'active' } },
      { key: 'Dev Shah', values: { name: 'Dev Shah', phone: '9000000004', hub: ref('hubs', 'Bengaluru North'), state: 'inactive' } },
      { key: 'Esha Menon', values: { name: 'Esha Menon', phone: '9000000005', hub: ref('hubs', 'Pune Central'), state: 'active' } },
    ],
  },
  vehicles: {
    name: 'Vehicles', recordPrefix: 'VEH', title: 'registration',
    columns: [
      text('registration', 'Registration', { required: true, unique: true }), text('model', 'Model'), link('hub', 'Hub', 'hubs'), link('vendor', 'Vendor', 'vendors'),
      sel('state', 'State', ['available', 'assigned', 'service']),
    ],
    rows: [
      { key: 'XX01AA0001', values: { registration: 'XX01AA0001', model: 'Sedan', hub: ref('hubs', 'Pune Central'), vendor: ref('vendors', 'Acme Fleet'), state: 'available' } },
      { key: 'XX01AA0002', values: { registration: 'XX01AA0002', model: 'Sedan', hub: ref('hubs', 'Pune East'), vendor: ref('vendors', 'Acme Fleet'), state: 'assigned' } },
      { key: 'XX01AA0003', values: { registration: 'XX01AA0003', model: 'Hatchback', hub: ref('hubs', 'Mumbai Central'), vendor: ref('vendors', 'Globe Motors'), state: 'available' } },
      { key: 'XX01AA0004', values: { registration: 'XX01AA0004', model: 'SUV', hub: ref('hubs', 'Bengaluru North'), vendor: ref('vendors', 'Southern Cabs'), state: 'service' } },
      { key: 'XX01AA0005', values: { registration: 'XX01AA0005', model: 'Hatchback', hub: ref('hubs', 'Pune Central'), vendor: ref('vendors', 'Globe Motors'), state: 'available' } },
      { key: 'XX01AA0006', values: { registration: 'XX01AA0006', model: 'Sedan', hub: ref('hubs', 'Mumbai Central'), vendor: ref('vendors', 'Globe Motors'), state: 'available' } },
    ],
  },
  trips: {
    name: 'Trips', recordPrefix: 'TRP', title: 'ref',
    columns: [text('ref', 'Reference', { required: true, unique: true }), link('driver', 'Driver', 'drivers'), num('km', 'Distance (km)'), date('day', 'Day')],
    rows: [
      { key: 'T-1', values: { ref: 'T-1', driver: ref('drivers', 'Asha Rao'), km: 42, day: '2026-01-05' } },
      { key: 'T-2', values: { ref: 'T-2', driver: ref('drivers', 'Asha Rao'), km: 18, day: '2026-01-05' } },
      { key: 'T-3', values: { ref: 'T-3', driver: ref('drivers', 'Bala Iyer'), km: 65, day: '2026-01-06' } },
      { key: 'T-4', values: { ref: 'T-4', driver: ref('drivers', 'Chitra Nair'), km: 30, day: '2026-01-06' } },
    ],
  },
  notes: {
    name: 'Notes', recordPrefix: 'NTE', title: 'title',
    columns: [text('title', 'Title', { required: true }), long('body', 'Body'), link('expense', 'Expense', 'expenses')],
    rows: [
      { key: 'Welcome', values: { title: 'Welcome', body: 'The core workspace: small, fast to restore.' } },
      { key: 'Mocks', values: { title: 'Mocks', body: 'The connector calls the local mock server.' } },
      { key: 'Reset', values: { title: 'Reset', body: 'Restore the snapshot instead of seeding.' } },
    ],
  },
  assignments: {
    name: 'Assignments', recordPrefix: 'ASG', title: 'ref',
    columns: [text('ref', 'Reference', { required: true, unique: true }), link('driver', 'Driver', 'drivers'), link('vehicle', 'Vehicle', 'vehicles')],
    rows: [
      { key: 'A-1', values: { ref: 'A-1', driver: ref('drivers', 'Asha Rao'), vehicle: ref('vehicles', 'XX01AA0001') } },
      { key: 'A-2', values: { ref: 'A-2', driver: ref('drivers', 'Bala Iyer'), vehicle: ref('vehicles', 'XX01AA0002') } },
      { key: 'A-3', values: { ref: 'A-3', driver: ref('drivers', 'Chitra Nair'), vehicle: ref('vehicles', 'XX01AA0003') } },
    ],
  },
  expenses: {
    name: 'Expenses', recordPrefix: 'EXP', title: 'ref',
    columns: [
      text('ref', 'Reference', { required: true, unique: true }), link('driver', 'Driver', 'drivers'), cur('amount', 'Amount'), sel('kind', 'Kind', ['toll', 'food', 'parking']),
    ],
    rows: [
      { key: 'E-1', values: { ref: 'E-1', driver: ref('drivers', 'Asha Rao'), amount: 120, kind: 'toll' } },
      { key: 'E-2', values: { ref: 'E-2', driver: ref('drivers', 'Bala Iyer'), amount: 80, kind: 'food' } },
      { key: 'E-3', values: { ref: 'E-3', driver: ref('drivers', 'Chitra Nair'), amount: 6000, kind: 'parking' } },
    ],
  },
  tickets: {
    name: 'Tickets', recordPrefix: 'TKT', title: 'subject',
    columns: [text('subject', 'Subject', { required: true }), link('vehicle', 'Vehicle', 'vehicles'), sel('severity', 'Severity', ['low', 'medium', 'high'])],
    rows: [
      { key: 'Brake noise', values: { subject: 'Brake noise', vehicle: ref('vehicles', 'XX01AA0004'), severity: 'high' } },
      { key: 'Tyre wear', values: { subject: 'Tyre wear', vehicle: ref('vehicles', 'XX01AA0002'), severity: 'medium' } },
      { key: 'Dent on door', values: { subject: 'Dent on door', vehicle: ref('vehicles', 'XX01AA0006'), severity: 'low' } },
    ],
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Connector (the mocks), function, rule, form.

const CONNECTOR_OPS = ['pincode', 'dl_verify'];

/** The `mock` connector on the local mock server; `base` is the mock base URL (the caller reads MOCKS_URL/MOCKS_PORT). */
export const connector = (base) => ({
  key: 'mock', name: 'Mock APIs', description: 'Local mock APIs (scripts/mocks).', baseUrl: base, authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 5000,
});
export const connectorOperations = () => MOCK_OPERATIONS.filter((o) => CONNECTOR_OPS.includes(o.key));

const okMessage = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } }, required: ['ok', 'message'] };

export const FUNCTION_DEF = Object.freeze({
  key: 'expense_limit_ok',
  name: 'Expense limit ok',
  description: 'An expense of 5000 or less passes.',
  inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { row: { type: ['object', 'null'], 'x-wb-type': 'object' } } },
  outputSchema: okMessage,
  code: "(i, h) => {\nconst r = i.row && i.row.values ? i.row.values : (i.row || {});\nreturn r.amount != null && r.amount <= 5000 ? { ok: true, message: '' } : { ok: false, message: 'Over the 5000 limit' };\n}",
  tests: [
    { name: 'within the limit', input: { row: { values: { amount: 120 } } }, expect: { ok: true, message: '' } },
    { name: 'over the limit', input: { row: { values: { amount: 6000 } } }, expect: { ok: false, message: 'Over the 5000 limit' } },
  ],
  // a row binding reads the run's own row, so it names the workflow's table (the server refuses one without: functions/bindings-schema.ts)
  bindings: [{ name: 'row', kind: 'row', table: 'expenses' }],
});

export const RULE_DEF = Object.freeze({
  key: 'expense_auto_approve',
  name: 'Expense auto-approve',
  kind: 'expression',
  definition: {
    inputs: { amount: { type: 'currency', required: true } },
    params: { expense_auto_approve_limit: { type: 'currency', value: 500 } },
    body: { '<=': [{ var: 'amount' }, { param: 'expense_auto_approve_limit' }] },
    output: { type: 'boolean' },
    tests: [
      { name: '500', input: { amount: 500 }, expect: true },
      { name: '500.01', input: { amount: 500.01 }, expect: false },
    ],
  },
});

export const FORM_DEF = Object.freeze({
  key: 'expense_entry',
  name: 'Expense entry',
  description: 'Records an expense for a driver.',
  table: 'expenses',
  definition: FormDefinitionSchema.parse({
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Add expense', layout: 'single' },
    sections: [{
      id: 'main', title: 'Details', description: null, columns: 1, visible_if: null,
      fields: [
        { key: 'ref', type: 'text', column: 'ref', required: true },
        { key: 'driver', type: 'link', column: 'driver', required: true },
        { key: 'amount', type: 'currency', column: 'amount', required: true },
        { key: 'kind', type: 'select', column: 'kind' },
      ],
    }],
    actions: [],
  }),
});

// ---------------------------------------------------------------------------------------------------------------
// Workflows. Each `build(R)` is pure in the id refs `R` ({table(key), fn(key), form(key)}).

const TITLE = (key) => key.split('_').map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
const states = (list, { initial, finals = [] }) =>
  list.map((key, i) => ({ key, name: TITLE(key), kind: key === initial ? 'initial' : finals.includes(key) ? 'final' : 'normal', position: { x: i * 260, y: 0 } }));
const tr = (key, from, to, roles, extra = {}) => ({
  key, name: TITLE(key), fromStateKey: from, toStateKey: to, ...extra,
  access: { allowedRoles: [...new Set([...roles, 'admin'])], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] },
});
const binding = (workflowKey, workflowName) => ({ workflowKey, workflowName, statusColumn: { key: 'flow', label: 'Flow' }, startPolicy: 'on_create', restartPolicy: 'never' });

export const WORKFLOWS = Object.freeze([
  {
    key: 'assignment', table: 'assignments',
    build: () => ({
      binding: binding('assignment', 'Assignment'),
      states: states(['requested', 'approved', 'active', 'closed', 'rejected'], { initial: 'requested', finals: ['closed', 'rejected'] }),
      transitions: [
        tr('approve', 'requested', 'approved', ['city_manager']),
        tr('reject', 'requested', 'rejected', ['city_manager']),
        tr('activate', 'approved', 'active', ['delivery_executive']),
        tr('close', 'active', 'closed', ['receiver_executive']),
      ],
      emitters: [],
      timers: [],
    }),
  },
  {
    key: 'ticket', table: 'tickets',
    build: () => ({
      binding: binding('ticket', 'Ticket'),
      states: states(['open', 'in_repair', 'resolved'], { initial: 'open', finals: ['resolved'] }),
      transitions: [
        tr('start_repair', 'open', 'in_repair', ['driver_manager']),
        tr('resolve', 'in_repair', 'resolved', ['driver_manager']),
      ],
      emitters: [],
      timers: [],
    }),
  },
  {
    // the rich one: a form, a check, an effect and a timer
    key: 'expense_approval', table: 'expenses',
    build: (R) => ({
      binding: binding('expense_approval', 'Expense approval'),
      states: states(['submitted', 'approved', 'paid', 'rejected', 'expired'], { initial: 'submitted', finals: ['paid', 'rejected', 'expired'] }),
      transitions: [
        tr('approve', 'submitted', 'approved', ['finance'], {
          formId: R.form('expense_entry'),
          checks: [{
            key: 'limit_ok', label: 'Within the limit', message: 'Over the 5000 limit', severity: 'block',
            function: { functionId: R.fn('expense_limit_ok'), versionId: null, bindings: structuredClone(FUNCTION_DEF.bindings) },
          }],
          commitEffects: [{
            key: 'note_approved', kind: 'create_row', table: R.table('notes'),
            values: { title: 'Expense {{row.ref}} approved', body: 'Approved by finance.' },
          }],
        }),
        tr('reject', 'submitted', 'rejected', ['finance']),
        tr('pay', 'approved', 'paid', ['finance']),
        tr('expire', 'submitted', 'expired', [], { systemOnly: true }),
      ],
      emitters: [],
      timers: [{ stateKey: 'submitted', key: 'expire_unreviewed', afterMinutes: 10080, businessHours: false, action: 'fire_transition', transitionKey: 'expire', roles: [] }],
    }),
  },
]);

/** Deterministic stand-in refs for tests and the builders. */
export const refsOf = (ids = {}) => ({
  table: (k) => ids[`table:${k}`] ?? uuidv5(`table:${k}`, CORE_NS),
  fn: (k) => ids[`function:${k}`] ?? uuidv5(`function:${k}`, CORE_NS),
  form: (k) => ids[`form:${k}`] ?? uuidv5(`form:${k}`, CORE_NS),
});

/** Validates a built binding with the server's schema (throws on a bad one). */
export const parseBinding = (b) => CreateBindingRequestSchema.parse(b);
