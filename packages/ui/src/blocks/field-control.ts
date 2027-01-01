import * as React from "react";

type Opts = { htmlFor: string | undefined; autoId: string; help: boolean; error: boolean };

// Host elements that are the labelled control itself. Other host elements (div, span ...) are wrappers.
const CONTROLS = new Set(["input", "select", "textarea", "button"]);

/**
 * Wires a Field's single control to its label and messages: the id the label points at (the control's own `id`, else
 * the caller's `htmlFor`, else the generated one), and `aria-describedby` / `aria-invalid` for the help / error text.
 * Wrappers and multiple children are returned untouched; the label then uses `htmlFor` only if one was given.
 */
export function wireFieldControl(children: React.ReactNode, { htmlFor, autoId, help, error }: Opts): { id: string | undefined; control: React.ReactNode } {
  const kids = React.Children.toArray(children);
  const only = kids.length === 1 ? kids[0] : null;
  if (!React.isValidElement(only) || (typeof only.type === "string" && !CONTROLS.has(only.type)) || only.type === React.Fragment) {
    return { id: htmlFor, control: children };
  }
  const props = only.props as { id?: string; "aria-describedby"?: string; "aria-invalid"?: boolean };
  const id = props.id ?? htmlFor ?? autoId;
  const message = error ? `${id}-error` : help ? `${id}-help` : undefined;
  const describedby = [props["aria-describedby"], message].filter(Boolean).join(" ") || undefined;
  const control = React.cloneElement(only as React.ReactElement<Record<string, unknown>>, {
    id,
    ...(describedby ? { "aria-describedby": describedby } : {}),
    ...(error && !props["aria-invalid"] ? { "aria-invalid": true } : {}),
  });
  return { id, control };
}
