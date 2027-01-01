import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture } from './__fixtures__/load.ts';
import { hashModel, objectFiles, objectHash } from './hash.ts';

/** the fixture plus a second workflow (copies of the first) */
function withSecondWorkflow() {
  const files = loadFixture();
  for (const [p, t] of [...files]) if (p.startsWith('workflows/car_handover/')) files.set(p.replace('workflows/car_handover/', 'workflows/car_return/'), t);
  return files;
}

describe('[platform] object hashes', () => {
  it('hash: objectHash changes when one transition file changes and not when another workflow changes', () => {
    const files = withSecondWorkflow();
    const before = objectHash(files, 'workflow:car_handover');
    const other = objectHash(files, 'workflow:car_return');
    files.set('workflows/car_return/transitions/close.yaml', files.get('workflows/car_return/transitions/close.yaml')!.replace('name: Close', 'name: Shut'));
    assert.equal(objectHash(files, 'workflow:car_handover'), before, 'another workflow changed');
    assert.notEqual(objectHash(files, 'workflow:car_return'), other);
    files.set('workflows/car_handover/transitions/close.yaml', files.get('workflows/car_handover/transitions/close.yaml')!.replace('name: Close', 'name: Shut'));
    assert.notEqual(objectHash(files, 'workflow:car_handover'), before, 'a transition of this workflow changed');
  });

  it('hash: a hash does not depend on the order the files were added in', () => {
    const files = loadFixture();
    const reversed = new Map([...files].reverse());
    assert.equal(hashModel(reversed), hashModel(files));
    assert.equal(objectHash(reversed, 'table:car_handovers'), objectHash(files, 'table:car_handovers'));
    assert.match(hashModel(files), /^[0-9a-f]{64}$/);
  });

  it('hash: hashModel ignores environments/ and nothing else', () => {
    const files = loadFixture();
    const base = hashModel(files);
    files.set('environments/dev.yaml', `${files.get('environments/dev.yaml')!}# changed\n`);
    files.set('environments/prod.yaml', 'key: prod\n');
    assert.equal(hashModel(files), base);
    files.set('forms/receive_form.yaml', `${files.get('forms/receive_form.yaml')!}\n`);
    assert.notEqual(hashModel(files), base);
  });

  it('hash: a file name cannot be confused with file text', () => {
    const a = new Map([['wb.yaml', 'x'], ['forms/a.yaml', 'y']]);
    const b = new Map([['wb.yaml', 'xforms/a.yaml'], ['z.yaml', 'y']]);
    assert.notEqual(hashModel(a), hashModel(b));
  });

  it('hash: the end of a file name and the start of its text are not interchangeable', () => {
    assert.notEqual(hashModel(new Map([['a', 'bc']])), hashModel(new Map([['ab', 'c']])));
  });

  it('hash: the rows of a table are in its hash whether yaml or csv', () => {
    const files = loadFixture();
    files.delete('tables/fee_schemes/rows.yaml');
    files.set('tables/fee_schemes/rows.csv', 'scheme\nx\n');
    const before = objectHash(files, 'rows:fee_schemes.x');
    files.set('tables/fee_schemes/rows.csv', 'scheme\ny\n');
    assert.notEqual(objectHash(files, 'rows:fee_schemes.x'), before);
  });

  it('hash: objectFiles names the files of each kind of object', () => {
    const files = loadFixture();
    const of = (id: string) => [...files.keys()].filter(objectFiles(id));
    assert.deepEqual(of('table:fee_schemes'), ['tables/fee_schemes/table.yaml']);
    assert.deepEqual(of('column:car_handovers.hub'), ['tables/car_handovers/table.yaml']);
    assert.deepEqual(of('rows:fee_schemes.slab_standard'), ['tables/fee_schemes/rows.yaml']);
    assert.deepEqual(of('view:car_handovers.pending'), ['tables/car_handovers/views/pending.yaml']);
    assert.deepEqual(of('function:odo_check'), ['functions/odo_check/function.yaml', 'functions/odo_check/index.js', 'functions/odo_check/tests.yaml']);
    assert.deepEqual(of('operation:crm.search_lead'), ['connectors/crm/operations/search_lead.yaml']);
    assert.deepEqual(of('transition:car_handover.receive'), ['workflows/car_handover/transitions/receive.yaml']);
    assert.deepEqual(of('role:driver'), ['workspace/roles/driver.yaml']);
    assert.equal(of('workflow:car_handover').length, 4);
    assert.throws(() => objectFiles('bogus'), TypeError);
    assert.throws(() => objectFiles('nope:x'), TypeError);
  });

  it('hash: path and content are length-prefixed, so moving a NUL across the boundary changes the digest', () => {
    const a = new Map([['forms/a.yaml', 'x\0forms/b.yaml\0y']]);
    const b = new Map([['forms/a.yaml', 'x'], ['forms/b.yaml', 'y']]);
    assert.notEqual(hashModel(a), hashModel(b));
    const c = new Map([['tables/t/table.yaml', 'a'], ['tables/t/rows.yaml', 'b']]);
    const d = new Map([['tables/t/table.yaml', 'a\0tables/t/rows.yaml\0b']]);
    assert.notEqual(objectHash(c, 'table:t'), objectHash(d, 'table:t'));
  });

  it('hash: objectHash of an object with no files throws TypeError', () => {
    assert.throws(() => objectHash(loadFixture(), 'form:nobody'), TypeError);
    assert.throws(() => objectHash(new Map(), 'table:car_handovers'), TypeError);
  });

  it('hash: CRLF, a leading BOM and a decomposed (NFD) spelling hash like the same content; different content still differs', () => {
    const files = loadFixture();
    const path = 'forms/receive_form.yaml';
    const text = `${files.get(path)!}note: caf\u00e9\n`;
    const base = new Map(files).set(path, text);
    const same = [text.replace(/\n/g, '\r\n'), `\ufeff${text}`, text.normalize('NFD'), `\ufeff${text.normalize('NFD').replace(/\n/g, '\r\n')}`];
    for (const variant of same) {
      const other = new Map(files).set(path, variant);
      assert.equal(hashModel(other), hashModel(base));
      assert.equal(objectHash(other, 'form:receive_form'), objectHash(base, 'form:receive_form'));
    }
    for (const variant of [text.replace('note: caf', 'note: cab'), `${text} `, text.replace(/\n/g, '\n\n')]) {
      assert.notEqual(hashModel(new Map(files).set(path, variant)), hashModel(base));
    }
    const rows = new Map(files).set('tables/fee_schemes/rows.csv', 'a,b\r\n1,2\r\n');
    assert.equal(hashModel(rows), hashModel(new Map(files).set('tables/fee_schemes/rows.csv', 'a,b\n1,2\n')));
  });

  it('hash: CRLF inside a quoted csv cell is content and changes the hash, CRLF between rows does not', () => {
    const files = loadFixture();
    const at = (csv: string) => hashModel(new Map(files).set('tables/fee_schemes/rows.csv', csv));
    assert.equal(at('a,b\r\n1,"x\r\ny"\r\n'), at('a,b\n1,"x\r\ny"\n'));
    assert.notEqual(at('a,b\n1,"x\r\ny"\n'), at('a,b\n1,"x\ny"\n'));
  });
});
