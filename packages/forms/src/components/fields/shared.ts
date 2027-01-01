export function dash(v: unknown): string {
  return v === null || v === undefined || v === "" ? "—" : String(v);
}

/** A stable, DOM-safe id for the control at this error-map path. */
export function fieldId(path: string): string {
  return `field-${path.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/** Loose option match (mirrors the validator's looseEq for scalars). */
export function sameOption(a: unknown, b: unknown): boolean {
  return a === b || (a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b));
}

export function optionLabel(options: { value: unknown; label?: string }[], value: unknown): string {
  const opt = options.find((o) => sameOption(o.value, value));
  return opt?.label ?? (opt ? String(opt.value) : dash(value));
}

export function currencySymbol(currency: string): string {
  try {
    return (
      new Intl.NumberFormat("en-IN", { style: "currency", currency })
        .formatToParts(0)
        .find((p) => p.type === "currency")?.value ?? currency
    );
  } catch {
    return currency;
  }
}

export function formatCurrency(value: unknown, currency: string): string {
  const num = typeof value === "number" ? value : Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(num)) return dash(value);
  try {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency }).format(num);
  } catch {
    return `${currency} ${num}`;
  }
}

/** Read-mode text style shared by every widget. */
export const readCls = "min-h-6 py-0.5 text-sm break-words";

/** The aria attributes every single-control widget carries: validity, required, and the help / error text it is described by. */
export function controlA11y({ error, required, describedBy }: { error?: string; required?: boolean; describedBy?: string }) {
  return { "aria-invalid": !!error, "aria-required": required || undefined, "aria-describedby": describedBy };
}
