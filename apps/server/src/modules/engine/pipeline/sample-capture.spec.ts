import { readsUnseenColumn, shapeAnswer } from './sample-capture.service';

describe('[engine] readsUnseenColumn (rule 6: which pre-calls may be recorded)', () => {
  const unseen = new Set(['salary']);
  test('nothing unseen: every pre-call may be recorded', () => {
    expect(readsUnseenColumn({ v: '{{row.salary}}' }, new Set())).toBe(false);
  });
  test('a template reading an unseen column, by dot or bracket, blocks the recording', () => {
    expect(readsUnseenColumn({ v: '{{row.salary}}' }, unseen)).toBe(true);
    expect(readsUnseenColumn({ v: '{{ row . salary }}' }, unseen)).toBe(true);
    expect(readsUnseenColumn({ v: '{{row["salary"]}}' }, unseen)).toBe(true);
    expect(readsUnseenColumn({ nested: { v: ['x {{row.salary}}'] } }, unseen)).toBe(true);
  });
  test('seen columns, inputs and actor reads do not block', () => {
    expect(readsUnseenColumn({ v: '{{row.vendor}}', w: '{{inputs.salary}}', a: '{{actor.id}}' }, unseen)).toBe(false);
    expect(readsUnseenColumn({ v: '{{row.salary_band}}' }, unseen)).toBe(false);
  });
  test('the whole row is unseen-tainted while some column is unseen', () => {
    expect(readsUnseenColumn({ v: '{{row}}' }, unseen)).toBe(true);
  });
});

describe('[engine] readsUnseenColumn: transitive and undeterminable reads are unsafe (ce-l1 condition on rule 6)', () => {
  const unseen = new Set(['salary']);
  const known = new Set(['vendor', 'owner', 'salary', 'total']);
  test('a path below a column (link, lookup, nested object) is a transitive read: unsafe even when the first key is visible', () => {
    expect(readsUnseenColumn({ v: '{{row.owner.salary}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{row.owner.manager.name}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{row["owner"]["email"]}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{row.owner[0]}}' }, unseen, known)).toBe(true);
  });
  test('a key that is not a column of the table cannot be judged: unsafe (system fields are not data and pass)', () => {
    expect(readsUnseenColumn({ v: '{{row.no_such_column}}' }, unseen, known)).toBe(true);
    for (const k of ['id', 'row_no', 'created_at', 'updated_at', 'created_by', 'updated_by']) expect(readsUnseenColumn({ v: `{{row.${k}}}` }, unseen, known)).toBe(false);
  });
  test('a computed key or an unparseable path is undeterminable: unsafe', () => {
    expect(readsUnseenColumn({ v: '{{row[input.k]}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{row[ input.k ].x}}' }, unseen, known)).toBe(true);
  });
  test('a plain read of a visible column stays recordable; a formula/lookup column the saver sees is theirs to see', () => {
    expect(readsUnseenColumn({ v: '{{row.vendor}}', w: '{{row.total}}' }, unseen, known)).toBe(false);
  });
  test('run.context (written by earlier transitions, maybe from a hidden column) and the whole run are undeterminable: unsafe', () => {
    expect(readsUnseenColumn({ v: '{{run.context.ssn}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{ run . context }}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{run}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{run["context"].x}}' }, unseen, known)).toBe(true);
    expect(readsUnseenColumn({ v: '{{run.context.ssn}}' }, new Set(), known)).toBe(true);
  });
  test('other run fields (id, runNo, status) and words that merely contain "run" do not block', () => {
    expect(readsUnseenColumn({ v: '{{run.id}}', w: '{{run.runNo}}', x: 'trunk {{input.run_name}} runner' }, unseen, known)).toBe(false);
  });
  test('the whole row is fine when nothing is hidden or masked', () => {
    expect(readsUnseenColumn({ v: '{{row}}' }, new Set(), known)).toBe(false);
  });
});

describe('[engine] shapeAnswer (what a sample may store of a pre-call answer)', () => {
  const map = { limit: '$.body.limit', api_token: '$.body.token', big: '$.body.big' };
  test('maps the logged status and body as calls.<key> and masks secret-looking keys', () => {
    expect(shapeAnswer({ limit: '$.body.limit', api_token: '$.body.token' }, { status: 200, output: { limit: 5, token: 'abc' } })).toEqual({ limit: 5, api_token: '•••' });
  });
  test('an answer above 64 KB is dropped, never cut', () => {
    expect(shapeAnswer(map, { status: 200, output: { limit: 1, big: 'x'.repeat(70 * 1024) } })).toBeNull();
    expect(shapeAnswer(map, { status: 200, output: { limit: 1, big: 'é'.repeat(40 * 1024) } })).toBeNull(); // bytes, not characters
  });
  test('an empty map gives an empty answer (still an object, so it is stored)', () => {
    expect(shapeAnswer({}, { status: 200, output: {} })).toEqual({});
  });
});
