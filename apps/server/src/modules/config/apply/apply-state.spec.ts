import type { PackageModel } from '@wb/config-format';
import { createApplyState } from './apply-state';

const empty = {} as PackageModel;

describe('[platform] apply state', () => {
  it('starts empty: no ids, no pins, no post-commit work, no webhooks, nothing deferred', () => {
    const st = createApplyState({ desired: empty, current: empty });
    expect([st.ids.tables.size, st.ids.columns.size, st.ids.modules.size, st.ids.forms.size]).toEqual([0, 0, 0, 0]);
    expect([st.pins.forms.size, st.pins.functions.size, st.pins.rules.size]).toEqual([0, 0, 0]);
    expect(st.post).toEqual([]);
    expect(st.webhooks).toEqual([]);
    expect(st.later).toEqual([]);
  });

  it('resolves keys to ids once they are recorded, and names the kind and key (never a value) when one is unknown', () => {
    const st = createApplyState({ desired: empty, current: empty });
    st.ids.modules.set('fleet', 'mod-1');
    st.ids.tables.set('vehicles', 'tab-1');
    st.ids.columns.set('vehicles.plate', 'col-1');
    expect([st.moduleId('fleet'), st.tableId('vehicles'), st.columnId('vehicles', 'plate')]).toEqual(['mod-1', 'tab-1', 'col-1']);
    expect(() => st.tableId('depots')).toThrow(expect.objectContaining({ code: 'invalid_config', details: { reason: 'unknown_reference', kind: 'table', key: 'depots' } }));
    expect(() => st.columnId('vehicles', 'colour')).toThrow(expect.objectContaining({ details: { reason: 'unknown_reference', kind: 'column', key: 'vehicles.colour' } }));
    expect(() => st.moduleId('ops')).toThrow(expect.objectContaining({ details: { reason: 'unknown_reference', kind: 'module', key: 'ops' } }));
  });

  it('collects post-commit work in order and runs deferred steps in the order they were queued, each once', async () => {
    const st = createApplyState({ desired: empty, current: empty });
    const seen: string[] = [];
    st.addPost([{ name: 'a', run: async () => undefined }]);
    st.addPost([{ name: 'b', run: async () => undefined }, { name: 'c', run: async () => undefined }]);
    expect(st.post.map((p) => p.name)).toEqual(['a', 'b', 'c']);
    st.defer(async () => void seen.push('first'));
    st.defer(async () => {
      seen.push('second');
      st.defer(async () => void seen.push('third')); // a deferred step may queue another; it runs in the same pass
    });
    await st.runLater();
    await st.runLater();
    expect(seen).toEqual(['first', 'second', 'third']);
  });

  it('is private to one attempt: a new state shares nothing with an earlier one', () => {
    const one = createApplyState({ desired: empty, current: empty });
    one.ids.tables.set('vehicles', 'tab-1');
    one.addPost([{ name: 'x', run: async () => undefined }]);
    const two = createApplyState({ desired: empty, current: empty });
    expect([two.ids.tables.size, two.post.length]).toEqual([0, 0]);
  });
});
