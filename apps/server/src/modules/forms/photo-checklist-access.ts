import type { AccessLevel, FormDefinition, FormErrors } from '@wb/types';
import { canonicalJson } from '../../common/canonical-json';

export const CHECKLIST_NOT_EDITABLE = "You can't change this";

/**
 * A photo checklist field bound to a column the submitter cannot edit (`hidden`, or `read` by a column level or a state
 * lock) must REFUSE a changed value. The form logic drops such a value silently (a `read` field takes the row's own),
 * which would save the rest of the step and lose the photos. Refusing keeps the step whole: nothing is written.
 * Resubmitting the stored value unchanged is fine (a client that shows a read-only checklist sends it back as is).
 * `levels` and `stored` are the same ones `validateResolved` resolved the definition with.
 */
export function checklistWriteRefusals(
  definition: Pick<FormDefinition, 'sections'>,
  levels: Readonly<Record<string, AccessLevel>>,
  submitted: Readonly<Record<string, unknown>>,
  stored: Readonly<Record<string, unknown>> | null,
): FormErrors {
  const errors: FormErrors = {};
  for (const section of definition.sections) {
    for (const field of section.fields) {
      if (field.type !== 'photo_checklist' || field.column === undefined) continue;
      const l = levels[field.column];
      if (l === 'edit') continue;
      const sent = submitted[field.key];
      if (sent === undefined || sent === null) continue;
      const held = l === undefined || l === 'hidden' ? undefined : stored?.[field.column];
      if (held !== undefined && held !== null && canonicalJson(held) === canonicalJson(sent)) continue;
      errors[field.key] = CHECKLIST_NOT_EDITABLE;
    }
  }
  return errors;
}
