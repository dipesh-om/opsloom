import type { ColumnDTO } from "@wb/types";

/** Column types too wide or too heavy for a phone card, and links (a link cell is its own <a>; the card is already one). */
const SKIP: readonly ColumnDTO["type"][] = ["long_text", "file", "link", "created_at", "updated_at", "created_by", "updated_by"];

export const CARD_FIELD_COUNT = 3;

export interface CardColumns {
  /** The card's heading (the table's title column, else the record number). */
  title: ColumnDTO | null;
  status: ColumnDTO | null;
  /** The first few other columns the viewer can see, in table order. */
  fields: ColumnDTO[];
}

/** Which columns a phone card shows: title, the status pill and the first `CARD_FIELD_COUNT` other visible columns. */
export function pickCardColumns(columns: readonly ColumnDTO[], titleColumnId: string | null): CardColumns {
  const ordered = [...columns].sort((a, b) => a.position - b.position);
  const title = ordered.find((c) => c.id === titleColumnId && c.type !== "link") ?? ordered.find((c) => c.type === "auto_number") ?? null;
  const status = ordered.find((c) => c.type === "status" && c !== title) ?? null;
  const fields = ordered.filter((c) => c !== title && c !== status && !c.hidden && c.type !== "auto_number" && !SKIP.includes(c.type)).slice(0, CARD_FIELD_COUNT);
  return { title, status, fields };
}
