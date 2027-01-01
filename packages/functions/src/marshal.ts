// JSON marshalling across the sandbox boundary (spec §2.8.2). Values cross as JSON text only: the host never
// hands a live object to the VM and never receives one back. No Node-only APIs: this runs in Web Workers too.

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Host → VM: the input as JSON text (`undefined` → `null`). Throws if the input is not JSON-serialisable. */
export function toInputJson(input: unknown): string {
  const json = JSON.stringify(input);
  return json === undefined ? 'null' : json;
}

/**
 * Removes `__proto__`, `constructor` and `prototype` keys recursively and returns fresh plain objects/arrays.
 * `JSON.parse` turns a `"__proto__"` key into an own data property (it never sets the prototype), so parsing is
 * safe; this pass makes sure such keys never reach code that later spreads or merges the value.
 */
export function stripPrototypeKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripPrototypeKeys);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) continue;
    out[key] = stripPrototypeKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/** VM → host: parse the VM's `JSON.stringify` output and strip prototype keys. */
export function fromOutputJson(json: string): unknown {
  return stripPrototypeKeys(JSON.parse(json));
}

let encoder: TextEncoder | undefined;
/** UTF-8 byte length of a string. */
export function utf8Length(s: string): number {
  encoder ??= new TextEncoder();
  return encoder.encode(s).length;
}

/** Human-readable size for limit messages: 1048576 → "1 MB". */
export function formatBytes(n: number): string {
  const mib = 1024 * 1024;
  return n % mib === 0 ? `${n / mib} MB` : n % 1024 === 0 ? `${n / 1024} KB` : `${n} bytes`;
}
