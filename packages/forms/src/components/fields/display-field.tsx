import { renderText, resolvePath } from "../../logic/logic";
import { fieldRules } from "../../logic/types";
import { dash } from "./shared";
import type { FieldWidgetProps } from "../types";

/** display: never submitted; renders `rules.text` as a {{path}} template, or the value at `rules.path`. */
export function DisplayField({ field, scope }: FieldWidgetProps) {
  const { text, path } = fieldRules(field);
  if (text) return <p className="text-sm whitespace-pre-wrap text-muted-foreground">{renderText(text, scope)}</p>;
  if (path) return <p className="text-sm">{dash(resolvePath(scope, path))}</p>;
  return null;
}
