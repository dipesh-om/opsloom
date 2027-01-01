import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture } from './__fixtures__/load.ts';
import { draftOnlyIds, draftStub, withoutDraftOnly } from './draft-only.ts';
import { lintPackage } from './lint.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';

const withDrafts = (): PackageModel => {
  const m = structuredClone(parsePackage(loadFixture()).model);
  m.workflows.draft_flow = draftStub.workflow({ key: 'draft_flow', name: 'Draft flow' });
  m.forms.draft_form = draftStub.form({ key: 'draft_form', name: 'Draft form' });
  m.functions.draft_fn = draftStub.function({ key: 'draft_fn', name: 'Draft function' });
  m.rules.draft_rule = draftStub.rule({ key: 'draft_rule', name: 'Draft rule' });
  return m;
};

describe('[platform] draft-only objects', () => {
  it('a draft-only workflow, form, function and rule are written with status: draft-only and read back without an error', () => {
    const files = renderPackage(withDrafts());
    for (const p of ['workflows/draft_flow/workflow.yaml', 'forms/draft_form.yaml', 'functions/draft_fn/function.yaml', 'rules/draft_rule/rule.yaml']) {
      assert.match(files.get(p) ?? '', /^status: draft-only$/m, p);
    }
    const back = parsePackage(files);
    assert.deepEqual(back.issues.filter((i) => i.severity === 'error'), []);
    assert.deepEqual([...draftOnlyIds(back.model)].sort(), ['form:draft_form', 'function:draft_fn', 'rule:draft_rule', 'workflow:draft_flow']);
  });

  it('lint warns unpublished_object for each one and never errors', () => {
    const issues = lintPackage(withDrafts());
    assert.deepEqual(issues.filter((i) => i.severity === 'error'), []);
    assert.deepEqual(
      issues.filter((i) => i.code === 'unpublished_object').map((i) => [i.path, i.severity]).sort(),
      [['forms/draft_form.yaml', 'warning'], ['functions/draft_fn/function.yaml', 'warning'], ['rules/draft_rule/rule.yaml', 'warning'], ['workflows/draft_flow/workflow.yaml', 'warning']],
    );
  });

  it('a package with no draft-only object has no unpublished_object warning', () => {
    assert.deepEqual(lintPackage(structuredClone(parsePackage(loadFixture()).model)).filter((i) => i.code === 'unpublished_object'), []);
  });

  it('withoutDraftOnly drops them, and the objects of the same keys on the other side', () => {
    const m = withDrafts();
    const out = withoutDraftOnly(m);
    for (const bag of [out.workflows, out.forms, out.functions, out.rules]) assert.ok(!Object.keys(bag).some((k) => k.startsWith('draft_')));
    assert.ok(out.forms.receive_form);
    const other = structuredClone(parsePackage(loadFixture()).model);
    assert.ok(!withoutDraftOnly(other, new Set(['form:receive_form'])).forms.receive_form);
    assert.ok(other.forms.receive_form, 'the input is not changed');
  });
});
