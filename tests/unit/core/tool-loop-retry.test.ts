/**
 * Unit tests: shared `toolLoopWithRetry()` helper (extracted 2026-09-14
 * from intent-resolution.ts once the same transient-403 symptom was
 * confirmed on a second call site, knowledge-ask.ts).
 *
 * Covers: retrying a rejected promise, retrying a status:'failed' result
 * with a retryable errorStatusCode, NOT retrying a status:'failed' result
 * with a non-retryable (or absent) errorStatusCode, exhausting all
 * attempts, and skipping retry entirely on a first-attempt success.
 */

import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';
import type { ToolLoopConfig, AgenticResult } from '../../../src/core/ai-provider.interface.js';
import { toolLoopWithRetry, RETRYABLE_AI_STATUS_CODES } from '../../../src/core/tool-loop-retry.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function makeNlpMs(toolLoop: ReturnType<typeof vi.fn>): NlpMs {
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

const CONFIG = { systemPrompt: 'sys', userMessage: 'msg', tools: [], toolExecutor: vi.fn(), maxIterations: 5, operation: 'test' } as unknown as ToolLoopConfig;

describe('toolLoopWithRetry', () => {
  test('RETRYABLE_AI_STATUS_CODES contains exactly 401, 403, 408, 429, 500, 502, 503, 504', () => {
    expect([...RETRYABLE_AI_STATUS_CODES].sort((a, b) => a - b)).toEqual([401, 403, 408, 429, 500, 502, 503, 504]);
  });

  test('succeeds on the 1st attempt: toolLoop called exactly once', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
      .mockResolvedValue({ finalMessage: 'ok', iterations: 1, toolCallsExecuted: [] });

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-1');

    expect(result.finalMessage).toBe('ok');
    expect(toolLoop).toHaveBeenCalledTimes(1);
  });

  test('a rejected promise is retried, up to maxAttempts', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ finalMessage: 'ok', iterations: 1, toolCallsExecuted: [] });

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-2');

    expect(result.finalMessage).toBe('ok');
    expect(toolLoop).toHaveBeenCalledTimes(2);
  });

  test('exhausting all attempts on rejection throws the last error', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
      .mockRejectedValue(new Error('always fails'));

    await expect(toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-3')).rejects.toThrow('always fails');
    expect(toolLoop).toHaveBeenCalledTimes(3);
  });

  test('a status:\'failed\' result with a retryable errorStatusCode (403) is retried', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
      .mockResolvedValueOnce({
        finalMessage: 'Error during investigation: Forbidden',
        iterations: 0,
        toolCallsExecuted: [],
        status: 'failed',
        completionReason: 'error',
        errorStatusCode: 403,
      })
      .mockResolvedValueOnce({ finalMessage: 'ok', iterations: 1, toolCallsExecuted: [] });

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-4');

    expect(result.finalMessage).toBe('ok');
    expect(toolLoop).toHaveBeenCalledTimes(2);
  });

  test('a status:\'failed\' result with a non-retryable errorStatusCode (400) is returned immediately, not retried', async () => {
    const failedResult: AgenticResult = {
      finalMessage: 'Error during investigation: Bad Request',
      iterations: 0,
      toolCallsExecuted: [],
      status: 'failed',
      completionReason: 'error',
      errorStatusCode: 400,
    };
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue(failedResult);

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-5');

    expect(result).toEqual(failedResult);
    expect(toolLoop).toHaveBeenCalledTimes(1);
  });

  test('a status:\'failed\' result with no errorStatusCode at all is returned immediately, not retried', async () => {
    const failedResult: AgenticResult = {
      finalMessage: 'Error during investigation: malformed tool schema',
      iterations: 0,
      toolCallsExecuted: [],
      status: 'failed',
      completionReason: 'error',
    };
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue(failedResult);

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-6');

    expect(result).toEqual(failedResult);
    expect(toolLoop).toHaveBeenCalledTimes(1);
  });

  test('exhausting all attempts on a retryable status:\'failed\' returns the last (still-failed) result, called exactly maxAttempts times', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue({
      finalMessage: 'Error during investigation: Forbidden',
      iterations: 0,
      toolCallsExecuted: [],
      status: 'failed',
      completionReason: 'error',
      errorStatusCode: 403,
    });

    const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-7');

    expect(result.status).toBe('failed');
    expect(toolLoop).toHaveBeenCalledTimes(3);
  });

  test('a custom maxAttempts is honored', async () => {
    const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockRejectedValue(new Error('always fails'));

    await expect(toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, mockLogger, 'req-8', 5)).rejects.toThrow('always fails');
    expect(toolLoop).toHaveBeenCalledTimes(5);
  });
});

/**
 * OpenSpec change bound-ai-text-in-resolve-intent (issue #239, channel 4), design D4d, requirement "The retry
 * wrapper's log lines carry bounded provider text".
 *
 * Each retry writes one warn line that carries the provider's text: the rejection's message, or the `finalMessage` of a
 * failed result with a retryable status. That text is written by the AI provider, so it is bounded (500 characters, one
 * line, credential-shaped content redacted) before it reaches the log, while the request id, the attempt number, the
 * attempt limit and the status code stay as they were and what the wrapper returns or throws does not change.
 *
 * The numbers are written out here on purpose: a test that read the production constant for its own expectation could
 * not catch a change to it. Every describe below has a positive test (the signal is still in the line) and a negative
 * one (an over-long or hostile string cannot pass through unbounded).
 */
describe('toolLoopWithRetry: the retry log lines carry bounded provider text (design D4d)', () => {
  const TEXT_BOUND = 500;
  const MARKER = '...(truncated)';
  const TAIL = 'BEYOND-THE-BOUND-239';
  /** `total` characters of multi-line text that end with a sentinel no bound can keep. */
  const hostileText = (total = 5000): string => 'line of provider text\n'.repeat(Math.ceil(total / 22)).slice(0, total - TAIL.length) + TAIL;

  const REJECTED_LINE = 'AI tool-loop rejected, retrying';
  const FAILED_RESULT_LINE = 'AI tool-loop returned a retryable failure result, retrying';

  type ToolLoopMock = ReturnType<typeof vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>>;
  const newToolLoop = (): ToolLoopMock => vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>();
  const OK = { finalMessage: 'ok', iterations: 1, toolCallsExecuted: [] };
  const failedResult = (finalMessage: string, errorStatusCode = 429): Omit<AgenticResult, 'totalTokens'> => ({
    finalMessage,
    iterations: 0,
    toolCallsExecuted: [],
    status: 'failed',
    completionReason: 'error',
    errorStatusCode,
  });

  /** A logger of its own, so that these tests do not read lines written by the tests above. */
  const newLogger = (): Logger => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() });
  const METHODS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
  /** Every argument of every logged call, on every level, as text. An Error's own properties are not enumerable, so they are written out. */
  const everythingLogged = (logger: Logger): string =>
    JSON.stringify(
      METHODS.flatMap((method) => vi.mocked(logger[method]).mock.calls as unknown[][]),
      (_key, value) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value)
    );
  const warnLines = (logger: Logger, message: string): Array<Record<string, unknown>> =>
    vi.mocked(logger.warn).mock.calls.filter(([text]) => text === message).map(([, meta]) => meta as Record<string, unknown>);

  describe('Positive Cases: the signal is still in the line', () => {
    // bounded-ai-text: "A short provider message is logged as written".
    test('a rejection "Forbidden" retried once logs a line with the request id, the attempt, the attempt limit and "Forbidden"', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce(new Error('Forbidden')).mockResolvedValueOnce(OK);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-1');

      expect(result.finalMessage).toBe('ok');
      expect(warnLines(logger, REJECTED_LINE)).toEqual([{ requestId: 'req-log-1', attempt: 1, maxAttempts: 3, error: 'Forbidden' }]);
    });

    // bounded-ai-text: "A retryable failed result's retry line is bounded" (the short case).
    test('a retryable failed result (429) logs its status code and its short final message', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockResolvedValueOnce(failedResult('Error during investigation: rate limited', 429)).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-2');

      expect(warnLines(logger, FAILED_RESULT_LINE)).toEqual([
        { requestId: 'req-log-2', attempt: 1, maxAttempts: 3, errorStatusCode: 429, finalMessage: 'Error during investigation: rate limited' },
      ]);
    });

    test('a rejection that is not an Error is logged as its string form, as before', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce('Forbidden').mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-3');

      expect(warnLines(logger, REJECTED_LINE)).toMatchObject([{ requestId: 'req-log-3', attempt: 1, error: 'Forbidden' }]);
    });

    test('one line is logged per retry, numbered from 1, and none for the last attempt (a custom maxAttempts is reported)', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValue(new Error('Forbidden'));

      await expect(toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-4', 4)).rejects.toThrow('Forbidden');

      expect(warnLines(logger, REJECTED_LINE).map(({ attempt, maxAttempts }) => [attempt, maxAttempts])).toEqual([[1, 4], [2, 4], [3, 4]]);
    });

    test('a first-attempt success and a non-retryable failed result log no retry line', async () => {
      const logger = newLogger();
      await toolLoopWithRetry(makeNlpMs(newToolLoop().mockResolvedValue(OK)), CONFIG, logger, 'req-log-5');
      await toolLoopWithRetry(makeNlpMs(newToolLoop().mockResolvedValue(failedResult('Error during investigation: Bad Request', 400))), CONFIG, logger, 'req-log-5');

      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    });
  });

  describe('Negative Cases: over-long or hostile provider text cannot pass through unbounded', () => {
    // bounded-ai-text: "A rejection's retry line is bounded".
    test('a rejection with a 5000-character message: the retry line carries the request id, the attempt, the attempt limit and at most 500 characters on one line', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce(new Error(hostileText())).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-6');

      const [line] = warnLines(logger, REJECTED_LINE);
      expect(line).toMatchObject({ requestId: 'req-log-6', attempt: 1, maxAttempts: 3 });
      const text = line.error as string;
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(text).not.toMatch(/[\r\n\t]/);
      expect(text.startsWith('line of provider text')).toBe(true);
    });

    test('no logged value, on any level, contains the 5000-character rejection text', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce(new Error(hostileText())).mockRejectedValueOnce(new Error(hostileText())).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-7');

      expect(warnLines(logger, REJECTED_LINE)).toHaveLength(2);
      expect(everythingLogged(logger)).not.toContain(TAIL);
    });

    // bounded-ai-text: "A retryable failed result's retry line is bounded".
    test('a retryable failed result (429) with a 5000-character final message: the line carries the status code and at most 500 characters', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockResolvedValueOnce(failedResult(hostileText(), 429)).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-8');

      const [line] = warnLines(logger, FAILED_RESULT_LINE);
      expect(line).toMatchObject({ requestId: 'req-log-8', attempt: 1, maxAttempts: 3, errorStatusCode: 429 });
      const text = line.finalMessage as string;
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(text).not.toMatch(/[\r\n\t]/);
    });

    test('no logged value, on any level, contains the 5000-character final message of a retryable failed result', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockResolvedValueOnce(failedResult(hostileText(), 503)).mockResolvedValueOnce(failedResult(hostileText(), 503)).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-9');

      expect(warnLines(logger, FAILED_RESULT_LINE)).toHaveLength(2);
      expect(everythingLogged(logger)).not.toContain(TAIL);
    });

    test('a rejection that is a 5000-character string is bounded in the line too', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce(hostileText()).mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-10');

      const [line] = warnLines(logger, REJECTED_LINE);
      expect((line.error as string).length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(everythingLogged(logger)).not.toContain(TAIL);
    });

    test('a credential-shaped value in the provider text is redacted from the line (rejection and failed result)', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop()
        .mockRejectedValueOnce(new Error('Forbidden: Authorization: Bearer sk-secret-239 was rejected'))
        .mockResolvedValueOnce(failedResult('Error during investigation: api_key=sk-secret-239 was rejected', 429))
        .mockResolvedValueOnce(OK);

      await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-11');

      expect(warnLines(logger, REJECTED_LINE)).toHaveLength(1);
      expect(warnLines(logger, FAILED_RESULT_LINE)).toHaveLength(1);
      expect(everythingLogged(logger)).not.toContain('sk-secret-239');
      expect(warnLines(logger, REJECTED_LINE)[0].error as string).toMatch(/^Forbidden: /);
    });

    // bounded-ai-text: "A rejection that cannot be turned into text is retried". This is a change, not "no change" (review finding
    // R-001): before, converting such a rejection with String(error) inside the catch threw a TypeError and the wrapper did not
    // retry; now it is retried like any other rejection and the line reads the placeholder.
    test('a rejection that cannot be converted to text is retried like any other: the line reads [unprintable error] and the wrapper returns the second attempt', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockRejectedValueOnce(Object.create(null)).mockResolvedValueOnce(OK);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-12');

      expect(result.finalMessage).toBe('ok');
      expect(toolLoop).toHaveBeenCalledTimes(2);
      expect(warnLines(logger, REJECTED_LINE)).toMatchObject([{ requestId: 'req-log-12', attempt: 1, maxAttempts: 3 }]);
      expect(warnLines(logger, REJECTED_LINE)[0].error).toBe('[unprintable error]');
    });

    // bounded-ai-text: "A rejection carrying 9 MiB of credential-shaped text is retried" (audit finding A-001). Before the pre-cut,
    // the redaction threw `RangeError: Maximum call stack size exceeded` out of the catch block, so the wrapper threw on the first
    // attempt instead of retrying.
    test('a first-attempt rejection whose message is token=" and 9 MiB of a is retried, and the second result is returned', async () => {
      const logger = newLogger();
      const huge = new Error(`token="${'a'.repeat(9 * 1024 * 1024)}`);
      const toolLoop = newToolLoop().mockRejectedValueOnce(huge).mockResolvedValueOnce(OK);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-16');

      expect(result).toBe(OK);
      expect(toolLoop).toHaveBeenCalledTimes(2);
      const [line] = warnLines(logger, REJECTED_LINE);
      expect(line).toMatchObject({ requestId: 'req-log-16', attempt: 1, maxAttempts: 3 });
      const text = line.error as string;
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(text).not.toMatch(/a{20}/);
    });

    test('a retryable failed result whose final message is token=" and 9 MiB of a is retried too, with a bounded line', async () => {
      const logger = newLogger();
      const toolLoop = newToolLoop().mockResolvedValueOnce(failedResult(`token="${'a'.repeat(9 * 1024 * 1024)}`, 503)).mockResolvedValueOnce(OK);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-17');

      expect(result).toBe(OK);
      const [line] = warnLines(logger, FAILED_RESULT_LINE);
      expect(line).toMatchObject({ requestId: 'req-log-17', attempt: 1, maxAttempts: 3, errorStatusCode: 503 });
      expect((line.finalMessage as string).length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(line.finalMessage as string).not.toMatch(/a{20}/);
    });
  });

  describe('Outcome unchanged: the wrapper still throws or returns the last attempt untouched', () => {
    // bounded-ai-text: "The wrapper's outcome is unchanged".
    test('every attempt rejects with a 5000-character message: the last rejection is thrown as it was, with its original text', async () => {
      const logger = newLogger();
      const rejections = [1, 2, 3].map((n) => new Error(`attempt ${n} ${hostileText()}`));
      const toolLoop = newToolLoop().mockRejectedValueOnce(rejections[0]).mockRejectedValueOnce(rejections[1]).mockRejectedValueOnce(rejections[2]);

      const thrown = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-13').catch((error: unknown) => error);

      expect(thrown).toBe(rejections[2]);
      expect((thrown as Error).message).toBe(`attempt 3 ${hostileText()}`);
      expect((thrown as Error).message.length).toBeGreaterThan(TEXT_BOUND);
      expect(toolLoop).toHaveBeenCalledTimes(3);
    });

    test('every attempt fails with a retryable status and a 5000-character message: the last failed result is returned as it was, with its original text', async () => {
      const logger = newLogger();
      const results = [1, 2, 3].map((n) => failedResult(`attempt ${n} ${hostileText()}`, 429));
      const toolLoop = newToolLoop().mockResolvedValueOnce(results[0]).mockResolvedValueOnce(results[1]).mockResolvedValueOnce(results[2]);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-14');

      expect(result).toBe(results[2]);
      expect(result.finalMessage).toBe(`attempt 3 ${hostileText()}`);
      expect(result.errorStatusCode).toBe(429);
      expect(toolLoop).toHaveBeenCalledTimes(3);
    });

    test('a successful result after a retry is returned as it was', async () => {
      const logger = newLogger();
      const success = { finalMessage: hostileText(), iterations: 2, toolCallsExecuted: [] };
      const toolLoop = newToolLoop().mockRejectedValueOnce(new Error(hostileText())).mockResolvedValueOnce(success);

      const result = await toolLoopWithRetry(makeNlpMs(toolLoop), CONFIG, logger, 'req-log-15');

      expect(result).toBe(success);
    });
  });
});
