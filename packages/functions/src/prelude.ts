// Sandbox prelude (plan Track L Task 2): runs inside the VM before the user's code, on both hosts. Like
// `createHelpers`, `lockDownGlobals` is shipped as its own source text, so it must be self-contained (no imports,
// no outer references, erasable types only, no syntax a bundler would lower into injected helpers).
//
// What it does:
// - installs `h` (deep-frozen) on the global as a non-configurable, non-enumerable, getter-only property;
// - `Math.random()`, `Date.now()`, `Date()` (called as a function, any arguments) and `new Date()` with no
//   arguments throw `Error('Use h.date.now()')`. The replacement `Date` shares the original `Date.prototype`
//   (so `instanceof Date`, `Object.prototype.toString` and subclassing keep working) and takes over
//   `Date.prototype.constructor`, so `new (new Date(0)).constructor()`, `Reflect.construct(Date, [])`,
//   `Reflect.construct(Date, [], Other)` and `class extends Date` all reach the checking constructor. The original
//   constructor is referenced only from this closure; no intrinsic points back at it.
// - The host's timezone leaks into QuickJS under Emscripten (`getTimezoneOffset()` is the host's), which would make
//   browser and server results differ. So local time IS UTC here: the local getters/setters are the UTC ones,
//   `getTimezoneOffset()` is 0, `toString`/`toDateString`/`toTimeString`/`toLocale*String` are built from UTC fields
//   (same text QuickJS prints under TZ=UTC), `new Date(y, m, …)` means `Date.UTC(y, m, …)`, and zone-less strings
//   (`2026-01-01T05:00`, `Sep 7 2026 10:00`) are read as UTC by `new Date(s)` and `Date.parse(s)`.
// Not covered (best effort): a zone-less non-ISO string that falls in the host's DST gap; objects whose
// `valueOf`/`toString` change between calls.
import { HELPERS_SOURCE } from './helpers/create-helpers.ts';

export function lockDownGlobals(h: object): void {
  var MSG = 'Use h.date.now()';
  var g: any = globalThis;
  var reflectApply: (f: any, self: any, args: ArrayLike<any>) => any = Reflect.apply;
  var construct = Reflect.construct;
  var defineProperty = Object.defineProperty;

  function deepFreeze(v: any): void {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function') || Object.isFrozen(v)) return;
    Object.freeze(v);
    var keys = Reflect.ownKeys(v);
    for (var i = 0; i < keys.length; i++) {
      var d: any = Object.getOwnPropertyDescriptor(v, keys[i]);
      if (d && 'value' in d) deepFreeze(d.value);
    }
  }
  deepFreeze(h);
  // A getter, not a data property: QuickJS lets `Object.defineProperty` replace the value of a non-configurable,
  // non-writable data property of the global object (ordinary objects are fine), but refuses to redefine a
  // non-configurable accessor. Without a setter, assigning `h` throws in strict code.
  var getH = function (): object {
    return h;
  };
  Object.freeze(getH);
  defineProperty(g, 'h', { get: getH, configurable: false, enumerable: false });

  Math.random = function random(): number {
    throw new Error(MSG);
  };

  var O: any = Date;
  var proto: any = O.prototype;
  var oParse = O.parse;
  var oUTC = O.UTC;
  var getTime = proto.getTime;
  var local = [proto.getFullYear, proto.getMonth, proto.getDate, proto.getHours, proto.getMinutes, proto.getSeconds, proto.getMilliseconds];
  var utc: any = {};
  var fields = ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds'];
  for (var f = 0; f < fields.length; f++) {
    utc['get' + fields[f]] = proto['getUTC' + fields[f]];
    if (fields[f] !== 'Day') utc['set' + fields[f]] = proto['setUTC' + fields[f]];
  }

  var ISO_RE = /^(?:[+-]\d{6}|\d{4})(?:-\d{2}(?:-\d{2})?)?(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/;
  var ZONE_RE = /(?:^|[^A-Za-z])(?:GMT|UTC|UT|Z|[ECMP][SD]T)(?![A-Za-z])|\d:\d{2}(?::\d{2}(?:\.\d+)?)?\s*[+-]\d{2}:?\d{2}(?!\d)/;
  function parseUtc(s: string): number {
    var iso = ISO_RE.exec(s);
    if (iso) return iso[1] && !iso[2] ? oParse(s + 'Z') : oParse(s);
    var ms = oParse(s);
    if (ms !== ms || ZONE_RE.test(s)) return ms;
    // A zone-less legacy string was read in the host's local time: re-read its local fields as UTC.
    var d = construct(O, [ms]);
    return oUTC(
      reflectApply(local[0], d, []), reflectApply(local[1], d, []), reflectApply(local[2], d, []), reflectApply(local[3], d, []),
      reflectApply(local[4], d, []), reflectApply(local[5], d, []), reflectApply(local[6], d, []),
    );
  }
  function toPrimitive(v: any): any {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v;
    var exotic = v[Symbol.toPrimitive];
    if (exotic !== undefined && exotic !== null) return reflectApply(exotic, v, ['default']);
    var methods = ['valueOf', 'toString'];
    for (var i = 0; i < 2; i++) {
      var m = v[methods[i]];
      if (typeof m === 'function') {
        var r = reflectApply(m, v, []);
        if (r === null || (typeof r !== 'object' && typeof r !== 'function')) return r;
      }
    }
    throw new TypeError('Cannot convert object to primitive value');
  }

  var SafeDate: any = function Date(this: unknown): unknown {
    if (new.target === undefined || arguments.length === 0) throw new Error(MSG);
    var arg: any;
    if (arguments.length > 1) arg = reflectApply(oUTC, undefined, arguments);
    else {
      var v = arguments[0];
      var isDate = false;
      try {
        arg = reflectApply(getTime, v, []);
        isDate = true;
      } catch (e) {
        // not a Date object
      }
      if (!isDate) {
        var p = toPrimitive(v);
        arg = typeof p === 'string' ? parseUtc(p) : p;
      }
    }
    return construct(O, [arg], new.target);
  };
  defineProperty(SafeDate, 'length', { value: 7 });
  SafeDate.prototype = proto;
  defineProperty(proto, 'constructor', { value: SafeDate, writable: true, enumerable: false, configurable: true });
  SafeDate.UTC = oUTC;
  SafeDate.parse = function parse(s: unknown): number {
    return parseUtc(String(s));
  };
  SafeDate.now = function now(): number {
    throw new Error(MSG);
  };
  g.Date = SafeDate;

  // Local time is UTC.
  function method(name: string, fn: Function): void {
    defineProperty(proto, name, { value: fn, writable: true, enumerable: false, configurable: true });
  }
  function alias(name: string, target: any): void {
    var fn: any = function (this: any) {
      return reflectApply(target, this, arguments);
    };
    defineProperty(fn, 'name', { value: name });
    method(name, fn);
  }
  for (var k in utc) alias(k, utc[k]);
  method('getTimezoneOffset', function (this: any) {
    var t = reflectApply(getTime, this, []);
    return t !== t ? NaN : 0;
  });
  method('getYear', function (this: any) {
    return reflectApply(utc.getFullYear, this, []) - 1900;
  });
  method('setYear', function (this: any, y: unknown) {
    var n = Math.trunc(Number(y));
    return reflectApply(utc.setFullYear, this, [n >= 0 && n <= 99 ? 1900 + n : n]);
  });
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function pad(n: number, w: number): string {
    var s = String(Math.abs(n));
    while (s.length < w) s = '0' + s;
    return (n < 0 ? '-' : '') + s;
  }
  function parts(d: any): any {
    var t = reflectApply(getTime, d, []);
    if (t !== t) return null;
    var get = function (name: string) {
      return reflectApply(utc[name], d, []);
    };
    return { y: get('getFullYear'), mo: get('getMonth'), d: get('getDate'), wd: get('getDay'), h: get('getHours'), mi: get('getMinutes'), s: get('getSeconds') };
  }
  function datePart(p: any): string {
    return DAYS[p.wd] + ' ' + MONTHS[p.mo] + ' ' + pad(p.d, 2) + ' ' + pad(p.y, 4);
  }
  function timePart(p: any): string {
    return pad(p.h, 2) + ':' + pad(p.mi, 2) + ':' + pad(p.s, 2) + ' GMT+0000';
  }
  function localeDate(p: any): string {
    return pad(p.mo + 1, 2) + '/' + pad(p.d, 2) + '/' + pad(p.y, 4);
  }
  function localeTime(p: any): string {
    return pad(p.h % 12 === 0 ? 12 : p.h % 12, 2) + ':' + pad(p.mi, 2) + ':' + pad(p.s, 2) + (p.h < 12 ? ' AM' : ' PM');
  }
  function printer(name: string, render: (p: any) => string): void {
    var fn: any = function (this: any) {
      var p = parts(this);
      return p ? render(p) : 'Invalid Date';
    };
    defineProperty(fn, 'name', { value: name });
    method(name, fn);
  }
  printer('toString', function (p) { return datePart(p) + ' ' + timePart(p); });
  printer('toDateString', datePart);
  printer('toTimeString', timePart);
  printer('toLocaleString', function (p) { return localeDate(p) + ', ' + localeTime(p); });
  printer('toLocaleDateString', localeDate);
  printer('toLocaleTimeString', localeTime);
}

/**
 * The sandbox prelude: VM source evaluating to `(now) => h`. Calling it builds the helpers for the call's clock,
 * locks the globals down and returns the frozen `h` (also passed to the user's function as its second argument).
 */
export const PRELUDE_SOURCE: string =
  '(function (createHelpers, lockDownGlobals) {\n  return function (now) {\n    var h = createHelpers(now);\n    lockDownGlobals(h);\n    return h;\n  };\n})(' +
  HELPERS_SOURCE + ',\n(' + lockDownGlobals.toString() + '))';
