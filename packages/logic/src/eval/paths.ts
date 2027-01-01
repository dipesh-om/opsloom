// `var` paths: own properties only. A leading "$." is stripped, '' and "$" are the root, a negative array index counts
// from the end and anything that is not a plain integer misses (as @wb/forms/logic `resolvePath`).
//
// Two flavours:
// - strict (`resolvePath`, the spec §4.1 paths): also a string's characters and `length` and an array's `length`, and
//   `__proto__`, `constructor` and `prototype` always give undefined, even as own keys.
// - legacy (`resolveLegacyPath`): today's forms `resolvePath` plus a text's characters and `length` (spec §4.1; a path
//   that used to answer empty now answers the value), and an own key named `constructor` (only ever data, for example
//   from JSON.parse) resolves as any other own key. Inherited members never resolve in either flavour.
import type { EvalMode } from './values.ts';

const ARRAY_INDEX = /^ *[+-]?[0-9]+$/;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const has = Object.prototype.hasOwnProperty;

/** An ASCII letter, digit or underscore: never trimmed, never part of a "$." prefix. */
const wordCode = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;

function segmentsOf(path: string): string[] | null {
  // The usual path is one plain name ("tip"): nothing to trim, strip or split.
  if (typeof path === 'string' && path.length > 0 && wordCode(path.charCodeAt(0)) && wordCode(path.charCodeAt(path.length - 1)) && path.indexOf('.') < 0) return [path];
  const trimmed = (path ?? '').trim();
  if (trimmed === '' || trimmed === '$') return null;
  return trimmed.replace(/^\$\./, '').split('.');
}

function arrayIndex(seg: string, length: number): number | undefined {
  if (!ARRAY_INDEX.test(seg)) return undefined;
  let idx = parseInt(seg, 10);
  if (idx < 0) idx += length;
  return idx < 0 || idx >= length ? undefined : idx;
}

/** The spec §4.1 path (strict mode). */
export function resolvePath(root: unknown, path: string, onText?: (length: number) => void): unknown {
  const segments = segmentsOf(path);
  if (segments === null) return root;
  let cur: unknown = root;
  for (const seg of segments) {
    if (FORBIDDEN.has(seg)) return undefined;
    if (typeof cur === 'string') {
      onText?.(cur.length); // reading a text by position walks it
      const chars = Array.from(cur);
      if (seg === 'length') cur = chars.length;
      else {
        const idx = arrayIndex(seg, chars.length);
        if (idx === undefined) return undefined;
        cur = chars[idx];
      }
      continue;
    }
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (seg === 'length') {
        cur = cur.length;
        continue;
      }
      const idx = arrayIndex(seg, cur.length);
      if (idx === undefined) return undefined;
      cur = cur[idx];
    } else {
      if (!has.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

/**
 * Legacy mode: today's @wb/forms/logic `resolvePath` plus what spec §4.1 lists for every path: a text's characters and
 * `length`, and an array's `length`. (Human decision: T's parity cases data-07 to data-10 follow the spec.) An own key
 * named `constructor` is still read like any other own key.
 */
export function resolveLegacyPath(root: unknown, path: string, onText?: (length: number) => void): unknown {
  const segments = segmentsOf(path);
  if (segments === null) return root;
  let cur: unknown = root;
  for (const seg of segments) {
    if (typeof cur === 'string') {
      onText?.(cur.length);
      const chars = Array.from(cur);
      if (seg === 'length') cur = chars.length;
      else {
        const idx = arrayIndex(seg, chars.length);
        if (idx === undefined) return undefined;
        cur = chars[idx];
      }
      continue;
    }
    if (Array.isArray(cur) && seg === 'length') {
      cur = cur.length;
      continue;
    }
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = arrayIndex(seg, cur.length);
      if (idx === undefined) return undefined;
      cur = cur[idx];
    } else {
      if (!has.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

export const pathFor = (mode: EvalMode): ((root: unknown, path: string, onText?: (length: number) => void) => unknown) =>
  mode === 'strict' ? resolvePath : resolveLegacyPath;
