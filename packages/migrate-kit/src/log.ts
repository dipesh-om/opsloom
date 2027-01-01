// The only logger the kit uses. It takes ids, counts, codes and seconds and nothing else, so a row value, an error text from a driver or a
// credential cannot reach a log line by accident. A bad field throws in tests (strict) and is dropped in production.

export class LogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogError';
  }
}

export interface LogFields {
  /** short identifiers: uuids, step names, legacy ids; no spaces, at most 64 characters */
  ids?: string[];
  /** named non-negative safe integers */
  counts?: Record<string, number>;
  /** short lowercase codes such as `skipped_mapping` */
  codes?: string[];
  seconds?: number;
  /** names of configured sources (lower-case letters, digits and underscores), never a url or a host */
  sources?: string[];
}

export interface Logger {
  info(event: string, fields?: LogFields): void;
}

const EVENT = /^[a-z][a-z0-9_.]{0,63}$/;
const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const KEY = /^[a-z][a-z0-9_]{0,63}$/;
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const KNOWN = new Set(['ids', 'counts', 'codes', 'seconds', 'sources']);

export interface LoggerOptions {
  /** throw on a bad field instead of dropping it; defaults to on unless NODE_ENV is `production` */
  strict?: boolean;
  write?: (line: string) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const strict = options.strict ?? process.env.NODE_ENV !== 'production';
  const write = options.write ?? ((l: string) => process.stderr.write(`${l}\n`));
  return {
    info(event, fields) {
      const out: Record<string, unknown> = { event };
      const bad = (what: string): void => {
        if (strict) throw new LogError(`log: ${what}`); // names the field, never the value
      };
      if (typeof event !== 'string' || !EVENT.test(event)) {
        bad('event name is not a short dotted lowercase name');
        return;
      }
      if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
        bad('fields must be an object');
        if (fields !== undefined) return;
      }
      const f = (fields ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(f)) if (!KNOWN.has(k)) bad(`unknown field "${KEY.test(k) ? k : '?'}"`);
      const keep = <T>(name: string, v: unknown, ok: (x: unknown) => boolean, map: (x: unknown) => T | undefined): void => {
        if (v === undefined) return;
        if (!ok(v)) return bad(`${name} has the wrong shape`);
        const r = map(v);
        if (r !== undefined) out[name] = r;
      };
      const list = (name: string, v: unknown, re: RegExp): void =>
        keep(name, v, Array.isArray, (x) => {
          const good = (x as unknown[]).filter((s) => typeof s === 'string' && re.test(s));
          if (good.length !== (x as unknown[]).length) bad(`${name} holds a value that is not ${name === 'ids' ? 'an id' : name === 'sources' ? 'a source name' : 'a code'}`);
          return good.length > 0 ? good : undefined;
        });
      list('ids', f.ids, ID);
      keep('counts', f.counts, (x) => x !== null && typeof x === 'object' && !Array.isArray(x), (x) => {
        const good: Record<string, number> = {};
        for (const [k, n] of Object.entries(x as Record<string, unknown>)) {
          if (KEY.test(k) && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) good[k] = n;
          else bad('counts holds a key or number that is not allowed');
        }
        return Object.keys(good).length > 0 ? good : undefined;
      });
      list('codes', f.codes, CODE);
      list('sources', f.sources, SOURCE_NAME);
      keep('seconds', f.seconds, (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0, (x) => x as number);
      write(JSON.stringify(out));
    },
  };
}
