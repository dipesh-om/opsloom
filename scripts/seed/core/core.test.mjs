// Unit tests of the T1 core seed (no stack): the data is consistent, and seedCore is idempotent against a fake /v1.
// Run: node --test scripts/seed/core

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE, CORE_NS, USERS, ROLES, SYSTEM_ROLES, MODULES, TABLES, WORKFLOWS, FORM_DEF, FUNCTION_DEF, RULE_DEF, connector, connectorOperations, refsOf, parseBinding, uuidv5,
} from './data.mjs';
import { seedCore } from './index.mjs';
import { RulePublishRequestSchema, ConnectorInputSchema, CreateFunctionRequestSchema, SaveFunctionVersionRequestSchema } from '@wb/types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('[platform] T1 core seed', () => {
  test('uuidv5 matches the RFC 4122 test vector and is deterministic', () => {
    assert.equal(uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '2ed6657d-e927-568b-95e1-2665a8aea6a2');
    assert.equal(uuidv5('x', CORE_NS), uuidv5('x', CORE_NS));
    assert.notEqual(uuidv5('x', CORE_NS), uuidv5('y', CORE_NS));
  });

  test('the workspace is core with the fixed id', () => {
    assert.deepEqual({ slug: CORE.slug, id: CORE.id }, { slug: 'core', id: 'cccccccc-0000-0000-0000-000000000001' });
  });

  test('twelve users with <role>@core.example.com emails and uuidv5 ids', () => {
    assert.equal(USERS.length, 12);
    const names = USERS.map((u) => u.name);
    for (const want of ['owner', 'admin', 'city_manager', 'driver_manager', 'delivery_executive', 'receiver_executive', 'finance', 'vendor', 'onboarding_agent', 'verification_manager', 'platform', 'member']) {
      assert.ok(names.includes(want), want);
    }
    for (const u of USERS) {
      assert.match(u.email, /^[a-z_]+@core\.example\.com$/);
      assert.equal(u.email, `${u.name}@core.example.com`);
      assert.match(u.id, UUID);
      assert.equal(u.id, uuidv5(`user:${u.name}`, CORE_NS));
    }
    assert.equal(new Set(USERS.map((u) => u.id)).size, 12);
    assert.equal(USERS.filter((u) => u.platform).length, 1);
  });

  test('every user role and role key exists', () => {
    const keys = new Set(ROLES.map((r) => r.key));
    for (const u of USERS.filter((x) => !x.platform)) {
      assert.ok(SYSTEM_ROLES.includes(u.role), `${u.name}: role ${u.role}`);
      for (const k of u.roleKeys) assert.ok(keys.has(k), `${u.name}: ${k}`);
    }
    assert.equal(USERS.filter((u) => u.role === 'owner').length, 1);
  });

  test('ten tables, every one in exactly one module', () => {
    assert.equal(Object.keys(TABLES).length, 10);
    const listed = MODULES.flatMap((m) => m.tables).sort();
    assert.deepEqual(listed, Object.keys(TABLES).sort());
  });

  test('each table has 3 to 8 rows with unique keys and a title column', () => {
    for (const [k, t] of Object.entries(TABLES)) {
      assert.ok(t.rows.length >= 3 && t.rows.length <= 8, `${k}: ${t.rows.length} rows`);
      assert.equal(new Set(t.rows.map((r) => r.key)).size, t.rows.length, `${k}: duplicate row keys`);
      assert.ok(t.columns.some((c) => c.key === t.title), `${k}: no title column ${t.title}`);
      for (const r of t.rows) assert.equal(r.values[t.title], r.key, `${k}: row key is its title`);
      assert.equal(new Set(t.columns.map((c) => c.key)).size, t.columns.length, `${k}: duplicate columns`);
    }
  });

  test('every link column targets a table that exists, and every link value a row that exists', () => {
    for (const [k, t] of Object.entries(TABLES)) {
      const links = t.columns.filter((c) => c.type === 'link');
      for (const c of links) assert.ok(TABLES[c.link.table], `${k}.${c.key} -> ${c.link.table}`);
      for (const r of t.rows) {
        for (const [col, v] of Object.entries(r.values)) {
          const def = t.columns.find((c) => c.key === col);
          assert.ok(def, `${k}: row ${r.key} has unknown column ${col}`);
          if (def.type !== 'link') continue;
          const [tbl, key] = v.ref.split('/');
          assert.equal(tbl, def.link.table, `${k}.${col}`);
          assert.ok(TABLES[tbl].rows.some((x) => x.key === key), `${k}.${col} -> ${v.ref}`);
        }
      }
    }
  });

  test('select values of rows are among the column choices', () => {
    for (const [k, t] of Object.entries(TABLES)) {
      for (const c of t.columns.filter((x) => x.type === 'single_select')) {
        const ok = c.options.choices.map((x) => x.value);
        for (const r of t.rows) if (r.values[c.key] !== undefined) assert.ok(ok.includes(r.values[c.key]), `${k}.${c.key}=${r.values[c.key]}`);
      }
    }
  });

  test('three workflows with valid graphs', () => {
    assert.equal(WORKFLOWS.length, 3);
    const roles = new Set([...ROLES.map((r) => r.key), ...SYSTEM_ROLES]);
    for (const w of WORKFLOWS) {
      assert.ok(TABLES[w.table], `${w.key}: table ${w.table}`);
      const d = w.build(refsOf());
      parseBinding(d.binding);
      const keys = d.states.map((s) => s.key);
      assert.equal(new Set(keys).size, keys.length, `${w.key}: duplicate states`);
      assert.equal(d.states.filter((s) => s.kind === 'initial').length, 1, `${w.key}: one initial`);
      assert.ok(d.states.some((s) => s.kind === 'final'), `${w.key}: a final state`);
      const tkeys = d.transitions.map((t) => t.key);
      assert.equal(new Set(tkeys).size, tkeys.length, `${w.key}: duplicate transitions`);
      for (const t of d.transitions) {
        assert.ok(keys.includes(t.fromStateKey) && keys.includes(t.toStateKey), `${w.key}.${t.key}: unknown state`);
        for (const r of t.access.allowedRoles) assert.ok(roles.has(r), `${w.key}.${t.key}: role ${r}`);
      }
      // every state is reachable from the initial one
      const seen = new Set([d.states.find((s) => s.kind === 'initial').key]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const t of d.transitions) if (seen.has(t.fromStateKey) && !seen.has(t.toStateKey)) (seen.add(t.toStateKey), (grew = true));
      }
      assert.deepEqual([...seen].sort(), [...keys].sort(), `${w.key}: unreachable states`);
      // a final state has no way out
      for (const s of d.states.filter((x) => x.kind === 'final')) assert.ok(!d.transitions.some((t) => t.fromStateKey === s.key), `${w.key}: ${s.key} is final`);
      for (const t of d.timers) {
        assert.ok(keys.includes(t.stateKey), `${w.key}: timer state`);
        assert.ok(tkeys.includes(t.transitionKey), `${w.key}: timer transition`);
      }
    }
  });

  test('one workflow carries a form, a check, an effect and a timer; its references exist', () => {
    const rich = WORKFLOWS.map((w) => w.build(refsOf())).filter((d) => d.timers.length && d.transitions.some((t) => t.formId) && d.transitions.some((t) => t.checks?.length) && d.transitions.some((t) => t.commitEffects?.length));
    assert.equal(rich.length, 1);
    const refs = refsOf();
    const t = rich[0].transitions.find((x) => x.formId);
    assert.equal(t.formId, refs.form(FORM_DEF.key));
    assert.equal(t.checks[0].function.functionId, refs.fn(FUNCTION_DEF.key));
    assert.equal(t.commitEffects[0].table, refs.table('notes'));
    assert.ok(TABLES[FORM_DEF.table]);
  });

  test('form, function, rule and connector payloads parse', () => {
    assert.equal(FORM_DEF.definition.sections[0].fields.length, 4);
    for (const f of FORM_DEF.definition.sections[0].fields) assert.ok(TABLES[FORM_DEF.table].columns.some((c) => c.key === f.column), f.key);
    CreateFunctionRequestSchema.parse({ key: FUNCTION_DEF.key, name: FUNCTION_DEF.name, description: FUNCTION_DEF.description });
    SaveFunctionVersionRequestSchema.parse({ inputSchema: FUNCTION_DEF.inputSchema, outputSchema: FUNCTION_DEF.outputSchema, code: FUNCTION_DEF.code, tests: FUNCTION_DEF.tests });
    assert.equal(RULE_DEF.definition.tests.length, 2);
    const c = ConnectorInputSchema.parse(connector('http://127.0.0.1:3999'));
    assert.equal(c.authType, 'none');
    assert.ok(connectorOperations().length >= 1);
  });

  test('the data holds no secret, token or real address', () => {
    const blob = JSON.stringify({ USERS, ROLES, TABLES, FORM_DEF, FUNCTION_DEF, RULE_DEF, c: connector('http://127.0.0.1:3999') });
    assert.doesNotMatch(blob, /secret|password|token|api[_-]?key|bearer/i);
    const emails = blob.match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi) ?? [];
    for (const e of emails) assert.match(e, /@core\.example\.com$/, e);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // seedCore against a fake /v1.

  /** An in-memory server for exactly the calls seedCore makes. Counts every write. */
  function fakeApi() {
    let n = 0;
    const id = (p) => `${p}-${++n}`;
    const db = { modules: [], tables: new Map(), rows: new Map(), connectors: [], ops: new Map(), forms: [], functions: [], rules: [], workflows: [], versions: new Map() };
    const writes = [];
    const log = (m, p) => writes.push(`${m} ${p}`);
    const route = async (method, path, body) => {
      let m;
      if (method === 'GET' && (m = path.match(/^\/v1\/workspaces\/[^/]+\/modules$/))) return db.modules.map((x) => ({ ...x, tables: [...db.tables.values()].filter((t) => t.moduleId === x.id).map((t) => ({ id: t.id, key: t.key })) }));
      if (method === 'POST' && path.match(/^\/v1\/workspaces\/[^/]+\/modules$/)) return (db.modules.push({ id: id('mod'), key: body.key }), db.modules.at(-1));
      if (method === 'POST' && (m = path.match(/^\/v1\/modules\/([^/]+)\/tables$/))) {
        const t = { id: id('tbl'), key: body.key, moduleId: m[1], columns: [], titleColumnId: null };
        db.tables.set(t.id, t);
        db.rows.set(t.id, []);
        return t;
      }
      if (method === 'GET' && (m = path.match(/^\/v1\/tables\/([^/]+)$/))) return db.tables.get(m[1]);
      if (method === 'POST' && (m = path.match(/^\/v1\/tables\/([^/]+)\/columns$/))) {
        const c = { id: id('col'), ...body };
        db.tables.get(m[1]).columns.push(c);
        return c;
      }
      if (method === 'PATCH' && (m = path.match(/^\/v1\/tables\/([^/]+)$/))) return Object.assign(db.tables.get(m[1]), body);
      if (method === 'GET' && (m = path.match(/^\/v1\/tables\/([^/]+)\/rows/))) return { rows: db.rows.get(m[1]), nextCursor: null };
      if (method === 'POST' && (m = path.match(/^\/v1\/tables\/([^/]+)\/rows$/))) {
        const t = db.tables.get(m[1]);
        for (const c of t.columns.filter((x) => x.type === 'link')) {
          const v = body.values[c.key];
          if (v !== undefined && !(typeof v === 'string' && /^row-/.test(v))) throw new Error(`fake: link ${t.key}.${c.key} is not a row id: ${JSON.stringify(v)}`);
        }
        const r = { id: id('row'), values: body.values };
        db.rows.get(m[1]).push(r);
        return r;
      }
      if (method === 'GET' && path.match(/\/connectors$/)) return db.connectors;
      if (method === 'POST' && path.match(/\/connectors$/)) return (db.connectors.push({ id: id('con'), ...body }), db.connectors.at(-1));
      if (method === 'GET' && (m = path.match(/^\/v1\/connectors\/([^/]+)\/operations$/))) return db.ops.get(m[1]) ?? [];
      if (method === 'POST' && (m = path.match(/^\/v1\/connectors\/([^/]+)\/operations$/))) {
        const o = { id: id('op'), ...body };
        db.ops.set(m[1], [...(db.ops.get(m[1]) ?? []), o]);
        return o;
      }
      if (method === 'GET' && path.match(/\/functions$/)) return db.functions;
      if (method === 'POST' && path.match(/\/functions$/)) return (db.functions.push({ id: id('fn'), ...body, publishedVersionId: null }), db.functions.at(-1));
      if (method === 'POST' && (m = path.match(/^\/v1\/functions\/([^/]+)\/draft$/))) return { id: `fv-${m[1]}` };
      if (method === 'PUT' && path.match(/^\/v1\/function-versions\//)) return {};
      if (method === 'POST' && path.match(/^\/v1\/function-versions\/[^/]+\/test$/)) return { ok: true, results: [] };
      if (method === 'POST' && (m = path.match(/^\/v1\/function-versions\/fv-([^/]+)\/publish$/))) return (db.functions.find((f) => f.id === m[1]).publishedVersionId = 'pub', {});
      if (method === 'GET' && path.match(/\/forms$/)) return db.forms;
      if (method === 'POST' && path.match(/\/forms$/)) return (db.forms.push({ id: id('frm'), ...body, publishedVersionId: null }), db.forms.at(-1));
      if (method === 'POST' && (m = path.match(/^\/v1\/forms\/([^/]+)\/draft$/))) return { id: `ev-${m[1]}` };
      if (method === 'PUT' && path.match(/^\/v1\/form-versions\//)) return {};
      if (method === 'POST' && path.match(/^\/v1\/form-versions\/[^/]+\/check$/)) return { ok: true, problems: [] };
      if (method === 'POST' && (m = path.match(/^\/v1\/form-versions\/ev-([^/]+)\/publish$/))) return (db.forms.find((f) => f.id === m[1]).publishedVersionId = 'pub', {});
      if (method === 'GET' && path.match(/^\/v1\/workspaces\/[^/]+\/rules$/)) return db.rules;
      if (method === 'POST' && path.match(/^\/v1\/workspaces\/[^/]+\/rules$/)) return (db.rules.push({ id: id('rul'), ...body, publishedVersionNo: null }), { rule: db.rules.at(-1), versions: [] });
      if (method === 'GET' && (m = path.match(/^\/v1\/workspaces\/[^/]+\/rules\/([^/]+)$/))) return { rule: db.rules.find((r) => r.id === m[1]), versions: db.rules.find((r) => r.id === m[1]).publishedVersionNo ? [{ versionNo: 1 }] : [] };
      if (method === 'PUT' && path.match(/\/rules\/[^/]+\/draft$/)) return { problems: [] };
      if (method === 'POST' && path.match(/\/draft\/tests\/run$/)) return { failed: 0, results: [] };
      if (method === 'POST' && (m = path.match(/\/rules\/([^/]+)\/publish$/))) return (RulePublishRequestSchema.parse(body), (db.rules.find((r) => r.id === m[1]).publishedVersionNo = 1), {});
      if (method === 'GET' && path.match(/^\/v1\/workspaces\/[^/]+\/workflows$/)) return db.workflows;
      if (method === 'POST' && (m = path.match(/^\/v1\/tables\/([^/]+)\/workflows$/))) {
        const w = { id: id('wf'), key: body.workflowKey, tableId: m[1], publishedVersionId: null };
        db.workflows.push(w);
        db.versions.set(w.id, { id: `wv-${w.id}`, states: [], transitions: [], emitters: [], timers: [] });
        return { workflowId: w.id };
      }
      if (method === 'GET' && (m = path.match(/^\/v1\/workflows\/([^/]+)$/))) return { versions: [{ id: db.versions.get(m[1]).id, status: 'draft' }] };
      if (method === 'GET' && (m = path.match(/^\/v1\/workflow-versions\/wv-([^/]+)$/))) return db.versions.get(m[1]);
      if (method === 'POST' && (m = path.match(/^\/v1\/workflow-versions\/wv-([^/]+)\/(states|transitions|emitters|timers)$/))) {
        const o = { id: id(m[2]), ...body };
        db.versions.get(m[1])[m[2]].push(o);
        return o;
      }
      if (method === 'PUT' && path.match(/^\/v1\/transitions\/[^/]+\/access$/)) return {};
      if (method === 'POST' && path.match(/\/validate$/)) return [];
      if (method === 'POST' && (m = path.match(/^\/v1\/workflow-versions\/wv-([^/]+)\/publish$/))) return (db.workflows.find((w) => w.id === m[1]).publishedVersionId = 'pub', {});
      if (method === 'DELETE') return null;
      throw new Error(`fake: no route ${method} ${path}`);
    };
    const call = (method) => async (path, body) => {
      if (method !== 'GET') log(method, path);
      return structuredClone(await route(method, path, body));
    };
    return { api: { get: call('GET'), post: call('POST'), put: call('PUT'), patch: call('PATCH'), del: call('DELETE') }, db, writes };
  }

  test('seedCore builds the workspace and a second run writes nothing', async () => {
    const { api, db, writes } = fakeApi();
    const ids = {};
    await seedCore(api, { ids, mocksUrl: 'http://127.0.0.1:3999' });
    assert.equal(db.tables.size, 10);
    for (const t of Object.values(TABLES)) {
      const made = [...db.tables.values()].find((x) => x.key === t.name.toLowerCase());
      assert.ok(made, t.name);
      assert.equal(db.rows.get(made.id).length, t.rows.length, `${t.name} rows`);
    }
    assert.equal(db.workflows.length, 3);
    assert.ok(db.workflows.every((w) => w.publishedVersionId));
    assert.equal(db.functions.length, 1);
    assert.equal(db.forms.length, 1);
    assert.equal(db.rules.length, 1);
    assert.equal(db.connectors.length, 1);
    assert.ok(writes.length > 0);
    writes.length = 0;
    await seedCore(api, { ids: {}, mocksUrl: 'http://127.0.0.1:3999' });
    assert.deepEqual(writes, [], 'the second run writes nothing');
  });
});
