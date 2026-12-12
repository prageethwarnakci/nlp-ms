/**
 * The version tool's unexpected-error path returns a fixed message, never the exception's text (GitHub issue #375).
 *
 * handleVersionTool's top-level catch answered `{ status: 'error', error: <the exception's text> }`. The exception is forced
 * by a logger that throws on the tool's first log line, inside the try and before any diagnostic contacts a dependency, so
 * nothing is contacted. Each diagnostic's own error field (a probe that reports why a dependency is unreachable) is a
 * different path and is not changed here.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';
import { handleVersionTool } from '../../../src/tools/version';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

beforeEach(() => {
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.info).mockReset();
  vi.mocked(logger.info).mockImplementation((message: string) => {
    if (message === 'Processing version tool request with system diagnostics') throw canaryError();
  });
});

describe('an exception inside the version tool', () => {
  test('answers status error with a fixed message naming the requestId', async () => {
    const response = await handleVersionTool({}, logger, 'req-375');

    expect(response.content).toHaveLength(1);
    expect(JSON.parse(response.content[0].text)).toEqual({
      status: 'error',
      error: 'An unexpected error occurred while running the version tool (requestId req-375)',
      timestamp: expect.any(String),
    });
  });

  test('keeps the exception text out of the response, and logs it', async () => {
    const response = await handleVersionTool({}, logger, 'req-375');

    expectNoCanaryIn(response);
    expectCanaryLogged(logger, 'Version tool request failed', { requestId: 'req-375' });
  });
});
