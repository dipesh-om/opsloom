import type { JsonLogic } from '@wb/types';
import { InflowSyncsService } from './syncs.service';

// a tx whose `rules` read returns the given kinds
const txOf = (kinds: { key: string; kind: string }[]) => {
  const q: Record<string, unknown> = {};
  for (const m of ['selectFrom', 'select', 'where']) q[m] = () => q;
  q.execute = () => Promise.resolve(kinds);
  return q as never;
};
const svc = Object.create(InflowSyncsService.prototype) as InflowSyncsService;

describe('[rules] sync filter rule references', () => {
  test('[rules] a filter calling a rule that does not exist is refused at save', async () => {
    const filters = { rule: ['nope', {}] } as JsonLogic;
    await expect(svc.ruleRefs(txOf([]), 'w', filters, [])).rejects.toMatchObject({ code: 'invalid_definition', details: { reason: 'unknown_rule', key: 'nope' } });
  });

  test('[rules] a filter calling an existing rule is accepted', async () => {
    const filters = { rule: ['known', {}] } as JsonLogic;
    await expect(svc.ruleRefs(txOf([{ key: 'known', kind: 'expression' }]), 'w', filters, [])).resolves.toEqual([{ ruleKey: 'known', path: 'filters', pin: null }]);
  });
});
