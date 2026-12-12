/**
 * ConsoleLogger.serializeError bounds what it logs about an error (GitHub issue #534, part 1).
 *
 * The message is cut at 500 characters, on one line and redacted. The stack is its frames only (the `at ...` lines that
 * follow the header), so the name and message in the header can never reach the log, and a message of any length cannot
 * push the frames out of a bound. The `AppError` branch bounds `message` and `context.stackTrace` the same way. Nothing
 * `serializeError` reads can make `logger.error` throw: the callers at rest-api.ts follow the log call with the HTTP
 * response, so a throw would skip it. The strings the hostile errors carry are written out here, not read from the code.
 */
import { describe, test, expect } from 'vitest';
import { AppError, ConsoleLogger, ErrorCategory, ErrorHandler, ErrorSeverity, LogLevel } from '../../../src/core/error-handling';
import { longCredentialNamedError, throwingNameError } from './_helpers/hostile-error-name';

const BARE_SECRET = 'BARE-SECRET-534';
const PASSWORD = 'hunter2-534';
const MAX_MESSAGE = 500;
const MAX_STACK = 4000;
const THIS_FILE = 'console-logger-error-bounds.test.ts';

/** What `logger.error` / `logger.fatal` writes for `error`: the raw line and its parsed `error` object. */
function logged(error: unknown, method: 'error' | 'fatal' = 'error'): { line: string; error: Record<string, unknown> } {
  const lines: string[] = [];
  new ConsoleLogger('Comp', LogLevel.INFO, (line) => lines.push(line))[method]('failed', error as Error);
  expect(lines).toHaveLength(1);
  const line = lines[0];
  return { line, error: JSON.parse(line.slice(line.indexOf(' {') + 1)).error };
}

/** An Error whose message carries a bare secret (no `key=` shape, so redaction cannot be what hides it) and a password. */
const secretError = (padding = 0) => new Error(`${BARE_SECRET} password=${PASSWORD}\nsecond line ${'x'.repeat(padding)}`);

function expectOneBoundedLine(text: unknown, max: number): void {
  expect(typeof text).toBe('string');
  expect((text as string).length).toBeLessThanOrEqual(max);
  expect(text as string).not.toMatch(/[\r\n]/);
}

const stackTraceOf = (error: Record<string, unknown>) => (error.context as Record<string, unknown>).stackTrace;

const revokedProxy = () => {
  const revocable = Proxy.revocable(new Error('x'), {});
  revocable.revoke();
  return revocable.proxy;
};

const throwingGetter = <T extends object>(target: T, key: string): T =>
  Object.defineProperty(target, key, {
    get: () => {
      throw new Error(`${key} getter`);
    },
  });

describe('ConsoleLogger native Error serialization (#534)', () => {
  test('an ordinary error keeps the name, message and stack fields; the stack is its frames', () => {
    const { error } = logged(new Error('kaboom'));

    expect(Object.keys(error)).toEqual(['name', 'message', 'stack']);
    expect(error).toMatchObject({ name: 'Error', message: 'kaboom' });
    expect(error.stack).toEqual(expect.stringMatching(new RegExp(`^at .*${THIS_FILE}`)));
    expect(error.stack).not.toContain('kaboom');
    expectOneBoundedLine(error.stack, MAX_STACK);
  });

  test('fatal serializes the same way', () => {
    const { error } = logged(new Error('down'), 'fatal');

    expect(error).toMatchObject({ name: 'Error', message: 'down' });
    expect(error.stack).toEqual(expect.stringMatching(/^at /));
  });

  test('a long multi-line credential-shaped message is cut, on one line and redacted, and its header is not in the stack', () => {
    const { error, line } = logged(secretError(200_000));

    expectOneBoundedLine(error.message, MAX_MESSAGE);
    expect(error.message).toEqual(expect.stringContaining(BARE_SECRET));
    expect(line).not.toContain(PASSWORD);
    // The stack header repeats the whole message: only the frames are logged.
    expect(error.stack).not.toContain(BARE_SECRET);
    expect(error.stack).toEqual(expect.stringMatching(/^at /));
    expect(line.length).toBeLessThan(MAX_MESSAGE + MAX_STACK + 1000);
  });

  test('a 20000-character message still leaves the frames in the logged stack', () => {
    const { error } = logged(new Error('m'.repeat(20_000)));

    expect(error.stack).toEqual(expect.stringContaining(THIS_FILE));
    expect(error.stack).not.toContain('mmmm');
  });

  test('a stack of more frames than the bound allows is cut at the frame count and at the length', () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 200;
    try {
      const deep = (n: number): Error => (n === 0 ? new Error('deep') : deep(n - 1));
      const { error } = logged(deep(150));

      expectOneBoundedLine(error.stack, MAX_STACK);
      expect((error.stack as string).match(/(?:^| )at /g)!.length).toBeLessThanOrEqual(30);
    } finally {
      Error.stackTraceLimit = limit;
    }
  });

  test('a hostile name is bounded and a stack that no longer begins with the error header is not logged', () => {
    const error = longCredentialNamedError(`${BARE_SECRET} message`);
    error.stack = `Evil ${BARE_SECRET} header\n    at forged (forged.ts:1:1)`;

    const out = logged(error).error;

    expect(out.name).toEqual(expect.stringMatching(/^Evil/));
    expect(JSON.stringify(out)).not.toContain('forged.ts');
    expect(out.stack).toBeUndefined();
  });

  test('a stack with a line that is not a frame is not logged', () => {
    const error = new Error('kaboom');
    error.stack = `Error: kaboom\n    at a (a.ts:1:1)\nCaused by: ${BARE_SECRET}`;

    expect(logged(error).error.stack).toBeUndefined();
  });

  test('residual (review CR-002): a frame-shaped tail left by a message shortened after its stack was read can appear in the stack, bounded', () => {
    const error = new Error(`first\n    at ${BARE_SECRET} (evil.js:1:1)`);
    void error.stack;
    error.message = 'first';

    const out = logged(error).error;

    expect(out.message).toBe('first');
    expect(out.stack).toContain(BARE_SECRET);
    expectOneBoundedLine(out.stack, MAX_STACK);
  });

  test('a message shortened after its stack was read, with a tail that is not a frame, leaves the stack out', () => {
    const error = new Error(`first\n${BARE_SECRET}`);
    void error.stack;
    error.message = 'first';

    expect(logged(error).error.stack).toBeUndefined();
  });

  test.each([
    ['a revoked proxy', revokedProxy],
    ['a throwing message getter', () => throwingGetter(new Error('x'), 'message')],
    ['a throwing stack getter', () => throwingGetter(new Error('x'), 'stack')],
    ['a throwing name getter', () => throwingNameError('x')],
    ['an error that is its own cause', selfCaused],
    ['a string', () => `${BARE_SECRET} thrown as text`],
    ['a number', () => 42],
    ['a plain object', () => ({ secret: BARE_SECRET })],
    ['an object whose toString throws', () => throwingGetter({}, 'toString')],
  ])('%s does not make the logger throw, and the line still names the error', (_label, make) => {
    const { error } = logged(make());

    expect(typeof error.name).toBe('string');
    expect(typeof error.message).toBe('string');
    expectOneBoundedLine(error.message, MAX_MESSAGE);
  });

  test('a throwing message getter keeps the name', () => {
    const { error } = logged(throwingGetter(new TypeError('x'), 'message'));

    expect(error).toMatchObject({ name: 'TypeError', message: '[unprintable error]' });
  });

  test('a revoked proxy is named by its type', () => {
    expect(logged(revokedProxy()).error).toMatchObject({ name: 'object', message: '[unprintable error]' });
  });
});

function selfCaused(): Error {
  const error = new Error('x');
  (error as { cause?: unknown }).cause = error;
  return error;
}

describe('ConsoleLogger AppError serialization (#534)', () => {
  const create = (message: string, originalError?: Error) =>
    ErrorHandler.createError(ErrorCategory.INTERNAL, ErrorSeverity.HIGH, message, { component: 'c', operation: 'o' }, originalError);
  /** createError reads the original error's message and stack, so a hostile one is attached to the context afterwards. */
  const withOriginalError = (originalError: Error) => {
    const appError = create('bad input');
    appError.context.originalError = originalError;
    return appError;
  };

  test('an ordinary AppError keeps its structured fields and a frames-only stackTrace', () => {
    const { error } = logged(create('bad input'));

    expect(Object.keys(error)).toEqual(['id', 'code', 'category', 'severity', 'message', 'context']);
    expect(error).toMatchObject({ category: 'internal', severity: 'high', message: 'bad input' });
    expect(error.context).toMatchObject({ component: 'c', operation: 'o' });
    expect(stackTraceOf(error)).toEqual(expect.stringMatching(new RegExp(`^at .*${THIS_FILE}`)));
    expectOneBoundedLine(stackTraceOf(error), MAX_STACK);
  });

  test('the message and the stack of the original error are bounded and its header is not logged', () => {
    const original = secretError(200_000);
    const { error, line } = logged(create(original.message, original));

    expectOneBoundedLine(error.message, MAX_MESSAGE);
    expect(stackTraceOf(error)).toEqual(expect.stringMatching(/^at /));
    expect(stackTraceOf(error)).not.toContain(BARE_SECRET);
    expect(line).not.toContain(PASSWORD);
    expect(line.length).toBeLessThan(MAX_MESSAGE + MAX_STACK + 1500);
  });

  test('a 20000-character original message still leaves the frames', () => {
    const { error } = logged(create('short', new Error('m'.repeat(20_000))));

    expect(stackTraceOf(error)).toEqual(expect.stringContaining(THIS_FILE));
  });

  test.each([
    ['text that is not a stack', 'x'.repeat(100_000)],
    ['a header that is not an error header', `Evil ${BARE_SECRET}\n    at forged (forged.ts:1:1)`],
    ['a value that is not a string', { huge: 'x'.repeat(100_000) }],
  ])('a stackTrace of %s is not logged', (_label, stackTrace) => {
    const appError = create('bad input');
    (appError.context as { stackTrace?: unknown }).stackTrace = stackTrace;

    const { error, line } = logged(appError);

    expect(stackTraceOf(error)).toBeUndefined();
    expect(line).not.toContain(BARE_SECRET);
    expect(line.length).toBeLessThan(MAX_MESSAGE + MAX_STACK);
  });

  test('a stackTrace written for an empty-message Error (`Error` header) keeps its frames', () => {
    const appError = create('bad input');
    (appError.context as { stackTrace?: unknown }).stackTrace = 'Error\n    at a (a.ts:1:1)\n    at b (b.ts:2:2)';

    expect(stackTraceOf(logged(appError).error)).toBe('at a (a.ts:1:1) at b (b.ts:2:2)');
  });

  test.each([
    ['message', { message: '[unprintable error]', hasContext: true }],
    ['context', { message: 'bad input', hasContext: false }],
    ['id', { message: 'bad input', hasContext: true }],
  ])('an AppError with a throwing %s getter does not make the logger throw and keeps the other fields', (key, expected) => {
    const { error } = logged(throwingGetter(create('bad input'), key));

    expect(error).toMatchObject({ category: 'internal', message: expected.message });
    expect(error.context !== undefined).toBe(expected.hasContext);
  });

  describe('context.originalError (review CR-003)', () => {
    const originalErrorOf = (error: Record<string, unknown>) => (error.context as Record<string, unknown>).originalError as Record<string, unknown>;

    test('is logged by its class, bounded message and frames, never by its own enumerable properties', () => {
      const original = Object.assign(new Error('q'), {
        body: `${'B'.repeat(200_000)} password=${PASSWORD}`,
        config: { headers: { Authorization: 'Bearer SECRETTOKEN-534' } },
      });

      const { error, line } = logged(create('bad input', original));

      expect(Object.keys(originalErrorOf(error))).toEqual(['name', 'message', 'stack']);
      expect(originalErrorOf(error)).toMatchObject({ name: 'Error', message: 'q' });
      expect(originalErrorOf(error).stack).toEqual(expect.stringMatching(new RegExp(`^at .*${THIS_FILE}`)));
      expect(line).not.toContain('BBBBBBBB');
      expect(line).not.toContain(PASSWORD);
      expect(line).not.toContain('SECRETTOKEN-534');
      expect(line.length).toBeLessThan(2 * (MAX_MESSAGE + MAX_STACK) + 1500);
    });

    test('its message is cut at 500 characters on one line and redacted, and a hostile name is bounded', () => {
      const original = secretError(200_000);
      original.name = `Evil token=${PASSWORD}`;

      const { error, line } = logged(create('bad input', original));

      expectOneBoundedLine(originalErrorOf(error).message, MAX_MESSAGE);
      expect(originalErrorOf(error).name).not.toContain(PASSWORD);
      expect(line).not.toContain(PASSWORD);
    });

    test('an original error that cannot be read is described and the rest of the context is still logged', () => {
      const original = throwingGetter(new Error('x'), 'message');

      const { error } = logged(withOriginalError(original));

      expect(originalErrorOf(error)).toMatchObject({ message: '[unprintable error]' });
      expect(error.context).toMatchObject({ component: 'c', operation: 'o' });
    });

    test('an original error that is a revoked proxy does not make the logger throw', () => {
      const { error } = logged(withOriginalError(revokedProxy()));

      expect(error.context).toMatchObject({ component: 'c', operation: 'o' });
    });
  });

  test.each(['stackTrace', 'input'])('a throwing context.%s getter drops only that field, not the rest of the context (review CR-005)', (key) => {
    const appError = create('bad input');
    throwingGetter(appError.context, key);

    const { error } = logged(appError);

    expect(error.context).toMatchObject({ component: 'c', operation: 'o' });
    expect((error.context as Record<string, unknown>)[key]).toBeUndefined();
  });

  test('a throwing original error stack getter drops only the stack, not the rest of the context (review CR-005)', () => {
    const { error } = logged(withOriginalError(throwingGetter(new Error('x'), 'stack')));

    expect(error.context).toMatchObject({ component: 'c', operation: 'o' });
  });

  test('the stack is cut at 4000 characters when a single frame is long (review CR-004)', () => {
    const error = new Error('long frame');
    error.stack = `Error: long frame\n    at ${'f'.repeat(100_000)} (file.ts:1:1)`;

    const { error: logged_ } = logged(error);

    expect(typeof logged_.stack).toBe('string');
    expect((logged_.stack as string).length).toBe(MAX_STACK);
  });

  test('an AppError is told from a native Error by its category, as before', () => {
    expect(logged(new AppError('i', 'c', ErrorCategory.VALIDATION, ErrorSeverity.LOW, 'm', { operation: 'o', component: 'c', timestamp: new Date(0), version: '1' }, new Date(0), [], false)).error)
      .toMatchObject({ id: 'i', code: 'c', category: 'validation', severity: 'low', message: 'm' });
  });
});
