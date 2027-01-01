// Helper library `h` for Functions (plan Track L Task 2). `createHelpers` is evaluated INSIDE the QuickJS VM from its
// own source text (`HELPERS_SOURCE`), so the same code runs on the server and in the browser worker. Rules for the
// function body, which must survive `.toString()` after type stripping (Node) or bundling (esbuild):
// - no imports and no references to anything outside its own body (only ECMAScript intrinsics);
// - only erasable type annotations; no syntax a bundler would lower into injected helpers (no object spread,
//   rest/destructuring, optional chaining, `??`, classes);
// - no `Intl`, no `Date` (calendar arithmetic is done by hand), no host APIs.
// Bad arguments throw `Error('h.<group>.<name>: …')`; `date.parse`, `number.parse` and the empty-list aggregates
// return `null` as the plan specifies.

export type DateString = string;
type NumberFormatOptions = { decimals?: number; grouping?: 'intl' | 'indian' | 'none'; prefix?: string };

export interface Helpers {
  date: {
    now(): string;
    today(): string;
    parse(s: unknown): string | null;
    addDays(d: DateString, n: number): string;
    addMonths(d: DateString, n: number): string;
    diffDays(a: DateString, b: DateString): number;
    startOfMonth(d: DateString): string;
    endOfMonth(d: DateString): string;
    isBefore(a: DateString, b: DateString): boolean;
    format(d: DateString, pattern: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MMM D, YYYY'): string;
  };
  math: {
    round(n: number, places?: number): number;
    sum(xs: number[]): number;
    avg(xs: number[]): number | null;
    min(xs: number[]): number | null;
    max(xs: number[]): number | null;
    clamp(n: number, lo: number, hi: number): number;
  };
  string: {
    trim(s: string): string;
    lower(s: string): string;
    upper(s: string): string;
    pad(s: string, len: number, ch?: string, side?: 'start' | 'end'): string;
    slug(s: string): string;
    contains(s: string, sub: string, opts?: { ci?: boolean }): boolean;
    template(tpl: string, data: unknown): string;
  };
  number: {
    format(n: number, opts?: NumberFormatOptions): string;
    parse(s: unknown): number | null;
  };
  json: {
    get(obj: unknown, path: string | Array<string | number>, fallback?: unknown): unknown;
    pick(obj: object, keys: string[]): Record<string, unknown>;
    omit(obj: object, keys: string[]): Record<string, unknown>;
    clone<T>(v: T): T;
    merge(a: object, b: object): Record<string, unknown>;
  };
}

export function createHelpers(nowIso: string): Helpers {
  var DAY_MS = 86400000;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var hasOwn = Object.prototype.hasOwnProperty;
  var isArray = Array.isArray;
  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  var INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

  function fail(where: string, message: string): never {
    throw new Error('h.' + where + ': ' + message);
  }
  function isForbiddenKey(k: string): boolean {
    return k === '__proto__' || k === 'constructor' || k === 'prototype';
  }
  function isPlainObject(v: any): boolean {
    return v !== null && typeof v === 'object' && !isArray(v);
  }
  function pad2(n: number): string {
    return n < 10 ? '0' + n : String(n);
  }
  function pad4(n: number): string {
    var s = String(n);
    while (s.length < 4) s = '0' + s;
    return s;
  }

  // ---- calendar arithmetic (proleptic Gregorian, UTC) ----
  function isLeap(y: number): boolean {
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  }
  function daysInMonth(y: number, m: number): number {
    return m === 2 ? (isLeap(y) ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  }
  // Days since 1970-01-01 for a civil date (H. Hinnant's algorithm).
  function toDayNumber(y: number, m: number, d: number): number {
    var yy = m <= 2 ? y - 1 : y;
    var era = Math.floor(yy / 400);
    var yoe = yy - era * 400;
    var doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    var doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  }
  function fromDayNumber(z: number): { y: number; m: number; d: number } {
    z += 719468;
    var era = Math.floor(z / 146097);
    var doe = z - era * 146097;
    var yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    var doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    var mp = Math.floor((5 * doy + 2) / 153);
    var d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    var m = mp < 10 ? mp + 3 : mp - 9;
    return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m: m, d: d };
  }

  // A parsed date: `ms` since the epoch (UTC) and whether the input was a date-only `YYYY-MM-DD`.
  type Parsed = { ms: number; dateOnly: boolean };
  function parseDate(s: unknown): Parsed | null {
    if (typeof s !== 'string') return null;
    var m = DATE_RE.exec(s);
    if (m) {
      var y = +m[1], mo = +m[2], d = +m[3];
      if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
      return { ms: toDayNumber(y, mo, d) * DAY_MS, dateOnly: true };
    }
    var i = INSTANT_RE.exec(s);
    if (!i) return null;
    var iy = +i[1], imo = +i[2], id = +i[3], hh = +i[4], mi = +i[5], ss = i[6] === undefined ? 0 : +i[6];
    var frac = i[7] === undefined ? 0 : +(i[7] + '00').slice(0, 3);
    if (imo < 1 || imo > 12 || id < 1 || id > daysInMonth(iy, imo) || hh > 23 || mi > 59 || ss > 59) return null;
    var offset = 0;
    if (i[8] !== 'Z') {
      var oh = +i[8].slice(1, 3), om = +i[8].slice(4, 6);
      if (oh > 23 || om > 59) return null;
      offset = (i[8].charAt(0) === '-' ? -1 : 1) * (oh * 60 + om) * 60000;
    }
    return { ms: toDayNumber(iy, imo, id) * DAY_MS + ((hh * 60 + mi) * 60 + ss) * 1000 + frac - offset, dateOnly: false };
  }
  function need(where: string, s: unknown): Parsed {
    var p = parseDate(s);
    if (!p) fail(where, 'invalid date ' + JSON.stringify(s) + ' (expected YYYY-MM-DD or an ISO instant)');
    return p as Parsed;
  }
  function needInt(where: string, n: unknown): number {
    if (typeof n !== 'number' || !Number.isInteger(n)) fail(where, 'n must be an integer');
    return n as number;
  }
  function dayOf(ms: number): number {
    return Math.floor(ms / DAY_MS);
  }
  function formatDay(day: number): string {
    var c = fromDayNumber(day);
    return pad4(c.y) + '-' + pad2(c.m) + '-' + pad2(c.d);
  }
  function formatInstant(ms: number): string {
    var day = dayOf(ms);
    var t = ms - day * DAY_MS;
    var msPart = t % 1000;
    return formatDay(day) + 'T' + pad2(Math.floor(t / 3600000)) + ':' + pad2(Math.floor(t / 60000) % 60) + ':' +
      pad2(Math.floor(t / 1000) % 60) + '.' + (msPart < 10 ? '00' : msPart < 100 ? '0' : '') + msPart + 'Z';
  }
  function output(p: Parsed, ms: number): string {
    return p.dateOnly ? formatDay(dayOf(ms)) : formatInstant(ms);
  }

  // ---- numbers ----
  // Postgres round(numeric, places): half away from zero on the decimal text, so round(1.005, 2) === 1.01;
  // places clamped to -10..10. Same results as JSONLogic `round` (@wb/forms roundHalfAway), except that numbers
  // printed in exponent form are shifted on the text too (roundHalfAway multiplies there: round(1e21, 2) drifts).
  function round(n: number, places?: number): number {
    if (typeof n !== 'number') fail('math.round', 'n must be a number');
    if (places !== undefined && typeof places !== 'number') fail('math.round', 'places must be a number');
    if (!isFinite(n)) return n;
    var p = Math.max(-10, Math.min(10, Math.trunc(places || 0)));
    var sign = n < 0 ? -1 : 1;
    var ax = Math.abs(n);
    // Shift the decimal exponent on the text (no binary multiplication), also for numbers printed as `1e+21`.
    var a = String(ax).split('e');
    var shifted = String(Math.round(Number(a[0] + 'e' + (Number(a[1] || 0) + p)))).split('e');
    var out = sign * Number(shifted[0] + 'e' + (Number(shifted[1] || 0) - p));
    return out === 0 ? 0 : out;
  }
  function numbers(where: string, xs: unknown): number[] {
    if (!isArray(xs)) fail(where, 'expected an array of numbers');
    var list = xs as unknown[];
    for (var i = 0; i < list.length; i++) if (typeof list[i] !== 'number') fail(where, 'item ' + i + ' is not a number');
    return list as number[];
  }
  function groupDigits(int: string, grouping: string): string {
    if (grouping === 'none' || int.length <= 3) return int;
    var last = int.slice(-3);
    var rest = int.slice(0, -3);
    var size = grouping === 'indian' ? 2 : 3;
    var parts = [];
    while (rest.length > size) {
      parts.unshift(rest.slice(-size));
      rest = rest.slice(0, -size);
    }
    parts.unshift(rest);
    return parts.join(',') + ',' + last;
  }
  function needString(where: string, s: unknown): string {
    if (typeof s !== 'string') fail(where, 'expected a string');
    return s as string;
  }

  // ---- json ----
  function clone(v: any): any {
    if (isArray(v)) return v.map(clone);
    if (v !== null && typeof v === 'object') {
      var out: any = {};
      var keys = Object.keys(v);
      for (var i = 0; i < keys.length; i++) if (!isForbiddenKey(keys[i])) out[keys[i]] = clone(v[keys[i]]);
      return out;
    }
    return v;
  }
  function mergeInto(target: any, source: any): any {
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (isForbiddenKey(k)) continue;
      var sv = source[k];
      target[k] = isPlainObject(sv) && hasOwn.call(target, k) && isPlainObject(target[k]) ? mergeInto(target[k], sv) : clone(sv);
    }
    return target;
  }
  function splitPath(path: unknown): Array<string> {
    if (typeof path === 'string') return path === '' ? [] : path.split('.');
    if (isArray(path)) return (path as unknown[]).map(function (p) { return String(p); });
    return fail('json.get', 'path must be a string or an array');
  }
  var MISSING = {};
  function lookup(obj: any, path: unknown, where: string): any {
    var parts = where === 'json.get' ? splitPath(path) : String(path).split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || typeof cur !== 'object' || isForbiddenKey(parts[i]) || !hasOwn.call(cur, parts[i])) return MISSING;
      cur = cur[parts[i]];
    }
    return cur === undefined ? MISSING : cur;
  }
  function selectKeys(where: string, obj: any, keys: unknown, keep: boolean): any {
    if (!isPlainObject(obj)) fail(where, 'obj must be an object');
    if (!isArray(keys)) fail(where, 'keys must be an array');
    var wanted = (keys as unknown[]).map(function (k) { return String(k); });
    var out: any = {};
    var own = Object.keys(obj);
    for (var i = 0; i < own.length; i++) {
      var k = own[i];
      if (!isForbiddenKey(k) && (wanted.indexOf(k) >= 0) === keep) out[k] = clone(obj[k]);
    }
    return out;
  }

  return {
    date: {
      now: function () { return nowIso; },
      today: function () { return formatDay(dayOf(need('date.today', nowIso).ms)); },
      parse: function (s: unknown) {
        var p = parseDate(s);
        return p ? output(p, p.ms) : null;
      },
      addDays: function (d: string, n: number) {
        var p = need('date.addDays', d);
        return output(p, p.ms + needInt('date.addDays', n) * DAY_MS);
      },
      addMonths: function (d: string, n: number) {
        var p = need('date.addMonths', d);
        var k = needInt('date.addMonths', n);
        var day = dayOf(p.ms);
        var c = fromDayNumber(day);
        var total = c.y * 12 + (c.m - 1) + k;
        var y = Math.floor(total / 12), m = total - y * 12 + 1;
        var target = toDayNumber(y, m, Math.min(c.d, daysInMonth(y, m)));
        return output(p, p.ms + (target - day) * DAY_MS);
      },
      diffDays: function (a: string, b: string) {
        return dayOf(need('date.diffDays', a).ms) - dayOf(need('date.diffDays', b).ms);
      },
      startOfMonth: function (d: string) {
        var c = fromDayNumber(dayOf(need('date.startOfMonth', d).ms));
        return pad4(c.y) + '-' + pad2(c.m) + '-01';
      },
      endOfMonth: function (d: string) {
        var c = fromDayNumber(dayOf(need('date.endOfMonth', d).ms));
        return pad4(c.y) + '-' + pad2(c.m) + '-' + pad2(daysInMonth(c.y, c.m));
      },
      isBefore: function (a: string, b: string) {
        return need('date.isBefore', a).ms < need('date.isBefore', b).ms;
      },
      format: function (d: string, pattern: string) {
        var c = fromDayNumber(dayOf(need('date.format', d).ms));
        if (pattern === 'YYYY-MM-DD') return pad4(c.y) + '-' + pad2(c.m) + '-' + pad2(c.d);
        if (pattern === 'DD/MM/YYYY') return pad2(c.d) + '/' + pad2(c.m) + '/' + pad4(c.y);
        if (pattern === 'MMM D, YYYY') return MONTHS[c.m - 1] + ' ' + c.d + ', ' + pad4(c.y);
        return fail('date.format', 'unsupported pattern ' + JSON.stringify(pattern) + " (use 'YYYY-MM-DD', 'DD/MM/YYYY' or 'MMM D, YYYY')");
      },
    },
    math: {
      round: round,
      sum: function (xs: number[]) {
        var list = numbers('math.sum', xs);
        var s = 0;
        for (var i = 0; i < list.length; i++) s += list[i];
        return s;
      },
      avg: function (xs: number[]) {
        var list = numbers('math.avg', xs);
        if (list.length === 0) return null;
        var s = 0;
        for (var i = 0; i < list.length; i++) s += list[i];
        return s / list.length;
      },
      min: function (xs: number[]) {
        var list = numbers('math.min', xs);
        return list.length === 0 ? null : Math.min.apply(null, list);
      },
      max: function (xs: number[]) {
        var list = numbers('math.max', xs);
        return list.length === 0 ? null : Math.max.apply(null, list);
      },
      clamp: function (n: number, lo: number, hi: number) {
        if (typeof n !== 'number' || typeof lo !== 'number' || typeof hi !== 'number') fail('math.clamp', 'n, lo and hi must be numbers');
        if (lo > hi) fail('math.clamp', 'lo must not be greater than hi');
        return Math.min(hi, Math.max(lo, n));
      },
    },
    string: {
      trim: function (s: string) { return needString('string.trim', s).trim(); },
      lower: function (s: string) { return needString('string.lower', s).toLowerCase(); },
      upper: function (s: string) { return needString('string.upper', s).toUpperCase(); },
      pad: function (s: string, len: number, ch?: string, side?: string) {
        var str = needString('string.pad', s);
        var fill = ch === undefined ? ' ' : ch;
        if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > 10000) fail('string.pad', 'len must be an integer between 0 and 10000');
        if (typeof fill !== 'string' || fill === '') fail('string.pad', 'ch must be a non-empty string');
        if (side === undefined || side === 'start') return str.padStart(len, fill);
        if (side === 'end') return str.padEnd(len, fill);
        return fail('string.pad', "side must be 'start' or 'end'");
      },
      slug: function (s: string) {
        return needString('string.slug', s).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
          .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      },
      contains: function (s: string, sub: string, opts?: { ci?: boolean }) {
        var str = needString('string.contains', s), part = needString('string.contains', sub);
        if (opts && opts.ci) return str.toLowerCase().indexOf(part.toLowerCase()) >= 0;
        return str.indexOf(part) >= 0;
      },
      // `{{path}}` replaced in one pass (substituted text is not re-scanned); missing, null or undefined → ''.
      template: function (tpl: string, data: unknown) {
        return needString('string.template', tpl).replace(/\{\{\s*([^{}]*?)\s*\}\}/g, function (_m: string, path: string) {
          var v = lookup(data, path, 'string.template');
          if (v === MISSING || v === null) return '';
          if (typeof v === 'object') return JSON.stringify(v);
          return String(v);
        });
      },
    },
    number: {
      // Without Intl: `decimals` (0..10, default: up to 10 with trailing zeros dropped), `grouping` ('intl' 1,234,567 |
      // 'indian' 12,34,567 | 'none'), `prefix` placed after the minus sign (-₹1,234).
      format: function (n: number, opts?: NumberFormatOptions) {
        var o: any = opts === undefined ? {} : opts;
        if (typeof n !== 'number' || !isFinite(n) || Math.abs(n) >= 1e21) fail('number.format', 'n must be a finite number below 1e21');
        if (o === null || typeof o !== 'object') fail('number.format', 'opts must be an object');
        var grouping = o.grouping === undefined ? 'intl' : o.grouping;
        if (grouping !== 'intl' && grouping !== 'indian' && grouping !== 'none') fail('number.format', "grouping must be 'intl', 'indian' or 'none'");
        if (o.decimals !== undefined && typeof o.decimals !== 'number') fail('number.format', 'decimals must be a number');
        if (o.prefix !== undefined && typeof o.prefix !== 'string') fail('number.format', 'prefix must be a string');
        var fixed = o.decimals === undefined;
        var places = fixed ? 10 : Math.max(0, Math.min(10, Math.trunc(o.decimals)));
        var r = round(n, places);
        var text = Math.abs(r).toFixed(places);
        if (fixed && text.indexOf('.') >= 0) text = text.replace(/\.?0+$/, '');
        var dot = text.indexOf('.');
        var int = dot >= 0 ? text.slice(0, dot) : text;
        var frac = dot >= 0 ? text.slice(dot) : '';
        return (r < 0 ? '-' : '') + (o.prefix || '') + groupDigits(int, grouping) + frac;
      },
      // ASCII digits with optional `,` separators and at most one `.`; anything else (including non-strings) → null.
      parse: function (s: unknown) {
        if (typeof s !== 'string') return null;
        var t = s.trim();
        if (!/^[+-]?(?:\d+(?:,\d+)*(?:\.\d+)?|\.\d+)$/.test(t)) return null;
        var v = Number(t.replace(/,/g, ''));
        return v === 0 ? 0 : v;
      },
    },
    json: {
      get: function (obj: unknown, path: string | Array<string | number>, fallback?: unknown) {
        var v = lookup(obj, path, 'json.get');
        return v === MISSING ? fallback : v;
      },
      pick: function (obj: object, keys: string[]) { return selectKeys('json.pick', obj, keys, true); },
      omit: function (obj: object, keys: string[]) { return selectKeys('json.omit', obj, keys, false); },
      clone: clone,
      // Deep merge of plain objects: b wins; arrays and scalars are replaced; inputs are not mutated.
      merge: function (a: object, b: object) {
        if (!isPlainObject(a) || !isPlainObject(b)) fail('json.merge', 'a and b must be objects');
        return mergeInto(clone(a), b);
      },
    },
  } as Helpers;
}

/** VM source text of `createHelpers`: an expression evaluating to the function. */
export const HELPERS_SOURCE: string = '(' + createHelpers.toString() + ')';
