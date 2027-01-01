import type { Announcements, UniqueIdentifier } from "@dnd-kit/core";

/** How a draggable reads aloud: its label, and where it sits in a list ("3 of 12") when it is in one. */
export type DragItem = { name: string; position?: string };

export const SCREEN_READER_INSTRUCTIONS = {
  draggable: "To pick up, press space or enter. Use the arrow keys to move, space or enter to drop, escape to cancel.",
};

/** For a reorderable list: each id reads as its label and its place in the list. */
export function listItems(rows: readonly { id: UniqueIdentifier; label: string }[]) {
  return (id: UniqueIdentifier): DragItem | null => {
    const i = rows.findIndex((r) => r.id === id);
    return i < 0 ? null : { name: rows[i].label, position: `${i + 1} of ${rows.length}` };
  };
}

const at = (x: DragItem) => (x.position ? `, position ${x.position}` : "");

/** dnd-kit's defaults read out internal ids; these read labels (an unknown id is just "item", never the raw id). */
export function dragAnnouncements(describe: (id: UniqueIdentifier) => DragItem | null): Announcements {
  const of = (id: UniqueIdentifier): DragItem => describe(id) ?? { name: "item" };
  return {
    onDragStart: ({ active }) => `Picked up ${of(active.id).name}${at(of(active.id))}.`,
    // dnd-kit fires onDragOver at once with the item over itself; staying silent keeps "Picked up…" from being overwritten.
    onDragOver: ({ active, over }) => (over?.id === active.id ? undefined : over ? `${of(active.id).name} is over ${of(over.id).name}${at(of(over.id))}.` : `${of(active.id).name} is not over a target.`),
    onDragEnd: ({ active, over }) => {
      if (!over) return `${of(active.id).name} dropped; nothing moved.`;
      const o = of(over.id);
      return o.position ? `${of(active.id).name} moved to position ${o.position}.` : `${of(active.id).name} dropped on ${o.name}.`;
    },
    onDragCancel: ({ active }) => `Move cancelled; ${of(active.id).name} stays${of(active.id).position ? ` at position ${of(active.id).position}` : ""}.`,
  };
}
