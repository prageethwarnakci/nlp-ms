/**
 * ConsoleLogger writes a line for any `data` and never throws (GitHub issue #565, found by the review of #564).
 *
 * The callers at rest-api.ts follow `logger.error` with the HTTP answer, so a TypeError out of the log call (a cyclic
 * value, a BigInt) skipped the answer. `safeLogJson` is the serializer of the line: for ordinary data its output is
 * byte-identical to `JSON.stringify`; for what `JSON.stringify` rejects it writes a bounded text instead.
 */
import { runInNewContext } from 'node:vm';
import { afterEach, describe, test, expect, vi } from 'vitest';
import { AppError, ConsoleLogger, ErrorCategory, ErrorSeverity, LogLevel } from '../../../src/core/error-handling';
import { MAX_LOG_CHARS, MAX_LOG_DEPTH, MAX_LOG_MARKER_KEY, MAX_LOG_NODES, safeLogJson } from '../../../src/core/safe-log-json';

type Method = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** The one line `logger[method]` writes for `data` (the error argument is only used by error and fatal). */
function lineOf(method: Method, data: unknown, error?: Error): string {
  const lines: string[] = [];
  const logger = new ConsoleLogger('Comp', LogLevel.DEBUG, (line) => lines.push(line));
  if (method === 'error' || method === 'fatal') logger[method]('failed', error, data as Record<string, unknown>);
  else logger[method]('failed', data as Record<string, unknown>);
  expect(lines).toHaveLength(1);
  return lines[0];
}

const jsonOf = (line: string) => JSON.parse(line.slice(line.indexOf(' {') + 1));

const cyclic = (): Record<string, unknown> => {
  const data: Record<string, unknown> = { name: 'a' };
  data.self = data;
  return data;
};

const nested = (depth: number): Record<string, unknown> => {
  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < depth; i++) {
    const child: Record<string, unknown> = {};
    cursor.child = child;
    cursor = child;
  }
  return root;
};

const appErrorWith = (extra: Record<string, unknown>): AppError =>
  new AppError('i', 'c', ErrorCategory.VALIDATION, ErrorSeverity.HIGH, 'bad', { operation: 'o', component: 'c', timestamp: new Date(0), version: '1', ...extra }, new Date(0), [], false);

const throwing = (key: string, extra: Record<string, unknown> = {}) =>
  Object.defineProperty({ ...extra }, key, {
    enumerable: true,
    get: () => {
      throw new Error(`${key} getter`);
    },
  });

describe('the three reproductions of #565 no longer throw', () => {
  test('a cyclic data argument with a native error logs [Circular] and keeps the error', () => {
    const line = lineOf('error', cyclic(), new Error('x'));

    expect(line).toContain('[Circular]');
    expect(jsonOf(line)).toMatchObject({ error: { name: 'Error', message: 'x' }, name: 'a', self: { name: 'a', self: '[Circular]' } });
  });

  test('an AppError whose context.input is cyclic logs [Circular]', () => {
    const line = lineOf('error', undefined, appErrorWith({ input: cyclic() }));

    expect(jsonOf(line).error.context.input).toMatchObject({ name: 'a', self: '[Circular]' });
  });

  test('an AppError whose context.input is a BigInt logs its decimal text with an n suffix', () => {
    expect(jsonOf(lineOf('error', undefined, appErrorWith({ input: 10n }))).error.context.input).toBe('10n');
  });

  test.each<Method>(['debug', 'info', 'warn', 'error', 'fatal'])('%s writes a line for a cyclic value and a BigInt', (method) => {
    const data = Object.assign(cyclic(), { n: 10n });

    expect(jsonOf(lineOf(method, data))).toMatchObject({ n: '10n', self: '[Circular]' });
  });

  test('error and fatal still write the line when a data getter throws while the error is merged in', () => {
    for (const method of ['error', 'fatal'] as const) {
      const line = lineOf(method, throwing('secret', { ok: 1 }), new Error('x'));
      expect(line).toContain('[unprintable]');
      expect(line).toContain('"name":"Error"');
    }
  });
});

describe('safeLogJson', () => {
  const day = new Date('2026-12-09T00:00:00.000Z');
  const corpus: Record<string, unknown>[] = [
    {},
    { a: 1, b: 'two', c: true, d: null },
    { z: 1, a: 2, 10: 'ten', 2: 'two', m: { y: 1, b: 2 } },
    { list: [1, [2, [3, []]], { a: [] }], empty: {} },
    { when: day, nested: { when: [day] } },
    { u: undefined, f: () => 1, s: Symbol('s'), keep: 1 },
    { list: [undefined, () => 1, Symbol('s'), NaN, Infinity, -0, 1e21] },
    { map: new Map([['a', 1]]), set: new Set([1, 2]), re: /x/g, err: new Error('e') },
    { boxed: [new Number(3), new String('s'), new Boolean(false)] },
    { text: 'quote " backslash \\ newline \n tab \t   \ud800 emoji \u{1F600}' },
    { toJSON: () => ({ replaced: true }) },
    { inner: { toJSON: (key: string) => `key:${key}` }, list: [{ toJSON: (key: string) => `key:${key}` }] },
    { shared: (() => ({ x: 1 }))(), __proto__: null } as Record<string, unknown>,
    JSON.parse('{"__proto__":{"a":1},"b":2}'),
    Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
    Object.assign([1, 2, 3], { extra: 'ignored' }) as unknown as Record<string, unknown>,
    new Float32Array([1, 2]) as unknown as Record<string, unknown>,
    { sparse: [, 1, , 2] }, // eslint-disable-line no-sparse-arrays
  ];

  test.each(corpus.map((value, index) => [index, value] as const))('corpus %i is byte-identical to JSON.stringify', (_index, value) => {
    expect(safeLogJson(value)).toBe(JSON.stringify(value));
  });

  test('a shared (non-cyclic) reference is written twice, as JSON.stringify writes it', () => {
    const shared = { x: 1 };
    const value = { a: shared, b: [shared, shared] };

    expect(safeLogJson(value)).toBe(JSON.stringify(value));
    expect(safeLogJson(value)).not.toContain('[Circular]');
  });

  test('a top-level value JSON.stringify gives undefined for gives undefined', () => {
    expect(safeLogJson({ toJSON: () => undefined })).toBeUndefined();
  });

  test('cycles of every shape are replaced, not only a self reference', () => {
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', a };
    a.b = b;
    const list: unknown[] = [1];
    list.push(list);

    expect(JSON.parse(safeLogJson({ a, list })!)).toEqual({
      a: { name: 'a', b: { name: 'b', a: '[Circular]' } },
      list: [1, '[Circular]'],
    });
  });

  test('BigInt (also boxed, also nested in an array) is its decimal text with an n suffix', () => {
    expect(JSON.parse(safeLogJson({ a: 10n, list: [-3n], boxed: Object(7n) })!)).toEqual({ a: '10n', list: ['-3n'], boxed: '7n' });
  });

  test('a toJSON that throws, and a getter that throws, replace only that value with [unprintable]', () => {
    const value = { ok: 1, bad: { toJSON: () => { throw new Error('toJSON'); } }, got: throwing('x'), after: 2 };
    Object.defineProperty(value, 'getter', { enumerable: true, get: () => { throw new Error('getter'); } });

    expect(JSON.parse(safeLogJson(value)!)).toEqual({ ok: 1, bad: '[unprintable]', got: { x: '[unprintable]' }, after: 2, getter: '[unprintable]' });
  });

  test('a revoked proxy, and a proxy whose ownKeys trap throws, are [unprintable]', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const hostile = new Proxy({}, { ownKeys: () => { throw new Error('ownKeys'); } });

    expect(JSON.parse(safeLogJson({ revoked: revoked.proxy, hostile, ok: 1 })!)).toEqual({ revoked: '[unprintable]', hostile: '[unprintable]', ok: 1 });
    expect(safeLogJson(revoked.proxy)).toBe('"[unprintable]"');
  });

  test('a toJSON that returns a cyclic or BigInt value is replaced like any other value', () => {
    expect(JSON.parse(safeLogJson({ a: { toJSON: () => cyclic() }, b: { toJSON: () => 5n } })!)).toEqual({
      a: { name: 'a', self: '[Circular]' },
      b: '5n',
    });
  });

  describe('depth cap', () => {
    const depthOf = (text: string): number => {
      let depth = 0;
      for (let value: unknown = JSON.parse(text); typeof value === 'object' && value !== null; value = (value as { child?: unknown }).child) depth++;
      return depth;
    };

    test('nesting up to the cap is written as JSON.stringify writes it', () => {
      const value = nested(MAX_LOG_DEPTH - 1);

      expect(safeLogJson(value)).toBe(JSON.stringify(value));
    });

    test('a deeper value is cut at the cap with [Max depth] and does not overflow the stack', () => {
      const value = nested(100_000);

      const text = safeLogJson(value)!;

      expect(depthOf(text)).toBe(MAX_LOG_DEPTH);
      expect(text).toContain('"[Max depth]"');
    });

    test('a deeply nested array is cut the same way', () => {
      let value: unknown[] = [];
      for (let i = 0; i < 100_000; i++) value = [value];

      expect(safeLogJson(value)).toContain('"[Max depth]"');
    });
  });

  test('a 50 MB value is written in one pass, equal to JSON.stringify', () => {
    const value = { blob: 'x'.repeat(25_000_000), list: Array.from({ length: 200_000 }, (_, i) => ({ i, text: 'y'.repeat(100) })) };
    const started = Date.now();

    const text = safeLogJson(value)!;

    expect(text.length).toBeGreaterThan(45_000_000);
    expect(text).toBe(JSON.stringify(value));
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

describe('the line is bounded by a node and a character budget (review CR-001 and CR-002 of PR #566)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const diamond = (levels: number): unknown => {
    let value: unknown = { x: 1 };
    for (let i = 0; i < levels; i++) value = { a: value, b: value };
    return value;
  };

  test('three references to a 2^28-character string no longer overflow the string limit', () => {
    const s = 'z'.repeat(2 ** 28);

    const text = safeLogJson({ a: s, b: s, c: s })!;

    expect(JSON.parse(text)).toEqual({ a: '[Truncated]' });
  });

  test('strings are counted: the references that fit are written, the one that crosses the cap is [Truncated] and stands for the rest', () => {
    const s = 'z'.repeat(Math.floor(MAX_LOG_CHARS / 2.5));

    const parsed = JSON.parse(safeLogJson({ a: s, b: s, c: s, d: 1 })!);

    expect(Object.keys(parsed)).toEqual(['a', 'b', 'c']);
    expect(parsed.a === s && parsed.b === s).toBe(true);
    expect(parsed.c).toBe('[Truncated]');
  });

  test('a last-resort fallback text is written when the final stringify still throws, so the serializer is total', () => {
    const real = JSON.stringify;
    let first = true;
    vi.spyOn(JSON, 'stringify').mockImplementation(((...args: Parameters<typeof JSON.stringify>) => {
      if (first) {
        first = false;
        throw new RangeError('Invalid string length');
      }
      return real(...args);
    }) as typeof JSON.stringify);

    expect(safeLogJson({ a: 1 })).toBe('"[Too large]"');
  });

  test('a value with exactly the budget of nodes is written in full, as JSON.stringify writes it', () => {
    const list = Array.from({ length: MAX_LOG_NODES - 1 }, (_, i) => i);

    expect(safeLogJson(list)).toBe(JSON.stringify(list));
  });

  test('one node past the budget is [Truncated] and the line stays valid JSON', () => {
    const list = Array.from({ length: MAX_LOG_NODES }, (_, i) => i);

    const parsed = JSON.parse(safeLogJson(list)!) as unknown[];

    expect(parsed).toHaveLength(MAX_LOG_NODES);
    expect(parsed[MAX_LOG_NODES - 1]).toBe('[Truncated]');
    expect(parsed[MAX_LOG_NODES - 2]).toBe(MAX_LOG_NODES - 2);
  });

  test('a shared reference repeated past the budget is cut instead of copied a million times over', () => {
    const shared = { x: 1 };
    const list = Array.from({ length: 2 * MAX_LOG_NODES }, () => shared);

    const parsed = JSON.parse(safeLogJson(list)!) as unknown[];

    expect(parsed.length).toBeLessThanOrEqual(MAX_LOG_NODES);
    expect(parsed[parsed.length - 1]).toBe('[Truncated]');
  });

  test('a 2^24 diamond (352 MB with JSON.stringify, a process abort before the budget) is cut quickly', () => {
    const started = Date.now();

    const text = safeLogJson(diamond(24))!;

    expect(text).toContain('"[Truncated]"');
    expect(text.length).toBeLessThan(MAX_LOG_CHARS);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test('a sparse array of 5e7 slots stops at the budget', () => {
    const sparse = new Array(5e7);
    sparse[3] = 'x';

    const parsed = JSON.parse(safeLogJson(sparse)!) as unknown[];

    expect(parsed.length).toBeLessThanOrEqual(MAX_LOG_NODES);
    expect(parsed[3]).toBe('x');
    expect(parsed[parsed.length - 1]).toBe('[Truncated]');
  });

  test('an object past the budget keeps valid JSON, with [Truncated] as the value where it was cut', () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < MAX_LOG_NODES + 5; i++) big[`k${i}`] = i;

    const parsed = JSON.parse(safeLogJson(big)!) as Record<string, unknown>;

    expect(Object.keys(parsed).length).toBeLessThanOrEqual(MAX_LOG_NODES);
    expect(Object.values(parsed).pop()).toBe('[Truncated]');
  });

  test('a logger line for a data argument past the budget is written, not thrown', () => {
    const shared = { x: 1 };

    const line = lineOf('error', { list: Array.from({ length: 2 * MAX_LOG_NODES }, () => shared) }, new Error('x'));

    expect(line).toContain('[Truncated]');
    expect(jsonOf(line).error).toMatchObject({ name: 'Error', message: 'x' });
  });
});

describe('the whole logger call cannot take down the caller (review CR-003 of PR #566)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const lines = () => {
    const out: string[] = [];
    return { out, logger: new ConsoleLogger('Comp', LogLevel.DEBUG, (line) => out.push(line)) };
  };

  test('a Symbol message is written as its description', () => {
    const { out, logger } = lines();

    expect(() => logger.info(Symbol('why') as unknown as string)).not.toThrow();
    expect(out[0]).toContain('Symbol(why)');
  });

  test('a message whose toString throws is written as a fixed text and the data is still written', () => {
    const { out, logger } = lines();
    const message = { toString: () => { throw new Error('toString'); } } as unknown as string;

    expect(() => logger.warn(message, { a: 1 })).not.toThrow();
    expect(out[0]).toContain('[unprintable message] {"a":1}');
  });

  test('a message with a null prototype (no toString at all) is written as a fixed text', () => {
    const { out, logger } = lines();

    expect(() => logger.error(Object.create(null) as string, new Error('x'))).not.toThrow();
    expect(out[0]).toContain('[unprintable message]');
  });

  test('a write sink that throws synchronously does not leave the logger, and the next line is still sent to it', () => {
    let calls = 0;
    const logger = new ConsoleLogger('Comp', LogLevel.DEBUG, () => {
      calls++;
      throw new Error('sink failed');
    });

    expect(() => logger.error('a', new Error('x'))).not.toThrow();
    expect(() => logger.fatal('b')).not.toThrow();
    expect(calls).toBe(2);
  });

  test('a console method that throws does not leave the logger either', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {
      throw new Error('closed');
    });

    expect(() => new ConsoleLogger('Comp').info('hello')).not.toThrow();
  });
});

describe('a boxed Number or String is decided by its internal slot alone (review CR-004 of PR #566)', () => {
  test('a Number with its own Symbol.toStringTag is written as the number, as JSON.stringify writes it', () => {
    const value = { n: Object.assign(new Number(3), { [Symbol.toStringTag]: 'X' }), s: Object.assign(new String('t'), { [Symbol.toStringTag]: 'Y' }) };

    expect(safeLogJson(value)).toBe(JSON.stringify(value));
    expect(safeLogJson(value)).toBe('{"n":3,"s":"t"}');
  });

  test('a Number whose valueOf throws is [unprintable] (JSON.stringify throws)', () => {
    const n = new Number(3);
    n.valueOf = () => {
      throw new Error('valueOf');
    };

    expect(JSON.parse(safeLogJson({ n, after: 1 })!)).toEqual({ n: '[unprintable]', after: 1 });
  });

  test('an ordinary object that only claims a boxed tag is still an object', () => {
    const value = { [Symbol.toStringTag]: 'Number', a: 1 };

    expect(safeLogJson(value)).toBe(JSON.stringify(value));
  });
});

describe('a key counts against the character budget like a string (review CR-007 of PR #566)', () => {
  /** A string that, next to the one-character key `s`, leaves `spare` characters of the budget. */
  const leaving = (spare: number): string => 'x'.repeat(MAX_LOG_CHARS - 1 - spare);
  /** A string past the whole budget: whatever it is written into, the budget is spent there. */
  const over = (): string => 'x'.repeat(MAX_LOG_CHARS + 1);
  /** What `text` has after `lead`, and the two ends of a long text, so a failure prints a short text and not a 64 MiB line. */
  const afterLead = (text: string, lead: string): string => text.slice(text.indexOf(lead) + lead.length);
  const ends = (text: string): string => (text.length > 300 ? `${text.slice(0, 150)} ... ${text.slice(-150)}` : text);

  const tooLong = 'k'.repeat(MAX_LOG_MARKER_KEY + 1);
  const marker = '"[Truncated]":"[Truncated]"';

  test('a key longer than the whole budget is not written, whatever it holds', () => {
    const text = safeLogJson({ ['g'.repeat(MAX_LOG_CHARS + 1)]: 1 })!;

    expect(ends(text)).toBe(`{${marker}}`);
  });

  test.each([
    ['one character past the budget', tooLong.length - 1],
    ['far past the budget', 10],
  ])('a key %s is not written: the marker is under the key "[Truncated]"', (_where, spare) => {
    const lead = leaving(spare);

    const text = safeLogJson({ s: lead, [tooLong]: 1, after: 2 })!;

    expect(afterLead(text, lead)).toBe(`",${marker}}`);
  });

  test('a key that exactly fits the budget left is written, as JSON.stringify writes it', () => {
    const value = { s: leaving(tooLong.length), [tooLong]: 1 };

    expect(safeLogJson(value) === JSON.stringify(value)).toBe(true);
  });

  test('a key of the marker length that crosses the budget stays the key of the marker, as before', () => {
    const key = 'k'.repeat(MAX_LOG_MARKER_KEY);
    const lead = leaving(10);

    const text = safeLogJson({ s: lead, [key]: 1, after: 2 })!;

    expect(afterLead(text, lead)).toBe(`","${key}":"[Truncated]"}`);
  });

  test.each([
    ['longer than a marker key is replaced by "[Truncated]"', tooLong, '[Truncated]'],
    ['of the marker length is kept', 'k'.repeat(MAX_LOG_MARKER_KEY), 'k'.repeat(MAX_LOG_MARKER_KEY)],
  ])('the key after a value that was cut inside %s', (_what, next, written) => {
    expect(safeLogJson({ a: [over()], [next]: 1 })).toBe(`{"a":["[Truncated]"],"${written}":"[Truncated]"}`);
  });

  test('every level of a cut gets a bounded marker key, so the line stays small', () => {
    const [a, b, c] = ['A', 'B', 'C'].map((letter) => letter.repeat(10_000));

    const text = safeLogJson({ x: { y: { z: [over()], [a]: 1 }, [b]: 2 }, [c]: 3 })!;

    expect(text).toBe(`{"x":{"y":{"z":["[Truncated]"],${marker}},${marker}},${marker}}`);
  });
});

describe('a boxed primitive is found by its internal slot, never by reading Symbol.toStringTag (review CR-008 of PR #566)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  class ThrowingTag {
    a = 1;
    get [Symbol.toStringTag](): string {
      throw new Error('tag getter');
    }
  }
  class ThrowingTagNumber extends Number {
    get [Symbol.toStringTag](): string {
      throw new Error('tag getter');
    }
  }
  class TaggedNumber extends Number {
    get [Symbol.toStringTag](): string {
      return 'Tagged';
    }
  }

  test.each([
    ['a tag getter that throws, inherited', () => new ThrowingTag()],
    ['a tag getter that throws, of its own', () => Object.defineProperty({ a: 1 }, Symbol.toStringTag, { get: () => { throw new Error('own tag'); } })],
    ['a Number subclass whose inherited tag getter throws', () => new ThrowingTagNumber(3)],
    ['a Number subclass with an ordinary inherited tag', () => new TaggedNumber(3)],
    ['a Map, a Set and a typed array, which carry an inherited tag', () => ({ map: new Map([['k', 1]]), set: new Set([1]), bytes: new Uint8Array([1, 2]) })],
    ['a Number from another realm', () => runInNewContext('new Number(3)')],
    ['a String from another realm', () => runInNewContext("new String('cr')")],
    ['a proxy of a Number, which is an object and not a boxed Number', () => new Proxy(new Number(3), {})],
    ['a Number whose valueOf is overridden', () => Object.assign(new Number(3), { valueOf: () => 7 })],
  ])('%s is written as JSON.stringify writes it', (_what, make) => {
    const value = { before: 1, boxed: make(), after: 2 };

    expect(safeLogJson(value)).toBe(JSON.stringify(value));
  });

  test('an object that is not a boxed primitive costs no failed brand check (each one is a thrown TypeError, 4 per Map before)', () => {
    const brandChecks = [
      vi.spyOn(Number.prototype, 'valueOf'),
      vi.spyOn(String.prototype, 'valueOf'),
      vi.spyOn(Boolean.prototype, 'valueOf'),
      vi.spyOn(BigInt.prototype, 'valueOf'),
    ];

    safeLogJson({ map: new Map(), set: new Set(), bytes: new Uint8Array(1), promise: Promise.resolve(), plain: { a: 1 }, list: [1] });
    const calls = brandChecks.map((spy) => spy.mock.calls.length);

    expect(calls).toEqual([0, 0, 0, 0]);
  });
});
