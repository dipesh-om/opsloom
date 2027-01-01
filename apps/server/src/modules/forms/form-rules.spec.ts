import type { RuleDefinition } from '@wb/types';
import { publishedRuleVersions } from '../rules/rule-explain.service';
import { computedColumnReads, formRules, markServerOnly, rulesVersionOf, calledKey, dateOfValue, FormCallerChecks, formAsOf, formCalledRuleProblems, formCallerProblems, formExprs, formRuleRefs, formRuleRoots } from './form-rules';

jest.mock('../rules/rule-explain.service', () => ({ ...jest.requireActual('../rules/rule-explain.service'), publishedRuleVersions: jest.fn() }));

const CALL = { rule: ['expense_allowance', { grade: { var: 'form.grade' } }] };
const DEFINITION = {
  schema_version: 3,
  settings: { store_at: null, submit_label: 'Submit', layout: 'single', as_of_field: 'claim_date' },
  sections: [
    {
      id: 's1',
      visible_if: { '==': [1, 1] },
      fields: [
        { key: 'grade', type: 'text' },
        { key: 'claim_date', type: 'date' },
        { key: 'justification', type: 'text', required_if: { '>': [{ var: 'form.amount' }, CALL] } },
        { key: 'cap', type: 'computed', rules: { expression: CALL } },
        { key: 'lines', type: 'group', fields: [{ key: 'qty', type: 'number', visible_if: { '<': [{ var: 'item.qty' }, { rule: ['line_cap', {}, { version: 2 }] }] } }] },
      ],
    },
  ],
  actions: [{ id: 'a1', when: { '==': [1, 1] } }],
};

const def = (inputs: RuleDefinition['inputs']): RuleDefinition => ({ kind: 'expression', inputs, params: {}, body: 1, output: { type: 'number' }, tests: [] }) as never;

describe('[rules] forms: where a definition calls rules', () => {
  it('[rules] formExprs lists conditions, computed expressions (also in a group) and action conditions', () => {
    const paths = formExprs(DEFINITION).map((e) => e.path);
    expect(paths).toEqual([
      'sections.s1.visible_if',
      'sections.s1.fields.justification.required_if',
      'sections.s1.fields.cap.rules.expression',
      'sections.s1.fields.lines.fields.qty.visible_if',
      'actions.a1.when',
    ]);
  });

  it('[rules] formRuleRefs gives one usage per call with its pin; formRuleRoots the distinct rules', () => {
    const refs = formRuleRefs(DEFINITION);
    expect(refs.map((r) => [r.ruleKey, r.pin])).toEqual([
      ['expense_allowance', null],
      ['expense_allowance', null],
      ['line_cap', 2],
    ]);
    expect(refs[0]!.path.startsWith('sections.s1.fields.justification.required_if')).toBe(true);
    expect(formRuleRoots(DEFINITION)).toEqual([{ key: 'expense_allowance' }, { key: 'line_cap', version: 2 }]);
  });

  it('[rules] a malformed definition yields what it can read and never throws', () => {
    expect(formExprs(null)).toEqual([]);
    expect(formExprs({ sections: [null, { id: 'x', fields: 'no' }], actions: 3 })).toEqual([]);
    expect(formRuleRefs({})).toEqual([]);
  });
});

describe('[rules] forms: the date the rules are read as of', () => {
  const now = new Date('2026-09-27T20:00:00Z');
  const d = { settings: { as_of_field: 'claim_date' }, sections: [{ fields: [{ key: 'claim_date', type: 'date' }, { key: 'at', type: 'datetime' }] }] };

  it('[rules] without as_of_field the date is today in the workspace zone', () => {
    expect(formAsOf({ sections: d.sections }, '2026-01-01', 'Asia/Kolkata', now)).toBe('2026-09-28');
    expect(formAsOf({ settings: { as_of_field: null }, sections: d.sections }, '2026-01-01', 'UTC', now)).toBe('2026-09-27');
  });

  it('[rules] as_of_field picks the date of the submitted value', () => {
    expect(formAsOf(d, '2026-03-01', 'UTC', now)).toBe('2026-03-01');
  });

  it('[rules] a datetime is read in the workspace zone', () => {
    const dt = { settings: { as_of_field: 'at' }, sections: d.sections };
    expect(formAsOf(dt, '2026-03-01T20:00:00Z', 'Asia/Kolkata', now)).toBe('2026-03-02');
    expect(formAsOf(dt, '2026-03-01T20:00:00Z', 'UTC', now)).toBe('2026-03-01');
  });

  it('[rules] a missing, invalid or non-date field falls back to today', () => {
    expect(formAsOf(d, undefined, 'UTC', now)).toBe('2026-09-27');
    expect(formAsOf(d, '2026-02-31', 'UTC', now)).toBe('2026-09-27');
    expect(formAsOf(d, 20260301, 'UTC', now)).toBe('2026-09-27');
    expect(formAsOf({ settings: { as_of_field: 'gone' }, sections: d.sections }, '2026-03-01', 'UTC', now)).toBe('2026-09-27');
    expect(formAsOf({ settings: { as_of_field: 'x' }, sections: [{ fields: [{ key: 'x', type: 'text' }] }] }, '2026-03-01', 'UTC', now)).toBe('2026-09-27');
  });

  it('[rules] a datetime is parsed as the validator does: a space, an offset, no zone (UTC), padding', () => {
    const dt = { settings: { as_of_field: 'at' }, sections: [{ fields: [{ key: 'at', type: 'datetime' }] }] };
    expect(formAsOf(dt, '2026-03-01 20:00', 'Asia/Kolkata', now)).toBe('2026-03-02');
    expect(formAsOf(dt, '2026-03-01T20:00:00', 'UTC', now)).toBe('2026-03-01');
    expect(formAsOf(dt, '2026-03-01T23:30:00-05:00', 'UTC', now)).toBe('2026-03-02');
    expect(formAsOf(dt, ' 2026-03-01T20:00:00Z ', 'UTC', now)).toBe('2026-03-01');
    expect(formAsOf(dt, '2026-03-01T20', 'UTC', now)).toBe('2026-09-27'); // not accepted by the validator: today
    expect(dateOfValue('datetime', '2026-03-01 20:00', 'Asia/Kolkata')).toBe('2026-03-02');
    expect(dateOfValue('datetime', '2026-03-01T20', 'UTC')).toBeNull();
  });

  it('[rules] dateOfValue reads a cleaned value the same way', () => {
    expect(dateOfValue('date', '2026-03-01', 'UTC')).toBe('2026-03-01');
    expect(dateOfValue('datetime', '2026-03-01T20:00:00Z', 'Asia/Kolkata')).toBe('2026-03-02');
    expect(dateOfValue('date', null, 'UTC')).toBeNull();
    expect(dateOfValue('date', 'nope', 'UTC')).toBeNull();
  });
});

describe('[rules] forms: the caller check of a new rule version', () => {
  const next = (inputs: RuleDefinition['inputs'], previous: RuleDefinition['inputs'] | null) => ({
    ruleId: 'r',
    key: 'expense_allowance',
    versionNo: 2,
    definition: def(inputs),
    asOf: '2026-10-01',
    previous: previous === null ? null : def(previous),
  });

  it('[rules] a call that does not bind a new required input is a break', () => {
    const p = formCallerProblems(DEFINITION, next({ grade: { type: 'text', required: true }, region: { type: 'text', required: true } }, { grade: { type: 'text', required: true } }));
    expect(p.map((x) => x.code)).toContain('missing_input');
    expect(p[0]!.path!.startsWith('sections.s1.fields.')).toBe(true);
  });

  it('[rules] an input the call binds that the new version dropped is a break; a pinned call is not checked', () => {
    const p = formCallerProblems(DEFINITION, next({}, { grade: { type: 'text', required: true } }));
    expect(p.filter((x) => x.code === 'unknown_input').length).toBeGreaterThan(0);
    const pinned = { ...DEFINITION, sections: [{ id: 's', fields: [{ key: 'a', type: 'number', visible_if: { rule: ['expense_allowance', { grade: 1 }, { version: 1 }] } }] }] };
    expect(formCallerProblems(pinned, next({}, null))).toEqual([]);
  });

  it('[rules] a compatible new version is no break', () => {
    expect(formCallerProblems(DEFINITION, next({ grade: { type: 'text', required: true } }, { grade: { type: 'text', required: true } }))).toEqual([]);
  });
});

describe('[rules] forms: the publish check of the rules a definition calls', () => {
  const published = (inputs: RuleDefinition['inputs']) => [{ versionNo: 1, definition: def(inputs) }];
  const grade = { grade: { type: 'text', required: true } } as RuleDefinition['inputs'];

  it('[rules] a rule with no published version is a problem at the call (any, or the pinned one)', () => {
    const p = formCalledRuleProblems(DEFINITION, new Map([[calledKey('expense_allowance', null), published(grade)]]));
    expect(p.map((x) => x.message)).toEqual(['Rule "line_cap" has no published version 2']);
    expect(p[0]!.path.startsWith('sections.s1.fields.lines.fields.qty.visible_if')).toBe(true);
    const none = formCalledRuleProblems(DEFINITION, new Map());
    expect(none.map((x) => x.message)).toContain('Rule "expense_allowance" has no published version');
  });

  it('[rules] a followed call must bind the inputs of the newest version: unknown and missing inputs are problems', () => {
    const versions = new Map([
      [calledKey('expense_allowance', null), published({ region: { type: 'text', required: true } } as RuleDefinition['inputs'])],
      [calledKey('line_cap', 2), published({})],
    ]);
    const p = formCalledRuleProblems(DEFINITION, versions);
    expect(p.some((x) => x.message.includes('"region"'))).toBe(true);
    expect(p.some((x) => x.message.includes('"grade"'))).toBe(true);
    // all paths are in the form, and each problem is reported once
    expect(new Set(p.map((x) => `${x.path}|${x.message}`)).size).toBe(p.length);
  });

  it('[rules] a definition whose calls all bind has no problems; a form with no calls has none', () => {
    const versions = new Map([
      [calledKey('expense_allowance', null), published(grade)],
      [calledKey('line_cap', 2), published({})],
    ]);
    expect(formCalledRuleProblems(DEFINITION, versions)).toEqual([]);
    expect(formCalledRuleProblems({ sections: [] }, new Map())).toEqual([]);
  });
});

describe('[rules] forms: a called code rule is refused', () => {
  const code = { kind: 'code', inputs: {}, params: {}, body: 'return 1', output: { type: 'number' }, tests: [] } as never as RuleDefinition;
  const ver = (definition: RuleDefinition) => [{ versionNo: 1, definition }];
  it('[rules] a followed or pinned call of a code rule is a problem at the call', () => {
    const versions = new Map([
      [calledKey('expense_allowance', null), ver(code)],
      [calledKey('line_cap', 2), ver(code)],
    ]);
    const p = formCalledRuleProblems(DEFINITION, versions);
    expect(p.map((x) => x.message).sort()).toEqual(['Rule "expense_allowance" is a code rule, which a form cannot call', 'Rule "expense_allowance" is a code rule, which a form cannot call', 'Rule "line_cap" is a code rule, which a form cannot call'].sort());
    expect(p.every((x) => x.path.startsWith('sections.'))).toBe(true);
  });
});

describe('[rules] forms: the rules sent to a browser', () => {
  it('[rules] a code rule definition is never in the payload; expression rules are', async () => {
    const code = { kind: 'code', inputs: {}, params: {}, body: 'SECRET SOURCE', output: { type: 'number' }, tests: [] } as never as RuleDefinition;
    (publishedRuleVersions as jest.Mock).mockImplementation(async (_tx: unknown, _ws: string, ref: { key: string }) => [
      { key: ref.key, versionNo: 1, effectiveFrom: '2026-01-01', definition: ref.key === 'expense_allowance' ? code : def({}) },
    ]);
    const out = await formRules({} as never, 'ws', DEFINITION);
    expect(out.map((r) => r.key)).toEqual(['line_cap']);
    expect(JSON.stringify(out)).not.toContain('SECRET SOURCE');
  });
});

describe('[rules] forms: the caller check re-checks only published form versions', () => {
  const checked = async (rows: Record<string, { status: string }>, ids: string[]) => {
    // a tiny query-builder double: `where('id','in',...)` filters the ids, the second query reads one version
    const tx = {
      selectFrom: () => {
        const conds: [string, unknown][] = [];
        const q = {
          select: () => q,
          where: (c: string, op: string, v: unknown) => (conds.push([c, op === 'in' ? v : v]), q),
          execute: async () => Object.entries(rows).filter(([id, r]) => (conds.find((c) => c[0] === 'id') ? (conds.find((c) => c[0] === 'id')![1] as string[]).includes(id) : true) && r.status === 'published').map(([id]) => ({ id })),
          executeTakeFirst: async () => {
            const id = conds.find((c) => c[0] === 'id')![1] as string;
            return rows[id] ? { definition: DEFINITION, status: rows[id]!.status } : undefined;
          },
        };
        return q;
      },
    };
    const check = new FormCallerChecks({ register: () => undefined } as never);
    const usages = ids.map((consumerId) => ({ consumerKind: 'form_version', consumerId, consumerPath: 'x' }));
    return check.versions(tx as never, 'ws', usages as never, { ruleId: 'r', key: 'expense_allowance', versionNo: 2, definition: def({ region: { type: 'text', required: true } } as never), asOf: '2026-10-01', previous: def({ grade: { type: 'text', required: true } } as never) } as never);
  };

  it('[rules] an archived version does not break a rule publish; a published one does', async () => {
    const out = await checked({ a: { status: 'archived' }, p: { status: 'published' } }, ['a', 'p']);
    expect(out.map((b) => b.id)).toEqual(['p']);
  });

  it('[rules] archived versions do not count toward the limit', async () => {
    const ids = Array.from({ length: 205 }, (_, i) => `v${i}`);
    const rows = Object.fromEntries(ids.map((id) => [id, { status: 'archived' }]));
    expect(await checked(rows, ids)).toEqual([]);
  });
});

describe('[rules] forms: save on change and server-only computed fields', () => {
  const def = (extra: unknown[]) => ({
    sections: [
      {
        id: 's1',
        fields: [{ key: 'pay', type: 'number', column: 'salary' }, { key: 'grade', type: 'text' }, ...extra],
      },
    ],
  });
  const viaForm = { key: 'cap', type: 'computed', rules: { expression: { rule: ['allowance', { amount: { var: 'form.pay' } }] } } };
  const viaRow = { key: 'tax', type: 'computed', rules: { expression: { '+': [{ var: ['row.bonus', 0] }, 1] } } };
  const plain = { key: 'plain', type: 'computed', rules: { expression: { '+': [{ var: 'form.grade' }, 1] } } };

  it('[rules] computedColumnReads maps form.<bound field> and row.<column> to columns; a run-local field reads none', () => {
    const reads = computedColumnReads(def([viaForm, viaRow, plain]));
    expect([...(reads.get('cap') ?? [])]).toEqual(['salary']);
    expect([...(reads.get('tax') ?? [])]).toEqual(['bonus']);
    expect(reads.has('plain')).toBe(false);
  });

  it('[rules] markServerOnly flags the computed fields that read a hidden column and drops a client-sent flag elsewhere', () => {
    const input = def([viaForm, viaRow, { ...plain, serverOnly: true }]);
    const out = markServerOnly(input as { sections: { fields: { key: string; serverOnly?: boolean }[] }[] }, new Set(['salary']));
    const by = (k: string) => (out.sections[0]!.fields as { key: string; serverOnly?: boolean }[]).find((f) => f.key === k)!;
    expect(by('cap').serverOnly).toBe(true);
    expect(by('tax').serverOnly).toBeUndefined();
    expect(by('plain').serverOnly).toBeUndefined();
    const one = def([viaForm]) as { sections: { fields: { key: string; serverOnly?: boolean }[] }[] };
    expect(markServerOnly(one, new Set()).sections[0]!.fields).toEqual(one.sections[0]!.fields);
  });

  it('[rules] computed fields inside a group are read and marked server-only too, and a client flag on one is stripped', () => {
    const grp = (subs: unknown[]) => ({ sections: [{ id: 's1', fields: [{ key: 'pay', type: 'number', column: 'salary' }, { key: 'g', type: 'group', fields: subs }] }] });
    const input = grp([viaForm, { ...plain, serverOnly: true }]);
    expect([...(computedColumnReads(input).get('cap') ?? [])]).toEqual(['salary']);
    const out = markServerOnly(input as never, new Set(['salary'])) as unknown as { sections: { fields: { key: string; fields?: { key: string; serverOnly?: boolean }[] }[] }[] };
    const subs = out.sections[0]!.fields[1]!.fields!;
    expect(subs.find((f) => f.key === 'cap')!.serverOnly).toBe(true);
    expect(subs.find((f) => f.key === 'plain')!.serverOnly).toBeUndefined();
  });

  it('[rules] markServerOnly returns the same definition when nothing changes', () => {
    const d = def([viaForm]);
    expect(markServerOnly(d as { sections: { fields: { key: string; serverOnly?: boolean }[] }[] }, new Set(['other']))).toBe(d);
  });

  it('[rules] rulesVersionOf is stable, order independent and changes with a version', () => {
    const a = rulesVersionOf([{ key: 'a', versionNo: 1 }, { key: 'b', versionNo: 2 }]);
    expect(rulesVersionOf([{ key: 'b', versionNo: 2 }, { key: 'a', versionNo: 1 }])).toBe(a);
    expect(rulesVersionOf([{ key: 'a', versionNo: 2 }, { key: 'b', versionNo: 2 }])).not.toBe(a);
  });
});
