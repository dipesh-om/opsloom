import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { RULES } from './ui-lint.mjs';

describe('[builder-ui] UI lint rules', () => {
  test('ui-lint rules match the forbidden forms and let the tokens through', () => {
    const bad = { 'arbitrary-text-size': 'text-[11px]', 'arbitrary-width': 'w-[360px]', 'arbitrary-z-index': 'z-[70]', 'arbitrary-shadow': 'shadow-[0_1px_2px]', 'palette-colour': 'bg-red-500', 'muted-tint': 'bg-muted/40', 'text-lg': 'text-lg', 'vh-unit': 'max-h-[90vh]', 'title-attribute': '<span title="x">', 'native-select': '<select className="x">' };
    for (const [rule, sample] of Object.entries(bad)) assert.ok(RULES[rule].test(sample), rule);
    const good = ['text-sm text-muted-foreground', 'w-inspector', 'z-20', 'shadow-md', 'bg-surface-inset', 'bg-muted', 'max-h-[calc(100dvh-2rem)]', '<SelectTrigger>', 'text-md'];
    for (const s of good) for (const [rule, re] of Object.entries(RULES)) assert.ok(!re.test(s), `${rule} wrongly matches ${s}`);
  });
});
