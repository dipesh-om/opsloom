import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseYaml, renderYaml, sortByKey } from './canonical.ts';

describe('[platform] canonical YAML', () => {
  it('renderYaml takes a plain object of another realm and still refuses a class instance', () => {
    assert.equal(renderYaml(runInNewContext('({ b: { z: 1 }, a: 2 })'), []), 'a: 2\nb:\n  z: 1\n');
    class Box { a = 1; }
    assert.throws(() => renderYaml({ k: new Box() }, []), /not a plain object/);
  });

  it('renderYaml orders fields by fieldOrder, then remaining keys alphabetically', () => {
    assert.equal(renderYaml({ b: 1, key: 'x', a: 2 }, ['key']), 'key: x\na: 2\nb: 1\n');
  });

  it('renderYaml sorts nested keys alphabetically', () => {
    assert.equal(renderYaml({ key: 'x', o: { z: 1, a: { m: 1, b: 2 } } }, ['key']), 'key: x\no:\n  a:\n    b: 2\n    m: 1\n  z: 1\n');
  });

  it('renderYaml quotes keys that older YAML reads as booleans', () => {
    assert.equal(renderYaml({ n: 1, y: 2 }, []), '"n": 1\n"y": 2\n');
  });

  it('renderYaml output ends with exactly one LF, has no CR, and quotes strings that YAML would coerce', () => {
    const v = { a: 'yes', b: '01', c: 'null', d: 'true', e: '1e3', f: '~', g: '2026-10-16', h: '' };
    const out = renderYaml(v, []);
    assert.ok(out.endsWith('\n') && !out.endsWith('\n\n'));
    assert.ok(!out.includes('\r'));
    const back = parseYaml(out, 'x.yaml');
    assert.deepEqual(back.issues, []);
    assert.deepEqual(back.value, v);
  });

  it('parseYaml reports yaml_syntax with the path for invalid YAML', () => {
    const r = parseYaml('a: [1, 2\nb: : :', 'tables/car/table.yaml');
    assert.equal(r.issues.length > 0, true);
    assert.equal(r.issues[0]!.code, 'yaml_syntax');
    assert.equal(r.issues[0]!.path, 'tables/car/table.yaml');
    assert.equal(r.issues[0]!.severity, 'error');
  });

  it('parseYaml reports yaml_syntax for duplicate keys', () => {
    const r = parseYaml('a: 1\na: 2\n', 'x.yaml');
    assert.equal(r.issues[0]?.code, 'yaml_syntax');
  });

  it('parseYaml(renderYaml(v)) deep-equals v for nested objects, arrays, multiline strings and unicode', () => {
    const v = {
      key: 'car_handover',
      list: [{ b: 1, a: [1, 2, { c: null }] }, 'plain', 3, true, false],
      text: 'line one\nline two\n  indented\nlast',
      trailing: 'ends with newline\n',
      keep: 'two\n\nblank lines\n\n',
      uni: 'दिल्ली ✓ ünï "q" \'s\'',
      empty: [],
      emptyObj: {},
      n: -1.5,
    };
    const back = parseYaml(renderYaml(v, ['key']), 'x.yaml');
    assert.deepEqual(back.issues, []);
    assert.deepEqual(back.value, v);
  });

  it('renderYaml is stable: rendering the parsed output again gives the same text', () => {
    const v = { key: 'k', t: 'a\nb', l: [{ x: 1 }, { y: 'z' }] };
    const once = renderYaml(v, ['key']);
    assert.equal(renderYaml(parseYaml(once, 'x').value, ['key']), once);
  });

  it('renderYaml emits no comments, no anchors, no aliases', () => {
    const shared = { a: 1 };
    const out = renderYaml({ x: shared, y: shared, list: [shared, shared] }, []);
    assert.ok(!/[&*]/.test(out));
    assert.ok(!out.includes('#'));
    assert.equal(out.split('a: 1').length - 1, 4);
  });

  it('renderYaml drops undefined values and rejects non-JSON values', () => {
    assert.equal(renderYaml({ a: undefined, b: 1 }, []), 'b: 1\n');
    assert.throws(() => renderYaml({ a: () => 1 }, []));
    assert.throws(() => renderYaml({ a: Number.NaN }, []));
  });

  it('sortByKey sorts by key code-point order and does not mutate the input', () => {
    const items = [{ key: 'b' }, { key: 'B' }, { key: 'a' }, { key: 'a_b' }];
    const sorted = sortByKey(items);
    assert.deepEqual(sorted.map((i) => i.key), ['B', 'a', 'a_b', 'b']);
    assert.deepEqual(items.map((i) => i.key), ['b', 'B', 'a', 'a_b']);
  });

  it('parseYaml reports yaml_syntax (and does not throw) for anchors, aliases and explicit tags', () => {
    for (const text of ['a: &x 1\nb: *x\n', 'a: &x 1\n', 'a: !!binary aGk=\n', 'a: !!set {x}\n']) {
      const r = parseYaml(text, 'f.yaml');
      assert.equal(r.issues[0]?.code, 'yaml_syntax', text);
      assert.equal(r.value, undefined);
    }
  });

  it('strings ending in blank lines, starting with a space or BOM, or holding line separators round-trip at the end of the document and at the root', () => {
    const odd = ['x\n\n', 'a\n\n\n', '  a\nb', ' lead', '\ufeffa', 'a\u2028b', 'a\u0085b', 'tab\there', 'cr\rhere', 'trail \nspace'];
    for (const str of odd) {
      for (const v of [str, { a: str }, { z: 1, a: [str] }]) {
        const out = renderYaml(v, []);
        assert.deepEqual(parseYaml(out, 'f').value, v, JSON.stringify(v));
        assert.equal(renderYaml(parseYaml(out, 'f').value, []), out);
        assert.ok(!/[\r\u2028\u2029\u0085\ufeff]/.test(out), 'no raw invisible characters');
      }
    }
  });
});
