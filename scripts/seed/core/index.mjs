// T1 core seed, applied through /v1 as the workspace owner (`seedCore(api)`). The data is scripts/seed/core/data.mjs.
// Needs the identity rows (workspace `core`, its roles and users) loaded first: they are SQL, loaded by the snapshot builder.
//
// Idempotent: every object is looked up by key first and only a missing one is created, so a second run sends no write.
// A published function, form, rule or workflow is left as it is (the core snapshot is keyed by the code that built it, so
// a changed definition means a new snapshot, not an in-place edit).
//
// Order: modules and tables (non-link columns), then link columns, then rows (a table's rows may link to a later table's,
// so rows go table by table in dependency order), connector, function, form, rule, workflows. Rows go in before the
// workflows are bound, so no run starts for them.

import { baseUrl as mocksBase, transitionBody, accessBody } from '../lib/core-wire.mjs';
import { CORE, MODULES, TABLES, WORKFLOWS, FORM_DEF, FUNCTION_DEF, RULE_DEF, connector, connectorOperations, parseBinding } from './data.mjs';

/** A first rule version may start on any date; fixed so the snapshot is reproducible. */
const RULE_EFFECTIVE_FROM = '2026-01-01';

const toColumn = (c, linkTableId) => {
  const { link, ...rest } = c;
  return link ? { ...rest, linkTableId, linkOnDelete: link.onDelete } : rest;
};

/** Tables in an order where every row link points at a table already filled (only links a row actually uses count). */
export function rowOrder(tables = TABLES) {
  const needs = (k) => new Set(tables[k].rows.flatMap((r) => Object.values(r.values).filter((v) => v?.ref).map((v) => v.ref.split('/')[0])).filter((t) => t !== k));
  const done = [];
  const left = new Set(Object.keys(tables));
  while (left.size) {
    const ready = [...left].find((k) => [...needs(k)].every((d) => done.includes(d)));
    if (!ready) throw new Error(`core seed: row links form a cycle among ${[...left].join(', ')}`);
    done.push(ready);
    left.delete(ready);
  }
  return done;
}

/**
 * @param {{get: Function; post: Function; put: Function; patch: Function; del: Function}} api  a /v1 client acting as the owner
 * @param {{ids?: Record<string, string>; ws?: string; mocksUrl?: string; log?: (s: string) => void}} [opts]
 */
export async function seedCore(api, { ids = {}, ws = CORE.id, mocksUrl = mocksBase(), log = () => {} } = {}) {
  // modules and tables
  const mods = new Map((await api.get(`/v1/workspaces/${ws}/modules`)).map((m) => [m.key, m]));
  const tableByKey = new Map([...mods.values()].flatMap((m) => (m.tables ?? []).map((t) => [t.key, t])));
  for (const m of MODULES) {
    let mod = mods.get(m.key);
    if (!mod) mod = await api.post(`/v1/workspaces/${ws}/modules`, { key: m.key, name: m.name });
    ids[`module:${m.key}`] = mod.id;
    for (const key of m.tables) {
      let t = tableByKey.get(key);
      if (!t) t = await api.post(`/v1/modules/${mod.id}/tables`, { key, name: TABLES[key].name, recordPrefix: TABLES[key].recordPrefix });
      ids[`table:${key}`] = t.id;
    }
  }

  // columns: non-link first, then links (a link may target a table created later), then the title column
  for (const pass of ['plain', 'link']) {
    for (const [key, def] of Object.entries(TABLES)) {
      let live = await api.get(`/v1/tables/${ids[`table:${key}`]}`);
      for (const c of def.columns.filter((x) => (x.type === 'link') === (pass === 'link'))) {
        if (live.columns.some((x) => x.key === c.key)) continue;
        await api.post(`/v1/tables/${ids[`table:${key}`]}/columns`, toColumn(c, ids[`table:${c.link?.table}`]));
      }
      if (pass === 'plain') {
        live = await api.get(`/v1/tables/${ids[`table:${key}`]}`);
        const title = live.columns.find((x) => x.key === def.title);
        if (live.titleColumnId !== title.id) await api.patch(`/v1/tables/${ids[`table:${key}`]}`, { titleColumnId: title.id, recordPrefix: def.recordPrefix });
      }
    }
  }

  // rows
  for (const key of rowOrder()) {
    const def = TABLES[key];
    const tableId = ids[`table:${key}`];
    const have = new Map();
    for (let after; ; ) {
      const page = await api.get(`/v1/tables/${tableId}/rows?limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`);
      for (const r of page.rows ?? []) have.set(r.values?.[def.title], r.id);
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    for (const row of def.rows) {
      if (have.has(row.key)) {
        ids[`row:${key}/${row.key}`] = have.get(row.key);
        continue;
      }
      const values = Object.fromEntries(
        Object.entries(row.values).map(([col, v]) => {
          if (!v?.ref) return [col, v];
          const target = ids[`row:${v.ref}`];
          if (!target) throw new Error(`core seed: row ${key}/${row.key}: ${v.ref} is not created yet`);
          return [col, target];
        }),
      );
      ids[`row:${key}/${row.key}`] = (await api.post(`/v1/tables/${tableId}/rows`, { values })).id;
    }
  }

  // connector on the mocks
  const wanted = connector(mocksUrl);
  let con = (await api.get(`/v1/workspaces/${ws}/connectors`)).find((c) => c.key === wanted.key);
  if (!con) con = await api.post(`/v1/workspaces/${ws}/connectors`, wanted);
  ids[`connector:${wanted.key}`] = con.id;
  const ops = new Set((await api.get(`/v1/connectors/${con.id}/operations`)).map((o) => o.key));
  for (const op of connectorOperations()) if (!ops.has(op.key)) await api.post(`/v1/connectors/${con.id}/operations`, op);

  // function
  let fn = (await api.get(`/v1/workspaces/${ws}/functions`)).find((f) => f.key === FUNCTION_DEF.key);
  if (!fn) fn = await api.post(`/v1/workspaces/${ws}/functions`, { key: FUNCTION_DEF.key, name: FUNCTION_DEF.name, description: FUNCTION_DEF.description });
  ids[`function:${FUNCTION_DEF.key}`] = fn.id;
  if (!fn.publishedVersionId) {
    const draft = await api.post(`/v1/functions/${fn.id}/draft`);
    await api.put(`/v1/function-versions/${draft.id}`, { inputSchema: FUNCTION_DEF.inputSchema, outputSchema: FUNCTION_DEF.outputSchema, code: FUNCTION_DEF.code, tests: FUNCTION_DEF.tests });
    const report = await api.post(`/v1/function-versions/${draft.id}/test`);
    if (!report.ok) throw new Error(`core seed: function ${FUNCTION_DEF.key}: embedded tests fail`);
    await api.post(`/v1/function-versions/${draft.id}/publish`, {});
  }

  // form
  let form = (await api.get(`/v1/workspaces/${ws}/forms`)).find((f) => f.key === FORM_DEF.key);
  if (!form) form = await api.post(`/v1/workspaces/${ws}/forms`, { key: FORM_DEF.key, name: FORM_DEF.name, description: FORM_DEF.description, tableId: ids[`table:${FORM_DEF.table}`] });
  ids[`form:${FORM_DEF.key}`] = form.id;
  if (!form.publishedVersionId) {
    const draft = await api.post(`/v1/forms/${form.id}/draft`);
    await api.put(`/v1/form-versions/${draft.id}`, { definition: FORM_DEF.definition });
    const report = await api.post(`/v1/form-versions/${draft.id}/check`);
    if (!report.ok) throw new Error(`core seed: form ${FORM_DEF.key}: publish checks fail: ${report.problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`);
    await api.post(`/v1/form-versions/${draft.id}/publish`, {});
  }

  // rule
  let rule = (await api.get(`/v1/workspaces/${ws}/rules`)).find((r) => r.key === RULE_DEF.key);
  let detail = rule ? await api.get(`/v1/workspaces/${ws}/rules/${rule.id}`) : null;
  if (!detail) detail = await api.post(`/v1/workspaces/${ws}/rules`, { key: RULE_DEF.key, name: RULE_DEF.name, kind: RULE_DEF.kind });
  const ruleId = detail.rule.id;
  ids[`rule:${RULE_DEF.key}`] = ruleId;
  if (!detail.versions?.length) {
    const d = RULE_DEF.definition;
    const saved = await api.put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`, { inputs: d.inputs, params: d.params, body: d.body, output: d.output, tests: d.tests });
    const errors = (saved.problems ?? []).filter((p) => p.level === 'error');
    if (errors.length) throw new Error(`core seed: rule ${RULE_DEF.key}: draft has errors: ${errors.map((p) => `${p.code} ${p.message}`).join('; ')}`);
    const run = await api.post(`/v1/workspaces/${ws}/rules/${ruleId}/draft/tests/run`);
    if (run.failed > 0) throw new Error(`core seed: rule ${RULE_DEF.key}: tests fail`);
    await api.post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`, { effectiveFrom: RULE_EFFECTIVE_FROM });
  }

  // workflows
  const R = {
    table: (k) => ids[`table:${k}`],
    fn: (k) => ids[`function:${k}`],
    form: (k) => ids[`form:${k}`],
  };
  const existing = await api.get(`/v1/workspaces/${ws}/workflows`);
  for (const w of WORKFLOWS) {
    const def = w.build(R);
    parseBinding(def.binding);
    const found = existing.find((x) => x.key === w.key && !x.archivedAt);
    if (found?.publishedVersionId) {
      ids[`workflow:${w.key}`] = found.id;
      continue;
    }
    let workflowId = found?.id;
    if (!workflowId) workflowId = (await api.post(`/v1/tables/${R.table(w.table)}/workflows`, def.binding)).workflowId;
    const wf = await api.get(`/v1/workflows/${workflowId}`);
    const draft = (wf.versions ?? []).find((v) => v.status === 'draft');
    if (!draft) throw new Error(`core seed: workflow ${w.key}: no draft version to build in`);
    const base = `/v1/workflow-versions/${draft.id}`;
    const graph = await api.get(base);
    for (const e of graph.emitters ?? []) await api.del(`/v1/emitters/${e.id}`);
    for (const t of graph.timers ?? []) await api.del(`/v1/timers/${t.id}`);
    for (const t of graph.transitions ?? []) await api.del(`/v1/transitions/${t.id}`);
    for (const s of graph.states ?? []) await api.del(`/v1/states/${s.id}`);
    for (const s of def.states) await api.post(`${base}/states`, s);
    const tid = new Map();
    for (const t of def.transitions) tid.set(t.key, (await api.post(`${base}/transitions`, transitionBody(t))).id);
    for (const e of def.emitters) await api.post(`${base}/emitters`, e);
    for (const t of def.timers) await api.post(`${base}/timers`, t);
    for (const t of def.transitions) await api.put(`/v1/transitions/${tid.get(t.key)}/access`, accessBody(t));
    const verdict = await api.post(`${base}/validate`, {});
    const problems = (Array.isArray(verdict) ? verdict : (verdict?.problems ?? [])).filter((p) => p.level === 'error');
    if (problems.length) throw new Error(`core seed: workflow ${w.key} is not valid: ${problems.slice(0, 12).map((p) => `${p.code} at ${p.path}: ${p.message}`).join('; ')}`);
    await api.post(`${base}/publish`, {});
    ids[`workflow:${w.key}`] = workflowId;
  }
  log(`core seed done: ${Object.keys(TABLES).length} tables, ${WORKFLOWS.length} workflows`);
  return ids;
}
