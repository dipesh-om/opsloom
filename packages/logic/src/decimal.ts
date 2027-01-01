// Exact decimal arithmetic for rules (spec 2026-09-30-rules-engine-design.md §4.2).
//
// A Dec is c / 10^s with a BigInt coefficient c and an integer scale s, normalised so that c has no trailing
// zeros (so s may be negative for large round numbers: 1200 is c=12, s=-2; the plan's "s ≥ 0" is relaxed, and the
// normal form keeps equality and compare independent of how a value was written). I/O free, no floats anywhere.
//
// Bounds: at most MAX_DIGITS significant digits and |s| ≤ MAX_SCALE, so every value prints in under ~600
// characters and no operation builds an integer of more than ~1,000 digits. Every double fits (5e-324 has s=324).

export type DecErrorCode = 'invalid_argument' | 'division_by_zero' | 'limit';

export class DecError extends Error {
  readonly code: DecErrorCode;
  constructor(code: DecErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DecError';
    this.code = code;
  }
}

/** The coefficient may have at most this many (significant) digits. */
export const MAX_DIGITS = 200;
/** The scale stays within ±MAX_SCALE (values from about 1e-400 to 1e600); past it is DecError('limit'). */
export const MAX_SCALE = 400;
/** Aligning two values whose scales differ by more than this is refused (it would build enormous integers). */
const MAX_ALIGN = 400;

// Unambiguous (one way to split the digits), so a long non-number fails in linear time.
const NUM_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const TEN = 10n;
const SAFE = 9007199254740992n; // 2^53
const POW10_DOUBLE: number[] = Array.from({ length: 23 }, (_, i) => Number(`1e${i}`));
const pow10 = (n: number): bigint => TEN ** BigInt(n);
const absBig = (x: bigint): bigint => (x < 0n ? -x : x);
const signBig = (x: bigint): bigint => (x < 0n ? -1n : x > 0n ? 1n : 0n);

/** Divide, rounding half away from zero. */
function divRound(num: bigint, den: bigint): bigint {
  const q = num / den;
  const r = num % den;
  if (r !== 0n && 2n * absBig(r) >= absBig(den)) return q + signBig(num) * signBig(den);
  return q;
}

export class Dec {
  readonly c: bigint;
  readonly s: number;

  private constructor(c: bigint, s: number) {
    this.c = c;
    this.s = s;
  }

  /** Build from a coefficient and scale, normalising and enforcing the size and scale limits. */
  private static make(c: bigint, s: number): Dec {
    if (c === 0n) return new Dec(0n, 0);
    if (c < SAFE && c > -SAFE) {
      // Below 2^53 the coefficient is an exact double, and dividing a multiple of ten by ten is exact: strip the trailing
      // zeros with number arithmetic (at most 16 digits, so the digit limit cannot be hit).
      let n = Number(c);
      let zeros = 0;
      while (n % 10 === 0) {
        n /= 10;
        zeros++;
      }
      if (zeros === 0) {
        if (Math.abs(s) > MAX_SCALE) throw new DecError('limit', 'number out of range');
        return new Dec(c, s);
      }
      s -= zeros;
      if (Math.abs(s) > MAX_SCALE) throw new DecError('limit', 'number out of range');
      return new Dec(BigInt(n), s);
    }
    const text = absBig(c).toString();
    let zeros = 0;
    while (text.charCodeAt(text.length - 1 - zeros) === 48) zeros++;
    if (text.length - zeros > MAX_DIGITS) throw new DecError('limit', `more than ${MAX_DIGITS} digits`);
    if (zeros > 0) {
      c /= pow10(zeros);
      s -= zeros;
    }
    if (Math.abs(s) > MAX_SCALE) throw new DecError('limit', 'number out of range');
    return new Dec(c, s);
  }

  static readonly ZERO: Dec = new Dec(0n, 0);
  static readonly ONE: Dec = new Dec(1n, 0);

  static from(v: number | string | bigint | Dec): Dec {
    if (v instanceof Dec) return v;
    if (typeof v === 'bigint') return Dec.make(v, 0);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new DecError('invalid_argument', 'not a finite number');
      return Dec.fromDouble(v) ?? Dec.parse(String(v));
    }
    if (typeof v === 'string') return Dec.parse(v.trim());
    throw new DecError('invalid_argument', 'not a number');
  }

  /**
   * The common case without the general parser: a double whose shortest text is plain digits with at most 15 of them
   * (every whole-paise amount). The digits then fit a double exactly, so trailing zeros can be stripped with number
   * arithmetic. Anything else (an exponent, more digits) is null and goes the general way, to the same result.
   */
  private static fromDouble(v: number): Dec | null {
    // Whole hundredths (money): if r / 100 is the very double v, then "r with two decimals" parses to v, and below 1e13
    // doubles are denser than 0.01, so it is the shortest text that does: the digits String(v) would give.
    if (v < 1e13 && v > -1e13) {
      const r = Math.round(v * 100);
      if (r / 100 === v) {
        if (r === 0) return Dec.ZERO;
        let c = r;
        let scale = 2;
        while (c % 10 === 0) {
          c /= 10;
          scale--;
        }
        return new Dec(BigInt(c), scale);
      }
    }
    const text = String(v);
    const neg = text.charCodeAt(0) === 45;
    const from = neg ? 1 : 0;
    let digits = 0;
    let c = 0;
    let dot = -1;
    for (let i = from; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 46) {
        if (dot >= 0) return null;
        dot = i;
      } else if (ch >= 48 && ch <= 57) {
        c = c * 10 + (ch - 48);
        digits++;
      } else return null; // 'e', 'I', 'N'
    }
    if (digits === 0 || digits > 15) return null;
    if (c === 0) return Dec.ZERO;
    let scale = dot < 0 ? 0 : text.length - 1 - dot;
    while (c % 10 === 0) {
      c /= 10;
      scale--;
    }
    return new Dec(BigInt(neg ? -c : c), scale);
  }

  static tryFrom(v: unknown): Dec | null {
    if (typeof v !== 'number' && typeof v !== 'string' && typeof v !== 'bigint' && !(v instanceof Dec)) return null;
    try {
      return Dec.from(v);
    } catch {
      return null;
    }
  }

  private static parse(text: string): Dec {
    const m = NUM_RE.exec(text);
    if (!m) throw new DecError('invalid_argument', 'not a decimal number');
    const [, sign, whole, frac, bareFrac, exp] = m;
    const int = whole !== undefined ? whole : '';
    const fraction = whole !== undefined ? (frac ?? '') : (bareFrac ?? '');
    const e = exp === undefined ? 0 : Number(exp);
    if (!Number.isSafeInteger(e) || Math.abs(e) > 100_000) throw new DecError('limit', 'exponent too large');
    // Trim zeros on the text (no regex, no BigInt work on them): leading ones are dropped, trailing ones move the scale.
    const all = int + fraction;
    let start = 0;
    let end = all.length;
    while (start < end && all.charCodeAt(start) === 48) start++;
    while (end > start && all.charCodeAt(end - 1) === 48) end--;
    if (start === end) return Dec.ZERO;
    if (end - start > MAX_DIGITS) throw new DecError('limit', `more than ${MAX_DIGITS} digits`);
    const scale = fraction.length - e - (all.length - end);
    if (Math.abs(scale) > MAX_SCALE) throw new DecError('limit', 'number out of range');
    const c = BigInt(all.slice(start, end));
    return Dec.make(sign === '-' ? -c : c, scale);
  }

  /** Both coefficients at the larger scale. */
  private static align(a: Dec, b: Dec): [bigint, bigint, number] {
    if (a.s === b.s) return [a.c, b.c, a.s];
    if (Math.abs(a.s - b.s) > MAX_ALIGN) throw new DecError('limit', 'scales too far apart');
    if (a.s > b.s) return [a.c, b.c * pow10(a.s - b.s), a.s];
    return [a.c * pow10(b.s - a.s), b.c, b.s];
  }

  add(d: Dec): Dec {
    const [x, y, s] = Dec.align(this, d);
    return Dec.make(x + y, s);
  }
  sub(d: Dec): Dec {
    const [x, y, s] = Dec.align(this, d);
    return Dec.make(x - y, s);
  }
  mul(d: Dec): Dec {
    return Dec.make(this.c * d.c, this.s + d.s);
  }

  /** Quotient to `places` decimal places (default 20), half away from zero. */
  div(d: Dec, places = 20): Dec {
    if (d.c === 0n) throw new DecError('division_by_zero');
    if (!Number.isFinite(places)) throw new DecError('invalid_argument', 'places must be a finite number');
    const p = Math.trunc(places);
    const e = p + d.s - this.s;
    if (Math.abs(e) > 1000) throw new DecError('limit', 'scales too far apart');
    const q = e >= 0 ? divRound(this.c * pow10(e), d.c) : divRound(this.c, d.c * pow10(-e));
    return Dec.make(q, p);
  }

  /** Remainder with the sign of the dividend, as JS `%`. */
  mod(d: Dec): Dec {
    if (d.c === 0n) throw new DecError('division_by_zero');
    const [x, y, s] = Dec.align(this, d);
    return Dec.make(x % y, s);
  }

  neg(): Dec {
    return new Dec(-this.c, this.s);
  }
  abs(): Dec {
    return this.c < 0n ? this.neg() : this;
  }

  /** Truncated and clamped to -10..10 as roundHalfAway does (so ±Infinity is ±10); NaN counts as 0. */
  private static clampPlaces(places: number): number {
    const p = Math.trunc(Number(places));
    if (Number.isNaN(p)) return 0;
    return Math.max(-10, Math.min(10, p));
  }

  /** Round half away from zero to `places` (clamped to -10..10). */
  round(places = 0): Dec {
    const p = Dec.clampPlaces(places);
    if (this.s <= p) return this;
    return Dec.make(divRound(this.c, pow10(this.s - p)), p);
  }
  /** Round towards negative infinity. */
  floor(places = 0): Dec {
    const p = Dec.clampPlaces(places);
    if (this.s <= p) return this;
    const div = pow10(this.s - p);
    let q = this.c / div;
    if (this.c % div < 0n) q -= 1n;
    return Dec.make(q, p);
  }
  /** Round towards positive infinity. */
  ceil(places = 0): Dec {
    const p = Dec.clampPlaces(places);
    if (this.s <= p) return this;
    const div = pow10(this.s - p);
    let q = this.c / div;
    if (this.c % div > 0n) q += 1n;
    return Dec.make(q, p);
  }

  /** Total: values of any two magnitudes compare (no alignment limit), by sign, then magnitude, then digits. */
  cmp(d: Dec): -1 | 0 | 1 {
    const sa = this.sign();
    const sb = d.sign();
    if (sa !== sb) return sa < sb ? -1 : 1;
    if (sa === 0) return 0;
    // The position of the leading digit: the number of digits before the point (≤ 0 for |x| < 0.1).
    const ea = absBig(this.c).toString().length - this.s;
    const eb = absBig(d.c).toString().length - d.s;
    if (ea !== eb) return (ea > eb ? 1 : -1) * sa as -1 | 1;
    // Same leading position: the scales differ by at most MAX_DIGITS, so aligning is cheap.
    const [x, y] = Dec.align(this, d);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  eq(d: Dec): boolean {
    return this.cmp(d) === 0;
  }
  isZero(): boolean {
    return this.c === 0n;
  }
  sign(): -1 | 0 | 1 {
    return this.c < 0n ? -1 : this.c > 0n ? 1 : 0;
  }

  /** Plain notation, no exponent, never "-0". */
  toString(): string {
    if (this.c === 0n) return '0';
    const neg = this.c < 0n;
    const digits = absBig(this.c).toString();
    let out: string;
    if (this.s <= 0) out = digits + '0'.repeat(-this.s);
    else if (digits.length > this.s) out = `${digits.slice(0, digits.length - this.s)}.${digits.slice(digits.length - this.s)}`;
    else out = `0.${'0'.repeat(this.s - digits.length)}${digits}`;
    return neg ? `-${out}` : out;
  }

  /** A JSON number: `Number(toString())`, never -0; a value past the double range is DecError('limit'). */
  toNumber(): number {
    // A coefficient below 2^53 and a power of ten up to 10^22 are both exact doubles, and one division or product of
    // two exact doubles is correctly rounded, which is what Number(text) is: the same double without building the text.
    const c = this.c;
    if (c < SAFE && c > -SAFE && this.s >= -22 && this.s <= 22) {
      const n = this.s >= 0 ? Number(c) / POW10_DOUBLE[this.s] : Number(c) * POW10_DOUBLE[-this.s];
      return n === 0 ? 0 : n;
    }
    const n = Number(this.toString());
    if (!Number.isFinite(n)) throw new DecError('limit', 'number out of range');
    return n === 0 ? 0 : n;
  }

  toJSON(): string {
    return this.toString();
  }
}
