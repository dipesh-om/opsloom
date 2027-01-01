import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withInflowSecretRef } from './__fixtures__/load.ts';
import { parse as parseYamlLib } from 'yaml';
import { z } from 'zod';
import { locateFile } from './layout.ts';
import type { FileKind } from './model.ts';
import { parsePackage } from './parse.ts';
import { FILE_SCHEMAS } from './schemas/index.ts';
import { renderPackage } from './render.ts';

const codes = (files: Map<string, string>) => parsePackage(files).issues.map((i) => i.code);

describe('[platform] parsePackage', () => {
  it('parsePackage reports unknown_file for a path outside the layout', () => {
    const files = loadFixture();
    files.set('notes/todo.md', 'x\n');
    files.set('tables/vehicles/extra.yaml', 'a: 1\n');
    const issues = parsePackage(files).issues.filter((i) => i.code === 'unknown_file');
    assert.deepEqual(issues.map((i) => i.path).sort(), ['notes/todo.md', 'tables/vehicles/extra.yaml']);
  });

  it('parsePackage reports schema_invalid with file path and field path', () => {
    const files = loadFixture();
    const path = 'tables/car_handovers/table.yaml';
    files.set(path, files.get(path)!.replace('type: number', 'type: bogus'));
    const issues = parsePackage(files).issues.filter((i) => i.code === 'schema_invalid');
    assert.equal(issues.length, 1);
    assert.match(issues[0]!.path, /^tables\/car_handovers\/table\.yaml#columns\.\d+\.type$/);
    assert.equal(issues[0]!.severity, 'error');
  });

  it('parsePackage reports key_mismatch when tables/foo/table.yaml says key: bar', () => {
    const files = loadFixture();
    files.set('tables/foo/table.yaml', files.get('tables/fee_schemes/table.yaml')!.replace('key: fee_schemes', 'key: bar'));
    files.set('tables/foo/access.yaml', files.get('tables/fee_schemes/access.yaml')!);
    const issues = parsePackage(files).issues;
    assert.deepEqual(issues.filter((i) => i.code === 'key_mismatch').map((i) => i.path), ['tables/foo/table.yaml']);
  });

  it('rows.yaml and rows.csv both present is rows_both_formats', () => {
    const files = loadFixture();
    assert.ok(files.has('tables/fee_schemes/rows.yaml'));
    files.set('tables/fee_schemes/rows.csv', 'scheme,daily_fee\nslab_x,1\n');
    assert.ok(codes(files).includes('rows_both_formats'));
  });

  it('a uuid anywhere in a file is id_in_file', () => {
    const files = loadFixture();
    const path = 'forms/receive_form.yaml';
    files.set(path, files.get(path)!.replace('name: ', 'description: 0b1f6a3e-9c1d-4e55-8a52-6f0f2d4c7b11\nname: '));
    const issues = parsePackage(files).issues.filter((i) => i.code === 'id_in_file');
    assert.deepEqual(issues.map((i) => i.path), [path]);
  });

  it('function usedBy is ignored on parse and regenerated on render', () => {
    const files = loadFixture();
    const path = 'functions/odo_check/function.yaml';
    assert.match(files.get(path)!, /usedBy:\n  - transition:car_handover\.receive\n/);
    files.set(path, files.get(path)!.replace('transition:car_handover.receive', 'bogus:nothing'));
    const { model, issues } = parsePackage(files);
    assert.deepEqual(issues, []);
    assert.equal(model.functions.odo_check!.meta.usedBy, undefined);
    assert.equal(renderPackage(model).get(path), loadFixture().get(path));
  });

  it('a missing required file is missing_file and a bundle without its main file is skipped', () => {
    const files = loadFixture();
    files.delete('tables/car_handovers/access.yaml');
    files.delete('functions/odo_check/function.yaml');
    const { model, issues } = parsePackage(files);
    assert.deepEqual(issues.filter((i) => i.code === 'missing_file').map((i) => i.path).sort(), ['functions/odo_check/function.yaml', 'tables/car_handovers/access.yaml']);
    assert.equal(model.functions.odo_check, undefined);
    assert.equal(model.tables.car_handovers, undefined);
  });

  it('a syntax error is yaml_syntax with the file path and rows on an operational table is rows_not_config', () => {
    const files = loadFixture();
    files.set('forms/receive_form.yaml', 'key: [unclosed\n');
    files.set('tables/car_handovers/rows.yaml', 'rows: []\n');
    const { issues } = parsePackage(files);
    assert.ok(issues.some((i) => i.code === 'yaml_syntax' && i.path === 'forms/receive_form.yaml'));
    assert.ok(issues.some((i) => i.code === 'rows_not_config' && i.path === 'tables/car_handovers/rows.yaml'));
  });

  it('a secret is only a {secret: NAME} reference', () => {
    const files = loadFixture();
    const path = 'connectors/crm/connector.yaml';
    files.set(path, files.get(path)!.replace('secret: CRM_KEY', 'secret: crm-key-value'));
    assert.ok(parsePackage(files).issues.some((i) => i.code === 'schema_invalid' && i.path.startsWith(`${path}#secret`)));
  });
});

describe('[platform] an inflow connection with a secret ref', () => {
  const PATH = 'inflows/crm_leads/connection.yaml';
  const variant = () => renderPackage(withInflowSecretRef(structuredClone(parsePackage(loadFixture()).model)));

  it('renders the credential as a {secret: NAME} reference and parses back to the same file', () => {
    const files = variant();
    assert.equal(files.get(PATH), 'connector: rest\nname: CRM leads\nconfig:\n  baseUrl: https://crm.example.test\nsecret:\n  secret: CRM_KEY\n');
    const back = parsePackage(files);
    assert.deepEqual(back.issues, []);
    assert.deepEqual(back.model.inflows.crm_leads!.connection.secret, { secret: 'CRM_KEY' });
    assert.equal(renderPackage(back.model).get(PATH), files.get(PATH));
  });

  it('refuses a credential written as a value there', () => {
    const files = variant();
    files.set(PATH, files.get(PATH)!.replace('secret: CRM_KEY', 'secret: crm-key-value'));
    assert.ok(parsePackage(files).issues.some((i) => i.code === 'schema_invalid' && i.path.startsWith(`${PATH}#secret`)));
  });
});

describe('[platform] parsePackage strictness and file names', () => {
  /** every object node of every yaml file of the fixture, as [file, kind, path inside the file] */
  const objectNodes = (): Array<{ file: string; kind: FileKind; at: Array<string | number>; doc: unknown }> => {
    const out: Array<{ file: string; kind: FileKind; at: Array<string | number>; doc: unknown }> = [];
    for (const [file, text] of loadFixture()) {
      const loc = locateFile(file);
      if (loc === null || !file.endsWith('.yaml') || !(loc.kind in FILE_SCHEMAS)) continue;
      const doc = parseYamlLib(text);
      const walk = (n: unknown, at: Array<string | number>): void => {
        if (Array.isArray(n)) n.forEach((x, i) => walk(x, [...at, i]));
        else if (n !== null && typeof n === 'object') {
          out.push({ file, kind: loc.kind as FileKind, at, doc });
          for (const [k, v] of Object.entries(n)) walk(v, [...at, k]);
        }
      };
      walk(doc, []);
    }
    return out;
  };
  /** objects that are free-form by design (json-logic, json values, key-to-value maps) */
  const FREE_FORM = /(^|\.)(authConfig|query|response|expect|expression|scopes|inputs|runVariablesSchema|position|headers|input|config|params|body|rows|attributes|inputSchema)(\.|$)/;

  it('an unknown key anywhere in a file is schema_invalid', () => {
    const accepted: string[] = [];
    for (const { file, kind, at, doc } of objectNodes()) {
      const copy = structuredClone(doc) as any;
      let node = copy;
      for (const k of at) node = node[k];
      node.bogus_key = 1;
      if (FILE_SCHEMAS[kind].safeParse(copy).success) accepted.push(`${file}#${at.join('.')}`);
    }
    assert.deepEqual(accepted.filter((a) => !FREE_FORM.test(a.split('#')[1]!)), []);
  });

  it('an unknown key in onPrecheckFailure is schema_invalid', () => {
    const doc = parseYamlLib(loadFixture().get('workflows/car_handover/transitions/receive.yaml')!) as Record<string, unknown>;
    const t = { ...doc, onPrecheckFailure: { notify: [], bogus: 1 } };
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, onPrecheckFailure: { notify: [] } }).success, true);
    assert.equal(FILE_SCHEMAS.transition.safeParse(t).success, false);
  });

  it('a for_each effect may leave out table; other kinds need one; an unknown key in the inner effect is schema_invalid', () => {
    const doc = parseYamlLib(loadFixture().get('workflows/car_handover/transitions/receive.yaml')!) as Record<string, unknown>;
    const inner = { key: 'c', kind: 'create_row', table: 'fee_schemes', values: { daily_fee: '{{item.fee}}' } };
    const loop = { key: 'each', kind: 'for_each', over: 'transforms.plan.items', effect: inner };
    const parsed = FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [loop] });
    assert.equal(parsed.success, true);
    if (parsed.success) assert.equal((parsed.data as any).commitEffects[0].table, '');
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [{ ...loop, table: '' }] }).success, true);
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [{ ...loop, table: 'fee_schemes' }] }).success, false);
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [{ ...inner, table: undefined }] }).success, false);
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [{ ...loop, effect: { ...inner, bogus: 1 } }] }).success, false);
    assert.equal(FILE_SCHEMAS.transition.safeParse({ ...doc, commitEffects: [{ ...loop, effect: loop }] }).success, false);
  });

  it('no object in any generated JSON Schema accepts unknown keys', () => {
    const open: string[] = [];
    const walk = (n: unknown, at: string): void => {
      if (Array.isArray(n)) n.forEach((x, i) => walk(x, `${at}[${i}]`));
      else if (n !== null && typeof n === 'object') {
        const o = n as Record<string, unknown>;
        if (o.type === 'object' && typeof o.properties === 'object' && o.additionalProperties !== false) open.push(at);
        for (const [k, v] of Object.entries(o)) walk(v, `${at}.${k}`);
      }
    };
    for (const [kind, s] of Object.entries(FILE_SCHEMAS)) walk(z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }), kind);
    assert.deepEqual(open, []);
  });

  it('a function ref in a file must have versionId null', () => {
    const files = loadFixture();
    const path = 'workflows/car_handover/transitions/receive.yaml';
    assert.match(files.get(path)!, /versionId: null/);
    files.set(path, files.get(path)!.replace('versionId: null', 'versionId: v7'));
    assert.ok(parsePackage(files).issues.some((i) => i.code === 'schema_invalid' && i.path.startsWith(path)));
  });

  it('csv numbers must be strict decimals and a BOM is ignored', () => {
    for (const bad of [' 5', '0x10', '1,5', 'Infinity', ' ']) {
      const files = loadFixture();
      files.delete('tables/fee_schemes/rows.yaml');
      files.set('tables/fee_schemes/rows.csv', `scheme,daily_fee\nslab_x,"${bad}"\n`);
      const issue = parsePackage(files).issues.find((i) => i.code === 'csv_invalid');
      assert.equal(issue?.path, 'tables/fee_schemes/rows.csv', bad);
    }
    const files = loadFixture();
    files.delete('tables/fee_schemes/rows.yaml');
    files.set('tables/fee_schemes/rows.csv', '﻿scheme,daily_fee\nslab_x,-1.5e2\n');
    const r = parsePackage(files);
    assert.deepEqual(r.issues, []);
    assert.deepEqual(r.model.tables.fee_schemes!.rows!.rows, [{ scheme: 'slab_x', daily_fee: -150 }]);
  });

  it('a uuid is id_in_file even next to word characters', () => {
    const u = '0b1f6a3e-9c1d-4e55-8a52-6f0f2d4c7b11';
    for (const text of [`col_${u}`, `x${u}`, `${u}a`, `${u}_z`]) {
      const files = loadFixture();
      files.set('functions/odo_check/index.js', `// ${text}\n`);
      assert.ok(parsePackage(files).issues.some((i) => i.code === 'id_in_file' && i.path === 'functions/odo_check/index.js'), text);
    }
  });

  it('keys that differ only in case are key_case_collision', () => {
    const files = loadFixture();
    files.set('forms/Receive_Form.yaml', files.get('forms/receive_form.yaml')!.replace('key: receive_form', 'key: Receive_Form'));
    files.set('tables/Fee_Schemes/access.yaml', files.get('tables/fee_schemes/access.yaml')!);
    const issues = parsePackage(files).issues.filter((i) => i.code === 'key_case_collision');
    assert.deepEqual(issues.map((i) => i.path).sort(), ['forms/Receive_Form.yaml', 'tables/Fee_Schemes']);
  });

  it('Windows reserved names are not valid keys', () => {
    for (const k of ['con', 'NUL', 'Com1', 'lpt9', 'aux', 'prn']) {
      const files = loadFixture();
      files.set(`forms/${k}.yaml`, 'x: 1\n');
      assert.ok(parsePackage(files).issues.some((i) => i.code === 'unknown_file' && i.path === `forms/${k}.yaml`), k);
    }
  });
});

describe('[platform] renderPackage refuses what a file layout cannot hold', () => {
  it('renderPackage throws for keys that collide in case', () => {
    const m = parsePackage(loadFixture()).model;
    m.forms.Receive_Form = { ...m.forms.receive_form!, key: 'Receive_Form' };
    assert.throws(() => renderPackage(m), TypeError);
  });
  it('renderPackage throws for a Windows reserved key', () => {
    const m = parsePackage(loadFixture()).model;
    m.forms.con = { ...m.forms.receive_form!, key: 'con' };
    assert.throws(() => renderPackage(m), TypeError);
  });
  it('renderPackage throws when rows are set on a table that is not config data', () => {
    const m = parsePackage(loadFixture()).model;
    m.tables.car_handovers!.rows = { rows: [] };
    assert.throws(() => renderPackage(m), TypeError);
  });
  it('config-as-code role file accepts ledger_read_owned (PAY-GAP-8b)', () => {
    const files = loadFixture();
    const path = 'workspace/roles/field_agent.yaml';
    files.set(path, 'key: field_agent\nname: Field agent\npermissions:\n  - ledger_read_owned\n');
    const r = parsePackage(files);
    assert.deepEqual(r.issues.filter((i) => i.path.startsWith(path)), []);
    assert.deepEqual(r.model.roles.field_agent?.permissions, ['ledger_read_owned']);
    files.set(path, 'key: field_agent\nname: Field agent\npermissions:\n  - ledger_read_everything\n');
    assert.equal(parsePackage(files).issues.filter((i) => i.code === 'schema_invalid' && i.path.startsWith(path)).length, 1);
  });
});

describe('[platform] an inflow mapping that matches a link column by a column of the linked table', () => {
  const PATH = 'inflows/crm_leads/mapping.yaml';
  const variant = () => {
    const model = structuredClone(parsePackage(loadFixture()).model);
    model.inflows.crm_leads!.mapping.mapping[1]!.matchBy = 'reference';
    return renderPackage(model);
  };

  it('renders matchBy as a column key and parses back to the same file', () => {
    const files = variant();
    assert.match(files.get(PATH)!, /matchBy: reference/);
    const back = parsePackage(files);
    assert.deepEqual(back.issues, []);
    assert.equal(back.model.inflows.crm_leads!.mapping.mapping[1]!.matchBy, 'reference');
    assert.equal(renderPackage(back.model).get(PATH), files.get(PATH));
  });

  it('refuses a matchBy that is not a column key', () => {
    const files = variant();
    files.set(PATH, files.get(PATH)!.replace('matchBy: reference', 'matchBy: {a: 1}'));
    assert.ok(parsePackage(files).issues.some((i) => i.code === 'schema_invalid' && i.path.startsWith(`${PATH}#mapping.1.matchBy`)));
  });
});
