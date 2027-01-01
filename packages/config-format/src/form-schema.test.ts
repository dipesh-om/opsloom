import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

describe('[platform] form.schema.json', () => {
  it('accepts the photo_checklist and panel field types', () => {
    const json = JSON.parse(readFileSync(new URL('../schemas/form.schema.json', import.meta.url), 'utf8'));
    const text = JSON.stringify(json);
    const enums = [...text.matchAll(/"enum":\[([^\]]*)\]/g)].map((m) => m[1]!);
    const types = enums.find((e) => e.includes('"verification"'));
    assert.ok(types?.includes('"photo_checklist"') && types.includes('"panel"'));
  });

  it('gives a section an optional boolean collapsed', () => {
    const json = JSON.parse(readFileSync(new URL('../schemas/form.schema.json', import.meta.url), 'utf8'));
    const section = json.properties.sections.items;
    assert.equal(section.properties.collapsed?.type, 'boolean');
    assert.ok(!section.required.includes('collapsed'));
  });
});
