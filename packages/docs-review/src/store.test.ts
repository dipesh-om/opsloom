import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exportFileName, mergeReviews, type ReviewExport, type ReviewRecord } from './index.ts';
import { createStore, type KeyValueStorage } from './store.ts';

const rec = (id: string, hash: string, at: string, over: Partial<ReviewRecord> = {}): ReviewRecord => ({ id, hash, verdict: 'approve', text: '', reviewer: 'Asha', at, ...over });
const exp = (reviewer: string, reviews: ReviewRecord[]): ReviewExport => ({ site: 'flow', reviewer, exportedAt: '2026-10-30T10:00:00.000Z', reviews });

function memoryStorage(): KeyValueStorage {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

describe('[testing] mergeReviews', () => {
  it('the newest review of an item wins across exports', () => {
    const a = exp('Asha', [rec('t/orders', 'h1', '2026-10-28T09:00:00.000Z', { verdict: 'approve' })]);
    const b = exp('Ravi', [rec('t/orders', 'h1', '2026-10-29T09:00:00.000Z', { verdict: 'change', text: 'wrong type', reviewer: 'Ravi' })]);
    for (const order of [[a, b], [b, a]]) {
      const merged = mergeReviews(order, { 't/orders': 'h1' });
      assert.equal(merged.reviews.length, 1);
      assert.equal(merged.reviews[0]!.reviewer, 'Ravi');
      assert.equal(merged.reviews[0]!.verdict, 'change');
    }
  });

  it('a review whose hash differs from the current item hash is listed in changedSince', () => {
    const a = exp('Asha', [rec('t/orders', 'old', '2026-10-28T09:00:00.000Z'), rec('t/items', 'same', '2026-10-28T09:00:00.000Z'), rec('t/gone', 'x', '2026-10-28T09:00:00.000Z')]);
    const merged = mergeReviews([a], { 't/orders': 'new', 't/items': 'same' });
    assert.deepEqual(merged.changedSince, ['t/orders']);
    assert.equal(merged.reviews.length, 3);
  });

  it('two exports naming one item with different hashes keep the newest and mark it changed', () => {
    const older = exp('Asha', [rec('t/orders', 'h1', '2026-10-28T09:00:00.000Z')]);
    const newer = exp('Ravi', [rec('t/orders', 'h2', '2026-10-29T09:00:00.000Z', { reviewer: 'Ravi' })]);
    const merged = mergeReviews([older, newer], { 't/orders': 'h3' });
    assert.equal(merged.reviews[0]!.hash, 'h2');
    assert.deepEqual(merged.changedSince, ['t/orders']);
  });
});

describe('[testing] review store', () => {
  it('a store with localStorage throwing keeps reviews in memory and reports persistent false', () => {
    const store = createStore('flow', {
      storage: () => {
        throw new Error('blocked');
      },
    });
    store.ensureReviewer(() => 'Asha');
    store.submit('t/orders', 'h1', 'approve', '');
    assert.equal(store.persistent, false);
    assert.equal(store.get('t/orders')?.verdict, 'approve');
    assert.equal(store.all().length, 1);
  });

  it('a setItem that throws (quota) also keeps the review in memory', () => {
    const store = createStore('flow', { storage: () => ({ getItem: () => null, setItem: () => { throw new Error('quota'); } }) });
    store.ensureReviewer(() => 'Asha');
    store.submit('t/orders', 'h1', 'comment', 'note');
    assert.equal(store.persistent, false);
    assert.equal(store.get('t/orders')?.text, 'note');
  });

  it('the first action asks for the reviewer name once', () => {
    const storage = memoryStorage();
    let asked = 0;
    const ask = () => (asked++, ' Asha K ');
    const store = createStore('flow', { storage: () => storage });
    assert.equal(store.reviewer(), null);
    assert.equal(store.ensureReviewer(ask), 'Asha K');
    assert.equal(store.ensureReviewer(ask), 'Asha K');
    assert.equal(asked, 1);
    // a later page load in the same browser does not ask again
    const again = createStore('flow', { storage: () => storage });
    assert.equal(again.ensureReviewer(ask), 'Asha K');
    assert.equal(asked, 1);
  });

  it('an empty answer does not set a reviewer and submit refuses without one', () => {
    const store = createStore('flow', { storage: memoryStorage });
    assert.equal(store.ensureReviewer(() => '   '), null);
    assert.throws(() => store.submit('t/orders', 'h1', 'approve', ''), /reviewer/);
  });

  it('reviews persist and export carries the reviewer and only that reviewer\'s reviews', () => {
    const storage = memoryStorage();
    const store = createStore('flow', { storage: () => storage, now: () => new Date('2026-10-30T10:15:00.000Z') });
    store.ensureReviewer(() => 'Asha K');
    store.submit('t/orders', 'h1', 'change', 'rename the column');
    const reload = createStore('flow', { storage: () => storage, now: () => new Date('2026-10-30T10:15:00.000Z') });
    const out = reload.exportReviews();
    assert.equal(out.site, 'flow');
    assert.equal(out.reviewer, 'Asha K');
    assert.equal(out.exportedAt, '2026-10-30T10:15:00.000Z');
    assert.deepEqual(out.reviews.map((r) => [r.id, r.hash, r.verdict, r.text, r.reviewer]), [['t/orders', 'h1', 'change', 'rename the column', 'Asha K']]);
  });

  it('export file name is <site>-reviews-<name>-<time>.json', () => {
    assert.equal(exportFileName({ site: 'flow', reviewer: 'Asha K', exportedAt: '2026-10-30T10:15:00.000Z' }), 'flow-reviews-asha-k-20261030T101500Z.json');
    assert.equal(exportFileName({ site: 'flow', reviewer: '../Ravi/x', exportedAt: '2026-10-30T10:15:00.000Z' }), 'flow-reviews-ravi-x-20261030T101500Z.json');
  });
});
