import { renderInputs, resolvePath } from '@wb/forms/logic';
import { canaryRoot } from '../validate';
import { renderMapping } from '../templates';
import { defaultPayload } from '../roots';
import { eventPayloadValue } from './fan-out';

/** What an event invoker reads of the event payload (everything `invoke.handler` / `fan-out.runner` render or resolve over it). */
export interface EventRowReaders {
  /** `input_mapping`: empty or absent hands the child the WHOLE payload. */
  inputMapping: unknown;
  /** `config.payload` / `config.input`: more templates rendered over the same payload. */
  others?: readonly unknown[];
  /** `config.fanOut.keyTemplate` (fan-out only). */
  keyTemplate?: string;
  /** `config.fanOut.fromEvent.filterRowsBy`: column -> event payload path (an equality filter on the value). */
  filterRowsBy?: Record<string, string>;
  /** `config.correlationPath` of a signal invoker. */
  correlationPath?: string;
}

/**
 * A stand-in for an unreadable cell of any type (text, location, list, file...): EVERY way of looking into it (property, index, `in`, own keys, descriptor) records the
 * column as touched, and its primitive and JSON conversions give a canary text, so a text that interpolates it carries the canary on.
 */
function sentinel(col: string, touched: Set<string>): unknown {
  const canary = `§wb-canary:${col}§`;
  const touch = (): void => void touched.add(col);
  const text = (): string => canary;
  // every sub-path (`loc.lat`, `tags.0`, `tags.-1`) exists and is a sentinel again, so what an emitter's mapping copies out of the cell (`{lat: '$.row.loc.lat'}`) stays tainted
  return new Proxy(
    {},
    {
      get: (_t, p) => {
        touch();
        if (p === Symbol.toPrimitive || p === 'toString' || p === 'valueOf' || p === 'toJSON') return text;
        return typeof p === 'string' ? sentinel(col, touched) : undefined;
      },
      has: () => (touch(), true),
      ownKeys: () => (touch(), []),
      getOwnPropertyDescriptor: (_t, p) => (touch(), typeof p === 'string' ? { value: sentinel(col, touched), writable: true, enumerable: false, configurable: true } : undefined),
    },
  );
}

/** The pseudo-column of the run context (and what is as open as it: input, calls, effects, transforms). */
export const CONTEXT = '*context*';

/** An object that has `known` keys as they are and EVERY other key as a sentinel (touching on any read, enumeration or `in`). */
function wildcard(known: Record<string, unknown>, touched: Set<string>): Record<string, unknown> {
  const touch = (): void => void touched.add(CONTEXT);
  return new Proxy(
    {},
    {
      get: (_t, p) => {
        if (typeof p !== 'string') return undefined;
        if (Object.prototype.hasOwnProperty.call(known, p)) return known[p];
        touch();
        return sentinel(CONTEXT, touched);
      },
      has: () => true,
      ownKeys: () => (touch(), Reflect.ownKeys(known)),
      getOwnPropertyDescriptor: (_t, p) => {
        if (typeof p !== 'string') return undefined;
        if (Object.prototype.hasOwnProperty.call(known, p)) return { value: known[p], writable: true, enumerable: true, configurable: true };
        touch();
        return { value: sentinel(CONTEXT, touched), writable: true, enumerable: true, configurable: true };
      },
    },
  );
}

/**
 * The first of `unreadable` columns of the EMITTING row that an event invoker reads (copies, interpolates, descends into, keys on, filters by), or undefined.
 * No path parser and no output matching: the payload is built the way the emitters build it (each enabled emitter's REAL `payloadMapping`, or `defaultPayload` for `{}`,
 * over the engine's own canary root whose unreadable cells are sentinels), then every reader is rendered over it by the runtime's own renderers; a sentinel that was
 * touched, or whose canary text shows in an output, was read. A mapping that never touches an unreadable cell cannot leak it. `fanOut`: a child's payload is
 * `{ event: <event payload>, row: <fan-out row>, ... }`, a plain invoker's is the event payload itself.
 */
export function eventRowLeaks(a: {
  fanOut: boolean;
  unreadable: Iterable<string>;
  /** the bound table's live columns; null: an UNBOUND workflow (no table, no `row`) */
  live: Iterable<string> | null;
  /** the run's CONTEXT / input / function results can hold anything that started the run: every key read from them is a read of an unreadable value (the saver is no manager) */
  contextUnreadable?: boolean;
  emitters: readonly { payloadMapping: Record<string, unknown> }[];
  readers: EventRowReaders;
}): string | undefined {
  const cols = new Set(a.unreadable);
  const wild = a.contextUnreadable === true;
  const unreadable = new Set(cols);
  if (wild) unreadable.add(CONTEXT);
  if (unreadable.size === 0) return undefined;
  const live = a.live === null ? null : new Set(a.live);
  const r = a.readers;
  for (const e of a.emitters) {
    const touched = new Set<string>();
    let root = canaryRoot(live, cols, new Set(), (k) => sentinel(k, touched) as string);
    let emitted: unknown;
    if (wild) {
      // the context keeps the keys the engine always puts there (a bound row's cells as sentinels, ids), every OTHER key is a wildcard; so are input, calls, effects, transforms
      const known = live === null ? {} : (root.run.context as unknown as Record<string, unknown>);
      const ctx = (): Record<string, unknown> => wildcard(known, touched);
      root = { ...root, run: { ...root.run, context: ctx() as never }, input: ctx(), calls: ctx(), effects: ctx(), transforms: ctx() };
      emitted = Object.keys(e.payloadMapping).length === 0 ? ctx() : renderMapping(e.payloadMapping, root);
    } else {
      emitted = Object.keys(e.payloadMapping).length === 0 ? defaultPayload(root) : renderMapping(e.payloadMapping, root);
    }
    touched.clear(); // the emitter's own mapping reading its row is its author's doing: what counts is what the INVOKER reads of the payload
    const base = (emitted !== null && typeof emitted === 'object' ? emitted : {}) as Record<string, unknown>;
    const payload: Record<string, unknown> = a.fanOut ? { event: emitted, row: {}, rowId: 'r', tableId: 't', eventId: 'e' } : base;
    const empty = r.inputMapping === null || r.inputMapping === undefined || (typeof r.inputMapping === 'object' && Object.keys(r.inputMapping as object).length === 0);
    // the signal handler's own normalisation of the path: trimmed, a leading `$.` dropped
    const corr = r.correlationPath === undefined ? undefined : r.correlationPath.trim().replace(/^\$\./, '');
    const outputs: unknown[] = [
      empty ? payload : renderMapping(r.inputMapping, { payload }),
      ...(r.others ?? []).map((m) => renderMapping(m, { payload })),
      r.keyTemplate === undefined ? null : renderInputs(r.keyTemplate, { ...payload, payload }),
      ...Object.values(r.filterRowsBy ?? {}).map((path) => eventPayloadValue(base, path)),
      corr === undefined ? null : resolvePath({ payload }, corr.startsWith('payload.') ? corr : `payload.${corr}`),
    ];
    // serialising reads what a copy by reference carries (toJSON); the text form is what a stored run or an error message would hold
    const text = outputs
      .map((o) => {
        try {
          return JSON.stringify(o ?? null) ?? '';
        } catch {
          return '';
        }
      })
      .join('\n');
    const found = [...unreadable].find((k) => touched.has(k) || text.includes(`§wb-canary:${k}§`));
    if (found !== undefined) return found;
  }
  return undefined;
}
