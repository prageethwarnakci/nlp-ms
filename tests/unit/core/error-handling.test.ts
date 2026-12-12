/**
 * Two things live in this file:
 *
 * 1. CR-008 (2026-07-28) regression coverage — the original contents, below.
 * 2. CR-009 coverage for the rest of the module: the AppError hierarchy,
 *    ConsoleLogger's real output behaviour, and ErrorHandler's classification,
 *    MCP mapping and retry wrapper. This module is used repo-wide, so its
 *    branches are covered here rather than incidentally through callers.
 *
 * Cross-agent review CR-008 (2026-07-28) regression coverage:
 * - ErrorHandler.handleError() previously discarded newly-supplied context
 *   when re-handling an already-AppError, keeping only the innermost
 *   catch site's context.
 * - toMcpError() previously mapped AUTHENTICATION/AUTHORIZATION to
 *   ErrorCode.InvalidParams (misleading -- tells the client to fix its
 *   parameters, not its credentials).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import {
  ErrorHandler,
  ErrorCategory,
  ErrorSeverity,
  AppError,
  ConsoleLogger,
  LogLevel,
  type ErrorContext,
  type Logger,
} from '../../../src/core/error-handling';
import { isBoundedHostileName, longCredentialNamedError, throwingNameError } from './_helpers/hostile-error-name';

describe('ErrorHandler (CR-008)', () => {
  describe('handleError — context enrichment for an already-AppError', () => {
    test('merges newly-supplied context into an existing AppError rather than discarding it', () => {
      const original = ErrorHandler.createError(
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'inner failure',
        { component: 'inner-component', operation: 'inner-op' }
      );

      const handled = ErrorHandler.handleError(original, {
        component: 'outer-component',
        operation: 'outer-op',
      }) as AppError;

      expect(handled.context.component).toBe('outer-component');
      expect(handled.context.operation).toBe('outer-op');
    });

    test('preserves fields from the original context that the new call does not override', () => {
      const original = ErrorHandler.createError(
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'inner failure',
        { component: 'inner-component', operation: 'inner-op', requestId: 'req-1' }
      );

      const handled = ErrorHandler.handleError(original, { component: 'outer-component' }) as AppError;

      expect(handled.context.requestId).toBe('req-1');
      expect(handled.context.operation).toBe('inner-op');
    });

    test('preserves identity fields (id, code, category, message) across the merge', () => {
      const original = ErrorHandler.createError(
        ErrorCategory.AI_SERVICE,
        ErrorSeverity.HIGH,
        'original message',
        { component: 'inner', operation: 'inner-op' }
      );

      const handled = ErrorHandler.handleError(original, { component: 'outer' }) as AppError;

      expect(handled.id).toBe(original.id);
      expect(handled.code).toBe(original.code);
      expect(handled.category).toBe(ErrorCategory.AI_SERVICE);
      expect(handled.message).toBe('original message');
    });

    test('a plain native Error (not yet an AppError) is still converted and gets the given context (regression guard)', () => {
      const handled = ErrorHandler.handleError(new Error('native failure'), {
        component: 'some-component',
        operation: 'some-op',
      }) as AppError;

      expect(handled.context.component).toBe('some-component');
      expect(handled.context.operation).toBe('some-op');
      expect(handled.message).toBe('native failure');
    });
  });

  describe('toMcpError — AUTHENTICATION/AUTHORIZATION error code mapping', () => {
    test('AUTHENTICATION maps to InvalidRequest, not InvalidParams', () => {
      const appError = ErrorHandler.createError(
        ErrorCategory.AUTHENTICATION,
        ErrorSeverity.HIGH,
        'missing credentials',
        { component: 'auth', operation: 'check' }
      );

      const mcpError = ErrorHandler.toMcpError(appError);

      expect(mcpError.code).toBe(ErrorCode.InvalidRequest);
    });

    test('AUTHORIZATION maps to InvalidRequest, not InvalidParams', () => {
      const appError = ErrorHandler.createError(
        ErrorCategory.AUTHORIZATION,
        ErrorSeverity.HIGH,
        'insufficient permissions',
        { component: 'auth', operation: 'check' }
      );

      const mcpError = ErrorHandler.toMcpError(appError);

      expect(mcpError.code).toBe(ErrorCode.InvalidRequest);
    });

    test('VALIDATION still maps to InvalidParams (regression guard, unaffected by the auth fix)', () => {
      const appError = ErrorHandler.createError(
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'bad input',
        { component: 'validator', operation: 'validate' }
      );

      const mcpError = ErrorHandler.toMcpError(appError);

      expect(mcpError.code).toBe(ErrorCode.InvalidParams);
    });
  });
});

/**
 * CR-009 coverage: everything in this module outside the two CR-008 fixes.
 */

/** A minimal ErrorContext, for constructing AppErrors directly. */
function context(overrides: Partial<ErrorContext> = {}): ErrorContext {
  return {
    operation: 'test-op',
    component: 'test-component',
    timestamp: new Date('2026-07-28T00:00:00.000Z'),
    version: '1.0.0',
    ...overrides,
  };
}

/** Captures every logger call so assertions don't depend on console output. */
function recordingLogger() {
  const calls: Array<{ level: string; message: string; error?: unknown }> = [];
  const logger: Logger = {
    debug: (message) => calls.push({ level: 'debug', message }),
    info: (message) => calls.push({ level: 'info', message }),
    warn: (message) => calls.push({ level: 'warn', message }),
    error: (message, error) => calls.push({ level: 'error', message, error }),
    fatal: (message, error) => calls.push({ level: 'fatal', message, error }),
  };
  return { logger, calls };
}

describe('AppError (CR-009)', () => {
  test('is a real Error subclass, so instanceof and try/catch behave normally', () => {
    const error = new AppError(
      'err-1',
      'VALIDATION_M_123456_abc',
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'bad input',
      context(),
      new Date(),
      ['fix it'],
      false
    );

    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AppError');
    expect(error.message).toBe('bad input');
    expect(error.stack).toBeDefined();
  });

  test('exposes every constructor field, including the optional ones', () => {
    const cause = new AppError(
      'err-cause',
      'C',
      ErrorCategory.NETWORK,
      ErrorSeverity.LOW,
      'inner',
      context(),
      new Date(),
      [],
      true
    );
    const timestamp = new Date('2026-07-28T12:00:00.000Z');

    const error = new AppError(
      'err-2',
      'AISERVICE_H_123456_xyz',
      ErrorCategory.AI_SERVICE,
      ErrorSeverity.HIGH,
      'provider down',
      context({ requestId: 'req-9' }),
      timestamp,
      ['retry later'],
      true,
      'friendly message',
      'technical details',
      cause
    );

    expect(error).toMatchObject({
      id: 'err-2',
      code: 'AISERVICE_H_123456_xyz',
      category: ErrorCategory.AI_SERVICE,
      severity: ErrorSeverity.HIGH,
      isRetryable: true,
      userMessage: 'friendly message',
      technicalDetails: 'technical details',
    });
    expect(error.timestamp).toBe(timestamp);
    expect(error.suggestedActions).toEqual(['retry later']);
    expect(error.context.requestId).toBe('req-9');
    expect(error.cause).toBe(cause);
  });

  test('leaves the optional fields undefined when they are not supplied', () => {
    const error = new AppError(
      'err-3',
      'C',
      ErrorCategory.UNKNOWN,
      ErrorSeverity.LOW,
      'plain',
      context(),
      new Date(),
      [],
      false
    );

    expect(error.userMessage).toBeUndefined();
    expect(error.technicalDetails).toBeUndefined();
    expect(error.cause).toBeUndefined();
  });
});

describe('ConsoleLogger (CR-009)', () => {
  let spies: Record<string, ReturnType<typeof vi.spyOn>>;

  beforeEach(() => {
    spies = {
      debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
      info: vi.spyOn(console, 'info').mockImplementation(() => {}),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('level filtering', () => {
    test('suppresses debug at the default INFO minimum but emits info and above', () => {
      const logger = new ConsoleLogger('Comp');

      logger.debug('d');
      logger.info('i');
      logger.warn('w');
      logger.error('e');
      logger.fatal('f');

      expect(spies.debug).not.toHaveBeenCalled();
      expect(spies.info).toHaveBeenCalledTimes(1);
      expect(spies.warn).toHaveBeenCalledTimes(1);
      // error() and fatal() both write to console.error.
      expect(spies.error).toHaveBeenCalledTimes(2);
    });

    test('emits debug when the minimum level is DEBUG', () => {
      new ConsoleLogger('Comp', LogLevel.DEBUG).debug('d');

      expect(spies.debug).toHaveBeenCalledTimes(1);
    });

    test('a FATAL minimum suppresses everything below fatal', () => {
      const logger = new ConsoleLogger('Comp', LogLevel.FATAL);

      logger.debug('d');
      logger.info('i');
      logger.warn('w');
      logger.error('e');

      expect(spies.debug).not.toHaveBeenCalled();
      expect(spies.info).not.toHaveBeenCalled();
      expect(spies.warn).not.toHaveBeenCalled();
      expect(spies.error).not.toHaveBeenCalled();

      logger.fatal('f');
      expect(spies.error).toHaveBeenCalledTimes(1);
    });
  });

  // GitHub issue #283: the knowledge-ingest Job worker keeps every log line on stdout, the stream its result line is on.
  describe('with a line writer', () => {
    test('hands every line it emits to the writer, formatted as on the console, and writes nothing to the console', () => {
      const lines: string[] = [];
      const logger = new ConsoleLogger('Comp', LogLevel.INFO, (line) => lines.push(line));

      logger.debug('d');
      logger.info('i', { n: 1 });
      logger.warn('w');
      logger.error('e', new Error('kaboom'));
      logger.fatal('f');

      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] INFO \[Comp\] i \{"n":1\}$/);
      expect(lines[1]).toMatch(/\] WARN \[Comp\] w$/);
      expect(lines[2]).toMatch(/\] ERROR \[Comp\] e \{"error":\{.*"message":"kaboom"/);
      expect(lines[3]).toMatch(/\] FATAL \[Comp\] f$/);
      for (const spy of Object.values(spies)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });
  });

  describe('message formatting', () => {
    test('prefixes an ISO timestamp, the upper-cased level and the component name', () => {
      new ConsoleLogger('IntentResolution').info('resolved intent');

      expect(spies.info.mock.calls[0][0]).toMatch(
        /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] INFO \[IntentResolution\] resolved intent$/
      );
    });

    test('appends structured data as JSON when supplied', () => {
      new ConsoleLogger('Comp').warn('slow call', { durationMs: 1200, tool: 'vector_search' });

      expect(spies.warn.mock.calls[0][0]).toContain(
        '{"durationMs":1200,"tool":"vector_search"}'
      );
    });

    test('appends nothing extra when no data is supplied', () => {
      new ConsoleLogger('Comp').warn('plain');

      expect(spies.warn.mock.calls[0][0]).toMatch(/\[Comp\] plain$/);
    });
  });

  describe('error serialization', () => {
    test('serializes a native Error by name, message and stack', () => {
      const err = new Error('kaboom');

      new ConsoleLogger('Comp').error('failed', err);

      const line = spies.error.mock.calls[0][0] as string;
      expect(line).toContain('"name":"Error"');
      expect(line).toContain('"message":"kaboom"');
      expect(line).toContain('"stack"');
    });

    // GitHub issue #520: error.name is writable, so the serialized line bounds it.
    test('serializes a hostile Error name bounded, on one line and redacted (#520)', () => {
      new ConsoleLogger('Comp').error('failed', longCredentialNamedError());

      const line = spies.error.mock.calls[0][0] as string;
      const name = JSON.parse(line.slice(line.indexOf('{'))).error.name;
      expect(isBoundedHostileName(name)).toBe(true);
    });

    test('serializes an Error whose name getter throws as Error and still logs (#520)', () => {
      new ConsoleLogger('Comp').error('failed', throwingNameError());

      const line = spies.error.mock.calls[0][0] as string;
      expect(line).toContain('"name":"Error"');
      expect(line).toContain('"message":"boom"');
    });

    test('serializes an AppError by its structured fields instead', () => {
      const appError = new AppError(
        'err-77',
        'VALIDATION_M_1_a',
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'bad input',
        context(),
        new Date(),
        [],
        false
      );

      new ConsoleLogger('Comp').error('failed', appError);

      const line = spies.error.mock.calls[0][0] as string;
      expect(line).toContain('"id":"err-77"');
      expect(line).toContain('"category":"validation"');
      expect(line).toContain('"severity":"medium"');
      expect(line).not.toContain('"stack"');
    });

    test('merges caller data alongside the serialized error', () => {
      new ConsoleLogger('Comp').fatal('down', new Error('boom'), { requestId: 'req-5' });

      const line = spies.error.mock.calls[0][0] as string;
      expect(line).toContain('FATAL');
      expect(line).toContain('"requestId":"req-5"');
      expect(line).toContain('"error"');
    });

    test('logs without an error object when none is passed', () => {
      new ConsoleLogger('Comp').error('just a message');

      expect(spies.error.mock.calls[0][0]).toMatch(/\[Comp\] just a message$/);
    });
  });
});

describe('ErrorHandler (CR-009)', () => {
  let recorder: ReturnType<typeof recordingLogger>;

  beforeEach(() => {
    recorder = recordingLogger();
    ErrorHandler.setLogger(recorder.logger);
  });

  afterEach(() => {
    // Restore the module's own default so later files see a clean handler.
    ErrorHandler.setLogger(new ConsoleLogger('ErrorHandler'));
    vi.restoreAllMocks();
  });

  describe('generateRequestId', () => {
    test('is prefixed and unique across calls', () => {
      const first = ErrorHandler.generateRequestId();
      const second = ErrorHandler.generateRequestId();

      // `req_<milliseconds>_<uuid v4>` (GitHub issue #406, design D1): no per-process counter.
      expect(first).toMatch(/^req_\d{13}_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(second).not.toBe(first);
    });
  });

  describe('setLogger', () => {
    test('routes subsequent error logging through the injected logger', () => {
      ErrorHandler.createError(ErrorCategory.INTERNAL, ErrorSeverity.LOW, 'boom', {});

      expect(recorder.calls.some(c => c.level === 'error' && c.message.includes('boom'))).toBe(
        true
      );
    });
  });

  describe('createError', () => {
    test('defaults operation and component to "unknown" when the context omits them', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.INTERNAL,
        ErrorSeverity.LOW,
        'oops',
        {}
      );

      expect(error.context.operation).toBe('unknown');
      expect(error.context.component).toBe('unknown');
    });

    test('generates an id and a category/severity-derived code', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.AI_SERVICE,
        ErrorSeverity.HIGH,
        'provider down',
        { component: 'ai', operation: 'send' }
      );

      expect(error.id).toMatch(/^err_\d+_[a-z0-9]+$/);
      expect(error.code).toMatch(/^AISERVICE_H_\d{6}_[a-z0-9]{3}$/);
    });

    test('defaults isRetryable to false and retryCount to 0', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.NETWORK,
        ErrorSeverity.LOW,
        'timeout',
        {}
      );

      expect(error.isRetryable).toBe(false);
      expect(error.context.retryCount).toBe(0);
    });

    test('honours an explicitly retryable context', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.NETWORK,
        ErrorSeverity.LOW,
        'timeout',
        { isRetryable: true, retryCount: 2 }
      );

      expect(error.isRetryable).toBe(true);
      expect(error.context.retryCount).toBe(2);
    });

    test('supplies category-specific suggested actions when the caller gives none', () => {
      expect(
        ErrorHandler.createError(ErrorCategory.KUBERNETES, ErrorSeverity.HIGH, 'no cluster', {})
          .suggestedActions
      ).toContain('Verify kubeconfig file exists and is valid');
      expect(
        ErrorHandler.createError(ErrorCategory.VALIDATION, ErrorSeverity.LOW, 'bad', {})
          .suggestedActions
      ).toContain('Review input parameters for correct format');
      expect(
        ErrorHandler.createError(ErrorCategory.AI_SERVICE, ErrorSeverity.LOW, 'down', {})
          .suggestedActions
      ).toContain('Check AI provider API key environment variable is set');
      expect(
        ErrorHandler.createError(ErrorCategory.STORAGE, ErrorSeverity.LOW, 'full', {})
          .suggestedActions
      ).toContain('Try the operation again');
    });

    test('caller-supplied suggested actions win over the category defaults', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.KUBERNETES,
        ErrorSeverity.HIGH,
        'no cluster',
        { suggestedActions: ['call the platform team'] }
      );

      expect(error.suggestedActions).toEqual(['call the platform team']);
    });

    test('attaches a category-specific user-facing message', () => {
      expect(
        ErrorHandler.createError(ErrorCategory.KUBERNETES, ErrorSeverity.HIGH, 'x', {}).userMessage
      ).toMatch(/Kubernetes cluster/);
      expect(
        ErrorHandler.createError(ErrorCategory.AUTHENTICATION, ErrorSeverity.HIGH, 'x', {})
          .userMessage
      ).toMatch(/Authentication failed/);
      expect(
        ErrorHandler.createError(ErrorCategory.STORAGE, ErrorSeverity.LOW, 'x', {}).userMessage
      ).toMatch(/unexpected error/);
    });

    test('records the original error, its message and a stack trace', () => {
      const original = new Error('root cause');

      const error = ErrorHandler.createError(
        ErrorCategory.INTERNAL,
        ErrorSeverity.HIGH,
        'wrapped',
        {},
        original
      );

      expect(error.context.originalError).toBe(original);
      expect(error.technicalDetails).toBe('root cause');
      expect(error.context.stackTrace).toBeDefined();
    });

    test('does not chain a cause, so the error stays JSON-serializable without cycles', () => {
      const error = ErrorHandler.createError(
        ErrorCategory.INTERNAL,
        ErrorSeverity.HIGH,
        'wrapped',
        {},
        new Error('root cause')
      );

      expect(error.cause).toBeUndefined();
    });
  });

  describe('handleError — native error classification', () => {
    test.each([
      ['kubeconfig not found', ErrorCategory.KUBERNETES],
      ['kubernetes api unreachable', ErrorCategory.KUBERNETES],
      ['network unreachable', ErrorCategory.NETWORK],
      ['connection refused', ErrorCategory.NETWORK],
      ['authentication required', ErrorCategory.AUTHENTICATION],
      ['unauthorized', ErrorCategory.AUTHENTICATION],
      ['model not found', ErrorCategory.AI_SERVICE],
      ['api key invalid', ErrorCategory.AI_SERVICE],
      ['validation error', ErrorCategory.VALIDATION],
      ['invalid payload', ErrorCategory.VALIDATION],
      ['something else entirely', ErrorCategory.UNKNOWN],
    ])('categorizes "%s" as %s', (message, expected) => {
      const handled = ErrorHandler.handleError(new Error(message), {}) as AppError;

      expect(handled.category).toBe(expected);
    });

    /**
     * Documents current behaviour, NOT an endorsement of it: categorizeError
     * tests `message.includes('ai')` as a bare substring, so any message
     * containing "fail", "available", "chain", "domain", "detail", ... is
     * classified as an AI_SERVICE error. "validation failed" — an obvious
     * VALIDATION message — lands in AI_SERVICE because "failed" contains
     * "ai", and the AI check runs before the validation check.
     *
     * Raised as a CR-009 follow-up rather than fixed here: this batch is
     * test-only, and narrowing the match is a production behaviour change
     * (it would move real errors between categories, and category drives the
     * user-facing message, the suggested actions and the MCP error code).
     */
    test('KNOWN ISSUE: the bare "ai" substring match swallows unrelated messages', () => {
      expect(
        (ErrorHandler.handleError(new Error('validation failed'), {}) as AppError).category
      ).toBe(ErrorCategory.AI_SERVICE);
      expect(
        (ErrorHandler.handleError(new Error('domain lookup failed'), {}) as AppError).category
      ).toBe(ErrorCategory.AI_SERVICE);
    });

    test.each([
      ['critical failure', ErrorSeverity.CRITICAL],
      ['fatal error', ErrorSeverity.CRITICAL],
      ['authentication required', ErrorSeverity.HIGH],
      ['authorization denied', ErrorSeverity.HIGH],
      ['validation failed', ErrorSeverity.MEDIUM],
      ['invalid payload', ErrorSeverity.MEDIUM],
      ['minor hiccup', ErrorSeverity.LOW],
    ])('assesses "%s" as %s severity', (message, expected) => {
      const handled = ErrorHandler.handleError(new Error(message), {}) as AppError;

      expect(handled.severity).toBe(expected);
    });

    test('classification is case-insensitive', () => {
      const handled = ErrorHandler.handleError(new Error('KUBECONFIG missing'), {}) as AppError;

      expect(handled.category).toBe(ErrorCategory.KUBERNETES);
    });
  });

  describe('handleError — options', () => {
    test('returns the AppError without throwing by default', () => {
      const result = ErrorHandler.handleError(new Error('boom'), { component: 'c' });

      expect(result).toBeInstanceOf(AppError);
    });

    test('rethrows the AppError when rethrow is set', () => {
      expect(() => ErrorHandler.handleError(new Error('boom'), {}, { rethrow: true })).toThrow(
        AppError
      );
    });

    test('returns an McpError when convertToMcp is set', () => {
      const result = ErrorHandler.handleError(
        new Error('invalid payload'),
        {},
        { convertToMcp: true }
      );

      expect(result).toBeInstanceOf(McpError);
      expect((result as McpError).code).toBe(ErrorCode.InvalidParams);
    });

    test('throws an McpError (not an AppError) when both convertToMcp and rethrow are set', () => {
      expect(() =>
        ErrorHandler.handleError(new Error('boom'), {}, { convertToMcp: true, rethrow: true })
      ).toThrow(McpError);
    });

    test('logs every handled error through the injected logger', () => {
      ErrorHandler.handleError(new Error('boom'), { component: 'resolver' });

      expect(
        recorder.calls.some(c => c.message === 'Error handled in resolver')
      ).toBe(true);
    });
  });

  describe('toMcpError — remaining category mappings', () => {
    function appErrorFor(category: ErrorCategory, technicalDetails?: string): AppError {
      return new AppError(
        'id',
        'code',
        category,
        ErrorSeverity.MEDIUM,
        'the message',
        context(),
        new Date(),
        [],
        false,
        undefined,
        technicalDetails
      );
    }

    test('MCP_PROTOCOL maps to MethodNotFound', () => {
      expect(ErrorHandler.toMcpError(appErrorFor(ErrorCategory.MCP_PROTOCOL)).code).toBe(
        ErrorCode.MethodNotFound
      );
    });

    test('OPERATION and CLI_INTERFACE map to InvalidRequest', () => {
      expect(ErrorHandler.toMcpError(appErrorFor(ErrorCategory.OPERATION)).code).toBe(
        ErrorCode.InvalidRequest
      );
      expect(ErrorHandler.toMcpError(appErrorFor(ErrorCategory.CLI_INTERFACE)).code).toBe(
        ErrorCode.InvalidRequest
      );
    });

    test.each([
      ErrorCategory.KUBERNETES,
      ErrorCategory.NETWORK,
      ErrorCategory.CONFIGURATION,
      ErrorCategory.AI_SERVICE,
      ErrorCategory.STORAGE,
      ErrorCategory.INTERNAL,
      ErrorCategory.UNKNOWN,
    ])('%s falls through to InternalError', category => {
      expect(ErrorHandler.toMcpError(appErrorFor(category)).code).toBe(ErrorCode.InternalError);
    });

    test('appends technicalDetails to the MCP message when present', () => {
      const mcpError = ErrorHandler.toMcpError(
        appErrorFor(ErrorCategory.INTERNAL, 'socket hang up')
      );

      expect(mcpError.message).toContain('the message');
      expect(mcpError.message).toContain('socket hang up');
    });

    test('omits the separator when there are no technicalDetails', () => {
      const mcpError = ErrorHandler.toMcpError(appErrorFor(ErrorCategory.INTERNAL));

      expect(mcpError.message).not.toContain(' - ');
    });
  });

  describe('withErrorHandling', () => {
    test('returns the operation result and logs no error on success', async () => {
      const result = await ErrorHandler.withErrorHandling(async () => 'ok', {
        operation: 'fetch',
      });

      expect(result).toBe('ok');
      expect(recorder.calls.some(c => c.level === 'error')).toBe(false);
    });

    test('throws an AppError after a single failed attempt when no retries are configured', async () => {
      const operation = vi.fn(async () => {
        throw new Error('boom');
      });

      await expect(
        ErrorHandler.withErrorHandling(operation, { operation: 'fetch' })
      ).rejects.toBeInstanceOf(AppError);
      expect(operation).toHaveBeenCalledTimes(1);
    });

    test('retries until the operation succeeds', async () => {
      let attempts = 0;
      const operation = vi.fn(async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('transient');
        return 'recovered';
      });

      await expect(
        ErrorHandler.withErrorHandling(operation, { operation: 'fetch' }, { retryCount: 3 })
      ).resolves.toBe('recovered');
      expect(operation).toHaveBeenCalledTimes(3);
    });

    test('gives up after exhausting the retry budget and throws the last error', async () => {
      const operation = vi.fn(async () => {
        throw new Error('always fails');
      });

      await expect(
        ErrorHandler.withErrorHandling(operation, { operation: 'fetch' }, { retryCount: 2 })
      ).rejects.toThrow('always fails');
      // Initial attempt + 2 retries.
      expect(operation).toHaveBeenCalledTimes(3);
    });

    test('records the attempt number on the error it finally throws', async () => {
      const error = await ErrorHandler.withErrorHandling(
        async () => {
          throw new Error('always fails');
        },
        { operation: 'fetch' },
        { retryCount: 2 }
      ).catch((e: AppError) => e);

      expect((error as AppError).context.retryCount).toBe(2);
    });

    test('throws an McpError instead of an AppError when convertToMcp is set', async () => {
      await expect(
        ErrorHandler.withErrorHandling(
          async () => {
            throw new Error('invalid payload');
          },
          { operation: 'fetch' },
          { convertToMcp: true }
        )
      ).rejects.toBeInstanceOf(McpError);
    });

    test('logs a retry notice between attempts', async () => {
      let attempts = 0;
      await ErrorHandler.withErrorHandling(
        async () => {
          attempts += 1;
          if (attempts < 2) throw new Error('transient');
          return 'ok';
        },
        { operation: 'fetch' },
        { retryCount: 1 }
      );

      expect(
        recorder.calls.some(c => c.level === 'info' && c.message.includes('Retrying operation'))
      ).toBe(true);
    });
  });
});
