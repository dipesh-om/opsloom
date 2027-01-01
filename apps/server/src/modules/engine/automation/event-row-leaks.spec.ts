import { eventRowLeaks, type EventRowReaders } from './event-row-leaks';

// secret: a text cell; loc: a location (object); tags: a multi_select (array); code: readable
const UNREADABLE = ['secret', 'loc', 'tags'];
const LIVE = ['code', 'secret', 'loc', 'tags'];
const emptyEmitter = [{ payloadMapping: {} }];

const run = (fanOut: boolean, readers: EventRowReaders, emitters: { payloadMapping: Record<string, unknown> }[] = emptyEmitter, unreadable: string[] = UNREADABLE) =>
  eventRowLeaks({ fanOut, unreadable, live: LIVE, emitters, readers });
const fan = (inputMapping: unknown, more: Partial<EventRowReaders> = {}, emitters?: { payloadMapping: Record<string, unknown> }[]) => run(true, { inputMapping, ...more }, emitters);
const plain = (inputMapping: unknown, more: Partial<EventRowReaders> = {}, emitters?: { payloadMapping: Record<string, unknown> }[]) => run(false, { inputMapping, ...more }, emitters);

describe('[security] [access] eventRowLeaks: an unreadable cell of the emitting row that an event invoker READS', () => {
  test.each([
    ['a $. copy', { a: '$.payload.event.row.secret' }],
    ['a $. copy with a trailing space', { a: '$.payload.event.row.secret ' }],
    ['an exact token', { a: '{{payload.event.row.secret}}' }],
    ['an exact token with the $. prefix', { a: '{{$.payload.event.row.secret}}' }],
    ['a token inside text', { a: 'x {{payload.event.row.secret}} y' }],
    ['a spaced $. token inside text', { a: 'x {{ $.payload.event.row.secret }} y' }],
    ['the whole row', { a: '$.payload.event.row' }],
    ['the whole row with a trailing space', { a: '$.payload.event.row ' }],
    ['the whole row as a token', { a: '{{payload.event.row}}' }],
    ['the whole event', { a: '$.payload.event' }],
    ['the whole event as a token', { a: '{{payload.event}}' }],
    ['the whole event as a $. token', { a: '{{$.payload.event}}' }],
    ['the whole payload', { a: '$.payload' }],
    ['the root as a token', { a: '{{$}}' }],
    ['a nested object and an array', { a: { b: ['$.payload.event.row.secret'] } }],
    ['an empty mapping (the child gets the whole payload)', {}],
    ['an absent mapping', undefined],
    ['a null mapping', null],
    // sub-paths of an object / list cell (round 3: a string canary missed them)
    ['a sub-path of a location ($.)', { a: '$.payload.event.row.loc.lat' }],
    ['a sub-path of a location (token)', { a: '{{payload.event.row.loc.lat}}' }],
    ['a list index', { a: '$.payload.event.row.tags.0' }],
    ['a negative list index', { a: '$.payload.event.row.tags.-1' }],
    ['a list index (token)', { a: '{{payload.event.row.tags.0}}' }],
  ])('a fan-out child: %s is refused', (_n, mapping) => {
    expect(fan(mapping)).toBeDefined();
  });

  test.each([
    ['payload.row.<hidden>', { s: '$.payload.row.secret' }, 'secret'],
    ['the whole payload.row', { s: '$.payload.row' }, undefined],
    ['a token', { s: 'v={{payload.row.secret}}' }, 'secret'],
    ['a sub-path of a location', { s: '$.payload.row.loc.lat' }, 'loc'],
    ['a list index', { s: '$.payload.row.tags.0' }, 'tags'],
    ['a negative list index', { s: '$.payload.row.tags.-1' }, 'tags'],
    ['a sub-path token', { s: '{{payload.row.loc.lat}}' }, 'loc'],
    ['the root as a token', { s: '{{$}}' }, undefined],
    ['an empty mapping', {}, undefined],
  ])('a PLAIN event invoker: %s is refused', (_n, mapping, col) => {
    const r = plain(mapping);
    expect(r).toBeDefined();
    if (col !== undefined) expect(r).toBe(col);
  });

  test('readable cells, the fan-out row, ids and a bare `$` are not reads', () => {
    expect(fan({ a: '$' })).toBeUndefined(); // only `$.…` is a path to renderMapping: a bare `$` renders the text "$"
    expect(fan({ a: '$.payload.event.row.code', b: '$.payload.row.secret', c: '{{payload.rowId}}', d: '$.payload.eventId', e: '$.payload.event.row.secretx' })).toBeUndefined();
    expect(plain({ a: '$.payload.row.code', b: '$.payload.event.row.secret' })).toBeUndefined(); // a plain payload has no `event`
    expect(eventRowLeaks({ fanOut: true, unreadable: [], live: LIVE, emitters: emptyEmitter, readers: { inputMapping: {} } })).toBeUndefined(); // nothing unreadable
    expect(eventRowLeaks({ fanOut: true, unreadable: UNREADABLE, live: LIVE, emitters: [], readers: { inputMapping: {} } })).toBeUndefined(); // no emitter: nothing emits
  });

  describe('the payload is built the way the EMITTERS build it', () => {
    test('a mapped emitter publishes the cell under another key: reading that key is a read', () => {
      const sec = [{ payloadMapping: { sec: '$.row.secret' } }];
      expect(plain({ s: '$.payload.sec' }, {}, sec)).toBe('secret');
      expect(plain({ s: '{{payload.sec}}' }, {}, sec)).toBe('secret');
      expect(fan({ s: '$.payload.event.sec' }, {}, sec)).toBe('secret');
      expect(plain({}, {}, sec)).toBe('secret'); // the whole payload
      expect(plain({ s: 'x {{payload.sec}}' }, {}, [{ payloadMapping: { sec: 'v {{row.secret}}' } }])).toBe('secret'); // interpolated by the emitter
    });
    test('a sub-path the emitter copies stays tainted', () => {
      expect(plain({ s: '$.payload.lat' }, {}, [{ payloadMapping: { lat: '$.row.loc.lat' } }])).toBe('loc');
      expect(plain({ s: '$.payload.first' }, {}, [{ payloadMapping: { first: '$.row.tags.0' } }])).toBe('tags');
    });
    test('an emitter that publishes only readable cells leaks nothing, even to an empty mapping or payload.row', () => {
      const code = [{ payloadMapping: { code: '$.row.code' } }];
      expect(plain({}, {}, code)).toBeUndefined();
      expect(plain({ s: '$.payload.code', r: '$.payload.row.secret' }, {}, code)).toBeUndefined(); // no `row` in that payload
      expect(plain({ s: '$.payload.sec' }, {}, code)).toBeUndefined();
    });
    test('every emitter of the type counts: the second one alone leaks', () => {
      const two = [{ payloadMapping: { code: '$.row.code' } }, { payloadMapping: { sec: '$.row.secret' } }];
      expect(plain({ s: '$.payload.sec' }, {}, two)).toBe('secret');
    });
  });

  describe('every reader of the invoker is fed (each alone)', () => {
    const ok = { c: '$.payload.event.row.code' };
    test('config.payload / config.input', () => {
      expect(fan(ok, { others: [{ x: '$.payload.event.row.secret' }] })).toBe('secret');
      expect(fan(ok, { others: [undefined, { x: '{{payload.event.row}}' }] })).toBeDefined();
      expect(fan(ok, { others: [{ x: '$.payload.event.row.loc.lat' }] })).toBe('loc');
    });
    test('keyTemplate', () => {
      expect(fan(ok, { keyTemplate: 'k-{{payload.event.row.secret}}-{{eventId}}' })).toBe('secret');
      expect(fan(ok, { keyTemplate: 'k-{{event.row.secret}}-{{eventId}}' })).toBe('secret');
    });
    test('fromEvent.filterRowsBy (an equality oracle), including a sub-path', () => {
      expect(fan(ok, { filterRowsBy: { name: 'row.secret' } })).toBe('secret');
      expect(fan(ok, { filterRowsBy: { name: 'row' } })).toBeDefined();
      expect(fan(ok, { filterRowsBy: { name: 'row.loc.lat' } })).toBe('loc');
      expect(fan(ok, { filterRowsBy: { name: 'row.code', other: 'hubId' } })).toBeUndefined();
    });
    test('a signal invoker\'s correlationPath (the value lands in the dead job\'s error text)', () => {
      expect(plain(ok, { correlationPath: 'row.secret' })).toBe('secret');
      expect(plain(ok, { correlationPath: 'payload.row.secret' })).toBe('secret');
      expect(plain(ok, { correlationPath: 'row.loc.lat' })).toBe('loc');
      expect(plain(ok, { correlationPath: '$.row.secret' })).toBe('secret'); // the handler drops a leading `$.` and trims
      expect(plain(ok, { correlationPath: ' $.payload.row.secret ' })).toBe('secret');
      expect(plain({ c: '$.payload.row.code' }, { correlationPath: 'row.code' })).toBeUndefined();
    });
  });

  describe('the run CONTEXT is a wildcard when the saver may not read it (round 4: an unbound workflow, or a function that fills the context)', () => {
    const ctxRun = (fanOut: boolean, readers: EventRowReaders, emitters: { payloadMapping: Record<string, unknown> }[] = emptyEmitter, bound = false) =>
      eventRowLeaks({ fanOut, unreadable: [], live: bound ? LIVE : null, contextUnreadable: true, emitters, readers });
    test('an UNBOUND workflow with an empty mapping: any read of its context is refused', () => {
      expect(ctxRun(false, { inputMapping: { s: '$.payload.row.secret' } })).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { s: '$.payload.anything' } })).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { s: '{{payload.whatever}}' } })).toBe('*context*');
      expect(ctxRun(false, { inputMapping: {} })).toBe('*context*'); // the whole payload
      expect(ctxRun(true, { inputMapping: { s: '$.payload.event.row.secret' } })).toBe('*context*');
      expect(ctxRun(true, { inputMapping: { c: '$.payload.eventId' }, keyTemplate: 'k-{{event.foo}}-{{eventId}}' })).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { c: '$.payload.eventId' }, correlationPath: 'row.secret' })).toBe('*context*');
    });
    test('a mapping that reads the context / input / function results publishes the wildcard; one that reads nothing of them does not', () => {
      expect(ctxRun(false, { inputMapping: { s: '$.payload.f' } }, [{ payloadMapping: { f: '$.run.context.x' } }])).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { s: '$.payload.f' } }, [{ payloadMapping: { f: '$.transforms.fn.out' } }])).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { s: '$.payload.f' } }, [{ payloadMapping: { f: '$.input.x' } }])).toBe('*context*');
      expect(ctxRun(false, { inputMapping: { s: '$.payload.f' } }, [{ payloadMapping: { f: 'fixed' } }])).toBeUndefined();
      expect(ctxRun(false, { inputMapping: {} }, [{ payloadMapping: { f: 'fixed' } }])).toBeUndefined();
    });
    test('a BOUND workflow: the keys the engine always puts in the context are known, any other key is the wildcard', () => {
      expect(ctxRun(false, { inputMapping: { s: '$.payload.foo' } }, emptyEmitter, true)).toBe('*context*'); // a function filled `foo`
      expect(ctxRun(false, { inputMapping: { s: '$.payload.rowId', t: '$.payload.row.code' } }, emptyEmitter, true)).toBeUndefined();
      expect(ctxRun(false, { inputMapping: {} }, emptyEmitter, true)).toBe('*context*');
    });
    test('off when the saver may read it (a manager): nothing is refused', () => {
      expect(eventRowLeaks({ fanOut: false, unreadable: [], live: null, emitters: emptyEmitter, readers: { inputMapping: {} } })).toBeUndefined();
    });
  });

  describe('what each part of the check is for (each fails when removed)', () => {
    test('the emitter\'s own reads of its row are not the invoker\'s: only what the invoker reads counts', () => {
      const own = [{ payloadMapping: { a: '$.row.code', b: '$.row.loc.lat' } }];
      expect(plain({ s: '$.payload.a' }, {}, own)).toBeUndefined(); // the emitter descended into `loc` to build `b` (a touch); the invoker reads `a` only
      expect(plain({ s: '$.payload.b' }, {}, own)).toBe('loc');
    });
    test('a canary text an emitter interpolated is a read even though no sentinel is touched by the invoker', () => {
      expect(plain({ s: '$.payload.t' }, {}, [{ payloadMapping: { t: 'v {{row.secret}}' } }])).toBe('secret');
    });
    test('each emitter is judged on its own payload: the first alone, the second alone', () => {
      const leak = { payloadMapping: { sec: '$.row.secret' } };
      const none = { payloadMapping: { code: '$.row.code' } };
      expect(plain({ s: '$.payload.sec' }, {}, [leak, none])).toBe('secret');
      expect(plain({ s: '$.payload.sec' }, {}, [none, leak])).toBe('secret');
    });
  });

  test('names the unreadable column it found', () => {
    expect(eventRowLeaks({ fanOut: true, unreadable: ['a', 'b'], live: ['a', 'b', 'c'], emitters: emptyEmitter, readers: { inputMapping: { x: '$.payload.event.row.b' } } })).toBe('b');
  });
});
