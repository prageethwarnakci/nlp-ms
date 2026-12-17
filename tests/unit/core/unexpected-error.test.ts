/**
 * The controlled answer to an exception a handler did not expect (GitHub issue #375).
 *
 * resolveIntent's top-level catch returned `Unexpected error: <the exception's text>` to MCP and REST callers. The fix
 * gives every such catch a fixed message that names the requestId, and logs the exception server-side through
 * safeErrorText (bounded, best-effort redacted). These cases pin the two helpers every catch uses; the handler-level
 * tests (tests/unit/tools/*-unexpected-error.test.ts, tests/unit/interfaces/rest-api-unexpected-error.test.ts) pin
 * that each catch uses them.
 */
import { describe, expect, test, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';
import { boundedErrorClass, logUnexpectedError, MAX_LOGGED_ERROR_NAME_LENGTH, unexpectedErrorMessage } from '../../../src/core/unexpected-error';
import { CANARY_TEXT, CREDENTIAL, INTERNAL_DETAIL, canaryError, expectCanaryLogged } from './_helpers/unexpected-error-canary';

const newLogger = (): Logger => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() });

describe('unexpectedErrorMessage', () => {
  test('names what failed and the requestId, and nothing else', () => {
    expect(unexpectedErrorMessage('resolving the intent', 'req-375')).toBe(
      'An unexpected error occurred while resolving the intent (requestId req-375)'
    );
  });
});

describe('logUnexpectedError', () => {
  test('logs the redacted text, the error name and the fields, and passes no error object to the logger', () => {
    const logger = newLogger();

    logUnexpectedError(logger, 'Intent resolution failed', canaryError(), { requestId: 'req-375' });

    expectCanaryLogged(logger, 'Intent resolution failed', { requestId: 'req-375' });
  });

  test('logs the stack frames, redacted like the text, so the failure can still be found', () => {
    const logger = newLogger();

    logUnexpectedError(logger, 'Intent resolution failed', canaryError(), { requestId: 'req-375' });

    const data = vi.mocked(logger.error).mock.calls[0][2] as Record<string, unknown>;
    expect(data.stack).toEqual(expect.stringContaining(INTERNAL_DETAIL));
    expect(data.stack).toEqual(expect.stringContaining('unexpected-error.test.ts'));
    expect(String(data.stack)).not.toContain(CREDENTIAL);
  });

  test('bounds the logged text', () => {
    const logger = newLogger();

    logUnexpectedError(logger, 'Dispatch execution failed', new Error(`${CANARY_TEXT} ${'x'.repeat(10_000)}`), {});

    const data = vi.mocked(logger.error).mock.calls[0][2] as Record<string, unknown>;
    expect(String(data.errorText).length).toBeLessThanOrEqual(500);
    expect(String(data.stack).length).toBeLessThanOrEqual(4000);
  });

  test.each([
    ['a string', 'plain failure text', 'string', 'plain failure text'],
    ['undefined', undefined, 'undefined', 'undefined'],
    ['an object with no prototype', Object.create(null), 'object', '[unprintable error]'],
  ])('a thrown %s is logged by type, without a stack', (_label, thrown, errorName, errorText) => {
    const logger = newLogger();

    logUnexpectedError(logger, 'Knowledge ask request failed', thrown, { requestId: 'req-375' });

    expect(logger.error).toHaveBeenCalledWith('Knowledge ask request failed', undefined, { requestId: 'req-375', errorName, errorText });
  });

  test('bounds and redacts the error name like the text (review CR-001)', () => {
    const logger = newLogger();
    const named = canaryError();
    named.name = `token=${CREDENTIAL} ${'N'.repeat(1000)}`;

    logUnexpectedError(logger, 'Dispatch execution failed', named, {});

    const data = vi.mocked(logger.error).mock.calls[0][2] as Record<string, unknown>;
    expect(String(data.errorName)).not.toContain(CREDENTIAL);
    expect(String(data.errorName).length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(CREDENTIAL);
  });

  test('a logger that throws does not make the helper throw, so the caller still answers (review CR-002)', () => {
    const logger = newLogger();
    vi.mocked(logger.error).mockImplementation(() => {
      throw new Error('log sink closed');
    });

    expect(() => logUnexpectedError(logger, 'Intent resolution failed', canaryError(), { requestId: 'req-375' })).not.toThrow();
  });

  test('a revoked proxy, on which instanceof throws, is logged by type and the helper does not throw (review CR-002)', () => {
    const logger = newLogger();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    expect(() => logUnexpectedError(logger, 'Intent resolution failed', proxy, { requestId: 'req-375' })).not.toThrow();

    expect(logger.error).toHaveBeenCalledWith('Intent resolution failed', undefined, {
      requestId: 'req-375',
      errorName: 'object',
      errorText: '[unprintable error]',
    });
  });

  test('an error whose name and stack getters throw is still logged, and the helper does not throw', () => {
    const logger = newLogger();
    const hostile = new Error(CANARY_TEXT);
    Object.defineProperty(hostile, 'name', { get: () => { throw new Error('name getter'); } });
    Object.defineProperty(hostile, 'stack', { get: () => { throw new Error('stack getter'); } });

    expect(() => logUnexpectedError(logger, 'Version tool request failed', hostile, { requestId: 'req-375' })).not.toThrow();

    expect(logger.error).toHaveBeenCalledWith('Version tool request failed', undefined, {
      requestId: 'req-375',
      errorName: 'Error',
      errorText: expect.stringContaining(INTERNAL_DETAIL),
    });
  });
});

// Issue #473: the class name a warn line carries beside a fixed message (not the full logUnexpectedError entry).
describe('boundedErrorClass', () => {
  test('an Error is named by its name, a short one whole', () => {
    expect(boundedErrorClass(new TypeError('x'))).toBe('TypeError');
  });

  test('a non-Error is named by its type', () => {
    expect(boundedErrorClass('a string')).toBe('string');
    expect(boundedErrorClass({ name: 'Evil' })).toBe('object');
    expect(boundedErrorClass(undefined)).toBe('undefined');
  });

  test('a writable name is cut, redacted and on one line', () => {
    const named = new Error('x');
    named.name = `Evil https://user:pass@host.example/x token=${CREDENTIAL}\nforged ${'N'.repeat(1000)}`;

    const text = boundedErrorClass(named);

    expect(text.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).not.toContain('user:pass');
    expect(text).not.toContain(CREDENTIAL);
    expect(text).toContain('Evil');
  });

  test('an Error whose name getter throws is named Error and the helper does not throw', () => {
    const hostile = new Error('x');
    Object.defineProperty(hostile, 'name', { get: () => { throw new Error('name getter'); } });

    expect(boundedErrorClass(hostile)).toBe('Error');
  });

  test('a revoked proxy, on which instanceof throws, is named by its type', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();

    expect(boundedErrorClass(proxy)).toBe('object');
  });
});
