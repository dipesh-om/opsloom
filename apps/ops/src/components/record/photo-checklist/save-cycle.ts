/**
 * The save cycle of the record page's checklist editor, as pure steps: when the draft counts as unsaved, and when a
 * save has settled. A save settles when the cell stops saving (or the saved value arrives): the draft is then clean only
 * if nothing was changed since it was sent; a refusal leaves it as the user left it.
 */
export type SaveCycle = {
  /** The draft holds changes that are not saved. */
  dirty: boolean;
  /** Counts changes to the draft, so a change made while a save is in flight stays unsaved. */
  edits: number;
  /** What the pending save covered. */
  sent: { edits: number; baseline: string } | null;
  saveSent: boolean;
  sawSaving: boolean;
};

export const initialCycle = (): SaveCycle => ({ dirty: false, edits: 0, sent: null, saveSent: false, sawSaving: false });

/** The draft changed. */
export const edited = (c: SaveCycle): SaveCycle => ({ ...c, dirty: true, edits: c.edits + 1 });

/** Save was pressed; `baseline` is the JSON of the row value at that moment. */
export const send = (c: SaveCycle, baseline: string): SaveCycle => ({ ...c, sawSaving: false, sent: { edits: c.edits, baseline }, saveSent: true });

/** Follows the cell while a save is out. Returns the same object when nothing changes. */
export function settle(c: SaveCycle, now: { saving: boolean; saveError: string | undefined; baseline: string }): SaveCycle {
  if (!c.saveSent || !c.sent) return c;
  const arrived = now.baseline !== c.sent.baseline;
  if (now.saving && !c.sawSaving) return { ...c, sawSaving: true };
  if (!now.saving && (c.sawSaving || arrived)) {
    return { ...c, sawSaving: false, saveSent: false, sent: null, dirty: now.saveError ? c.dirty : c.edits !== c.sent.edits };
  }
  return c;
}

/** Discard changes: the draft goes back to the row value. */
export const discard = (): SaveCycle => initialCycle();
