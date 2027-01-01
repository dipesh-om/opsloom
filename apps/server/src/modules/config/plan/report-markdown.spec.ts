import type { CheckFinding, PlanDTO } from '@wb/types';
import { assertNoLeaks, findLeaks, redactReportText } from './leak-guard';
import { renderPlanReport } from './report-markdown';

const f = (over: Partial<CheckFinding> & Pick<CheckFinding, 'check' | 'verdict' | 'objectId' | 'code'>): CheckFinding => ({ message: '', ...over });
const plan = (findings: CheckFinding[], changes: PlanDTO['changes'] = []): PlanDTO => ({
  id: 'plan-1',
  status: 'ready',
  changes,
  findings,
  blocked: findings.some((x) => x.verdict === 'blocks'),
  reportMarkdown: '',
  targetHash: 'h',
  expiresAt: '2026-10-20T00:00:00Z',
});
/** Cells of a GFM table row: an unescaped pipe splits, a backslash escapes the next character. */
function gfmCells(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  const body = line.trim().replace(/^\|/, '');
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '\\' && i + 1 < body.length) {
      const nx = body[i + 1]!;
      cur += nx; // GFM: the escaped punctuation character stands for itself
      i++;
    } else if (c === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  return cells;
}
const ch = (op: 'add' | 'change' | 'rename' | 'remove', kind: string, key: string) => ({ op, id: `${kind}:${key}`, kind, key });

// Fictional seeded values; secrets are assembled at runtime.
const SEED_EMAIL = 'seedperson.one@example.test';
const SEED_PHONE = '+91 900-000-0009';
const SEED_PHONE2 = '5550100143';
const SEED_NAME = 'SEEDVAL-Asha-Verma';
const SEED_SECRET = ['sk', 'test', 'FAKE' + 'Zq8Lm2Xr9Tt4Vb7Nc1'].join('_');
const SEED_BEARER = 'Bearer ' + 'FAKEabc123XYZdef456GHIjkl789';
const SEED_UUID = '123e4567-e89b-42d3-a456-426614174000';

describe('[platform] plan report markdown', () => {
  it('report lists blocks first and shows counts', () => {
    const md = renderPlanReport(
      plan(
        [
          f({ check: 'x', verdict: 'warns', objectId: 'table:a', code: 'W1', message: 'warn one' }),
          f({ check: 'x', verdict: 'blocks', objectId: 'table:b', code: 'B1', message: 'block one' }),
          f({ check: 'x', verdict: 'safe', objectId: 'table:c', code: 'S1', message: 'fine' }),
        ],
        [ch('add', 'table', 'a'), ch('add', 'table', 'b'), ch('change', 'view', 'v'), ch('rename', 'column', 'c'), ch('remove', 'role', 'r'), ch('remove', 'role', 's'), ch('remove', 'role', 't')],
      ),
    );
    expect(md.split('\n')[0]).toBe('**Plan summary:** 2 adds, 1 changes, 1 renames, 3 removes; 1 blocks, 1 warns');
    expect(md.indexOf('## Blocks')).toBeGreaterThan(-1);
    expect(md.indexOf('## Blocks')).toBeLessThan(md.indexOf('## Warns'));
    expect(md.indexOf('block one')).toBeLessThan(md.indexOf('warn one'));
    expect(md).not.toContain('fine');
  });

  it('prints none for empty sections consistently', () => {
    const md = renderPlanReport(plan([]));
    for (const h of ['Blocks', 'Warns', 'Replay and live state', 'Access changes', 'Schedules', 'New webhook invokers']) expect(md).toContain(`## ${h}\n\nnone`);
  });

  it('caps record keys at 20 with an and-N-more tail and shows counts', () => {
    const keys = Array.from({ length: 27 }, (_, i) => `car_drop #${48000 + i}`);
    const md = renderPlanReport(plan([f({ check: 'live_state', verdict: 'warns', objectId: 'state:car_drop.x', code: 'ROWS', message: 'rows affected', count: 27, recordKeys: keys })]));
    expect(md).toContain('car_drop #48000');
    expect(md).toContain('car_drop #48019');
    expect(md).not.toContain('car_drop #48020');
    expect(md).toContain('… and 7 more');
    expect(md).toContain('| 27 |');
  });

  it('escapes pipes, backticks and newlines in table cells; parses per GFM as one cell', () => {
    const md = renderPlanReport(plan([f({ check: 'x', verdict: 'blocks', objectId: 'table:a|b', code: 'B', message: 'a | b\nsecond `line` x\\|y end\\' })]));
    const row = md.split('\n').find((l) => l.includes('table:a'))!;
    expect(row).toContain('a \\| b second \\`line\\`');
    expect(gfmCells(row)).toEqual(['table:a|b', 'B', 'a | b second `line` x\\|y end\\', '', '']);
  });

  it('escapes html, link and image syntax in cells so nothing renders', () => {
    const md = renderPlanReport(plan([f({ check: 'x', verdict: 'blocks', objectId: 'table:a', code: 'B', message: '<img src=x> [click](javascript:alert) ![i](x) <b>' })]));
    const row = md.split('\n').find((l) => l.includes('table:a'))!;
    expect(row).not.toMatch(/(?<!\\)[<>\[\]()]/);
    expect(gfmCells(row)[2]).toBe('<img src=x> [click](javascript:alert) ![i](x) <b>');
  });

  it('record keys are sorted, 20 is the boundary and each key is capped at 100 characters', () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => `k${String(n - i).padStart(3, '0')}`);
    const render = (keys: string[]) => renderPlanReport(plan([f({ check: 'live_state', verdict: 'warns', objectId: 'state:x', code: 'R', message: 'm', recordKeys: keys })]));
    const twenty = render(mk(20));
    expect(twenty).not.toContain('more');
    expect(twenty.indexOf('k001')).toBeLessThan(twenty.indexOf('k002'));
    const twentyOne = render(mk(21));
    expect(twentyOne).toContain('… and 1 more');
    expect(twentyOne).toContain('k020');
    expect(twentyOne).not.toContain('k021');
    expect(render(mk(21).reverse())).toBe(twentyOne);
    const long = render(['k'.repeat(150)]);
    expect(long).toContain('k'.repeat(99) + '…');
    expect(long).not.toContain('k'.repeat(100));
  });

  it('renders replay, live state, access, schedules and webhook invokers from findings', () => {
    const md = renderPlanReport(
      plan(
        [
          f({ check: 'replay', verdict: 'safe', objectId: 'workflow:car_drop', code: 'REPLAY', message: 'replayed', count: 12 }),
          f({ check: 'live_state', verdict: 'warns', objectId: 'workflow:car_drop', code: 'LIVE', message: 'in flight', count: 3, recordKeys: ['car_drop #1'] }),
          f({ check: 'access', verdict: 'warns', objectId: 'workflow:car_drop', code: 'ACCESS_WIDENED', message: 'role hub_lead gains start' }),
          f({ check: 'schedule', verdict: 'safe', objectId: 'invoker:nightly', code: 'NEXT', message: 'next runs 2026-10-20T02:00:00Z, 2026-10-21T02:00:00Z' }),
          f({ check: 'webhook', verdict: 'safe', objectId: 'invoker:intake_hook', code: 'NEW', message: 'new webhook' }),
        ],
        [ch('change', 'tableAccess', 'cars')],
      ),
    );
    const sec = (h: string) => md.slice(md.indexOf(`## ${h}`)).split(/\n## /)[0]!;
    expect(sec('Replay and live state')).toMatch(/car_drop.*12.*3/s);
    expect(sec('Access changes')).toContain('ACCESS_WIDENED');
    expect(sec('Access changes')).toContain('tableAccess');
    expect(sec('Schedules')).toContain('2026-10-20T02:00:00Z');
    expect(sec('New webhook invokers')).toContain('intake_hook');
    // unknown/section checks do not leak into Blocks/Warns unless blocking or warning verdicts
    expect(sec('Blocks')).toContain('none');
  });

  it('webhook section shows invoker keys only, never a url or token', () => {
    const token = 'tok' + 'FAKEq1w2e3r4t5y6u7i8o9p0';
    const md = renderPlanReport(plan([f({ check: 'webhook', verdict: 'warns', objectId: 'invoker:intake_hook', code: 'NEW', message: `new at https://hooks.example.test/in/${token}?key=${token}` })]));
    expect(md).toContain('intake_hook');
    expect(md).not.toContain(token);
    expect(md).not.toContain('hooks.example.test');
  });

  it('is deterministic and sorts findings within a verdict by objectId then code', () => {
    const a = f({ check: 'x', verdict: 'blocks', objectId: 'table:a', code: 'B2', message: 'm1' });
    const b = f({ check: 'x', verdict: 'blocks', objectId: 'table:a', code: 'B1', message: 'm2' });
    const c = f({ check: 'x', verdict: 'blocks', objectId: 'table:0', code: 'Z', message: 'm3' });
    const one = renderPlanReport(plan([a, b, c]));
    expect(renderPlanReport(plan([a, b, c]))).toBe(one);
    expect(renderPlanReport(plan([c, a, b]))).toBe(one);
    expect(one.indexOf('m3')).toBeLessThan(one.indexOf('m2'));
    expect(one.indexOf('m2')).toBeLessThan(one.indexOf('m1'));
  });

  it('leak (report markdown only; deployment rows and the CLI are not covered here): every rendered field is seeded and none appears', () => {
    const e = (n: number) => `fld${n}.seed@example.test`;
    const p = (n: number) => `55501001${String(n).padStart(2, '0')}`;
    const seeds = [SEED_EMAIL, SEED_PHONE, SEED_PHONE2, SEED_NAME, SEED_SECRET, SEED_BEARER.slice(7), SEED_UUID];
    const msg = `row ${SEED_EMAIL} phone ${SEED_PHONE} / ${SEED_PHONE2} key ${SEED_SECRET} auth ${SEED_BEARER} id ${SEED_UUID} postgres://svc:hunter2pw@db.example.test/x`;
    const fieldSeeds = [e(1), e(2), e(3), e(4), e(5), e(6), e(7), e(8), p(11), p(12), p(13), p(14), p(15), p(16), p(17)];
    const md = renderPlanReport(
      plan(
        [
          f({ check: 'x', verdict: 'blocks', objectId: `table:${SEED_EMAIL}`, code: p(11), message: msg, recordKeys: [SEED_EMAIL, SEED_PHONE2, SEED_UUID, 'car_drop #1'] }),
          f({ check: 'replay', verdict: 'warns', objectId: `workflow:${e(1)}`, code: p(12), message: msg, count: 1 }),
          f({ check: 'live_state', verdict: 'warns', objectId: `workflow:${e(1)}`, code: p(12), message: msg, count: 2 }),
          f({ check: 'replay', verdict: 'safe', objectId: e(2), code: p(13), message: msg, count: 1 }),
          f({ check: 'access', verdict: 'safe', objectId: `workflow:${e(3)}`, code: p(14), message: msg }),
          f({ check: 'schedule', verdict: 'safe', objectId: `invoker:${e(4)}`, code: p(15), message: msg }),
          f({ check: 'webhook', verdict: 'safe', objectId: `invoker:${e(5)}`, code: p(16), message: msg }),
          f({ check: 'webhook', verdict: 'safe', objectId: e(6), code: p(17), message: msg }),
        ],
        [ch('change', 'tableAccess', e(7)), { op: 'add', id: 'x', kind: e(8), key: 'k' }],
      ),
    );
    expect(findLeaks(md, [...seeds, ...fieldSeeds])).toEqual([]);
    expect(md).not.toContain('hunter2pw');
    expect(md).toContain('\\[redacted\\]');
    expect(md).toContain('car_drop #1');
    expect(() => assertNoLeaks({ report: md }, [...seeds, ...fieldSeeds])).not.toThrow();
  });

  it('field diffs, fromKey and id placed on changes never appear in the report', () => {
    const changes = [
      { op: 'change', id: `id-${SEED_NAME}`, kind: 'tableAccess', key: 'cars', fromKey: SEED_NAME + '-from', fields: [{ path: 'p', before: SEED_NAME + '-before', after: SEED_NAME + '-after' }], rows: { added: [SEED_NAME + '-row'], changed: [], removed: [] } },
    ] as unknown as PlanDTO['changes'];
    const md = renderPlanReport(plan([], changes));
    expect(md).toContain('tableAccess');
    expect(md).not.toContain('SEEDVAL');
  });
});

describe('[platform] leak guard', () => {
  it('redacts email, phone, uuid and secret shapes without echoing them', () => {
    for (const s of [SEED_EMAIL, SEED_PHONE, SEED_PHONE2, SEED_UUID, SEED_SECRET, SEED_BEARER, 'https://u:pw123456@h.example.test/p', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4']) {
      const out = redactReportText(`x ${s} y`);
      expect(out).toContain('[redacted]');
      expect(out).not.toContain(s);
    }
  });

  it('does not redact dates, references, epochs, keys or short numbers', () => {
    for (const s of ['2026-10-16T10:00:00Z', '2026-10-16 10:00:00', '16-10-2026 10:30', 'INV-2026-10-0001', '1760000000', '1760000000000', 'car_drop #48213', 'column:car.hub', 'tables/car_drop/table.yaml', 'workflow:car_drop', 'next run 2026-10-20T02:00:00Z', 'a_very_long_snake_case_identifier_name_here']) {
      expect(redactReportText(s)).toBe(s);
    }
  });

  it('redacts phones glued to a short prefix, and long digit runs entirely', () => {
    for (const s of ['mob-9000000008', 'ph#9000000008', 'tel9000000008', 'id_9000000008', '9000000008123456789012345678', '12345678901234567890abcdef', 'x 90000000089000000008 y']) {
      const out = redactReportText(s);
      expect(out).toContain('[redacted]');
      expect(out).not.toMatch(/\d{4}/);
      expect(out).not.toMatch(/[a-f]{6}/);
    }
    expect(redactReportText('9000000008123456789012345678')).toBe('[redacted]');
  });

  it('dates do not hide partial phones; real dates stay', () => {
    for (const s of ['9876-54-3210', '98/76/5432 10', '98-76-5432 10', '2026-13-45 99', '98765-43-21098']) expect(redactReportText(s)).toBe('[redacted]');
    for (const s of ['2026-10-19', '2026-10-19 08:30', '2026-10-19T08:30:15.123+05:30', '19/10/2026 08:30', '19-10-2026']) expect(redactReportText(s)).toBe(s);
  });

  it('redacts key=value secrets outside urls, hyphenated prefixed keys and long hex or lowercase tokens', () => {
    const cases: [string, string][] = [
      ['password=Hunter2pw', 'Hunter2pw'],
      ['pwd: Hunter2pw', 'Hunter2pw'],
      ['x api_key=abcd1234efgh', 'abcd1234efgh'],
      ['api-key = zz99yy88', 'zz99yy88'],
      ['access_token=abc.def', 'abc.def'],
      ['secret="two words"', 'two words'],
      ['auth=qwerty123', 'qwerty123'],
      ['key=abc123xyz', 'abc123xyz'],
      ['sk-ant-api03-FAKEq8Lm2Xr9Tt4Vb7', 'FAKEq8Lm2Xr9Tt4Vb7'],
      ['sk-FAKEq8Lm2Xr9Tt4Vb7Nc1', 'FAKEq8Lm2Xr9Tt4Vb7Nc1'],
      ['0123456789abcdef01234567', '0123456789abcdef01234567'],
      ['a8f3k2m9q1z7x4c6v5b2n8m1l0p3o9i7', 'a8f3k2m9q1z7x4c6v5b2n8m1l0p3o9i7'],
    ];
    for (const [s, secret] of cases) {
      const out = redactReportText(s);
      expect(out).toContain('[redacted]');
      expect(out).not.toContain(secret);
    }
  });

  it('keeps identifier-like names (words, camel case, underscores) but redacts random tokens', () => {
    for (const s of ['Car_Drop_Hub_Lead_Access_V2', 'tableAccessCarDropHub2Fields', 'workflow:CarDropHubLeadAccessV2Final', 'Car-Drop-Hub-Lead-Access-V2-Final']) expect(redactReportText(s)).toBe(s);
    for (const s of ['Zq8Lm2Xr9Tt4Vb7Nc1Hk3Pw5Dg6', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4']) expect(redactReportText(s)).toBe('[redacted]');
  });

  it('normalises arabic-indic and fullwidth digits and the fullwidth at sign before matching', () => {
    expect(redactReportText('call \u0669\u0668\u0667\u0666\u0665\u0664\u0663\u0662\u0661\u0660 now')).toBe('call [redacted] now');
    expect(redactReportText('mail a.b\uFF20example.test now')).toBe('mail [redacted] now');
  });

  it('truncates by code points, never splitting a surrogate pair', () => {
    const out = redactReportText('\u{1F600}'.repeat(600));
    expect(Array.from(out).length).toBe(500);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('caps a cell at 500 characters', () => {
    expect(redactReportText('word '.repeat(400)).length).toBeLessThanOrEqual(500);
  });

  // Not a wall-clock threshold (a loaded runner trips those): the work at n is compared with the work at n/16. Linear work takes
  // about 16 times as long, quadratic 256 times; the bound (64) sits between with a 4x margin on each side. CPU time of this process
  // (user + system), not the clock, so time spent waiting for a core does not count; the input is built outside the timed part, one
  // untimed run warms the code up, and the best of seven runs on each side drops a one-off pause (garbage collection, a core taken).
  const SMALLER = 16;
  const BOUND = SMALLER * 4;
  const cpuMs = (): number => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  };
  const bestMs = (run: () => void): number => {
    run();
    let best = Infinity;
    for (let k = 0; k < 7; k++) {
      const t = cpuMs();
      run();
      best = Math.min(best, cpuMs() - t);
    }
    return best;
  };
  const growsLinearly = (prepare: (n: number) => () => void, n: number): boolean => bestMs(prepare(n)) <= Math.max(bestMs(prepare(Math.floor(n / SMALLER))), 2) * BOUND;

  it('runs in linear time on long and adversarial input', () => {
    const cases: [string, number, (n: number) => string][] = [
      ['a', 200_000, (n) => 'a'.repeat(n)],
      ['a@', 100_000, (n) => 'a@'.repeat(n)],
      ['1 ', 100_000, (n) => '1 '.repeat(n)],
      ['ab-1', 50_000, (n) => 'ab-1'.repeat(n)],
      ['x://', 50_000, (n) => 'x://'.repeat(n)],
      ['Bearer ', 30_000, (n) => 'Bearer '.repeat(n)],
      ['1', 200_000, (n) => '1'.repeat(n)],
      ['9 then x', 100_000, (n) => '9 '.repeat(n) + 'x'],
      ['password=', 20_000, (n) => 'password='.repeat(n)],
      ['sk-', 60_000, (n) => 'sk-'.repeat(n)],
      ['aB1', 70_000, (n) => 'aB1'.repeat(n)],
      ['0s then a', 100_000, (n) => '0'.repeat(n) + 'a'.repeat(n)],
      ['2026-10-1', 20_000, (n) => '2026-10-1'.repeat(n)],
      ['spaces then 1', 200_000, (n) => ' '.repeat(n) + '1'],
      ['key = ', 30_000, (n) => 'key = '.repeat(n)],
      ['arabic one', 150_000, (n) => '\u0661'.repeat(n)],
    ];
    for (const [name, n, make] of cases) {
      if (!growsLinearly((m) => { const input = make(m); return () => void redactReportText(input); }, n)) throw new Error(`${name}: time grows faster than linearly`);
      // and a catastrophic input is still stopped by a very generous ceiling
      const t = performance.now();
      redactReportText(make(n));
      if (performance.now() - t > 20_000) throw new Error(`${name}: took over 20 s`);
    }
  });

  it('the growth check tells linear work from quadratic work', () => {
    const linear = (n: number) => { const text = 'x'.repeat(n); return () => void text.split('').length; };
    const quadratic = (n: number) => () => {
      let c = 0;
      for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) c += a ^ b;
      if (c < 0) throw new Error('unreachable');
    };
    expect(growsLinearly(linear, 400_000)).toBe(true);
    // large enough to pass the 2 ms floor times BOUND (128 ms) on a fast machine: 12_000 took 79 ms there and counted as linear
    expect(growsLinearly(quadratic, 30_000)).toBe(false);
  }, 60_000);

  it('findLeaks names seed indexes only, case-insensitively; assertNoLeaks names label and index only', () => {
    expect(findLeaks(`has ${SEED_NAME.toUpperCase()} here`, ['nothing-here', SEED_NAME])).toEqual(['seed#1']);
    expect(findLeaks('clean', [SEED_NAME, ''])).toEqual([]);
    expect(findLeaks('phone 91 90000-00008 here', ['+91 90000 00008'])).toEqual(['seed#0']);
    expect(findLeaks('phone 919000000008 here', ['+91 90000-00008'])).toEqual(['seed#0']);
    expect(findLeaks('has 12-34 here', ['1 2'])).toEqual([]);
    let msg = '';
    try {
      assertNoLeaks({ a: 'ok', b: `x ${SEED_NAME}` }, [SEED_NAME]);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('b');
    expect(msg).toContain('seed#0');
    expect(msg).not.toContain(SEED_NAME);
  });
});
