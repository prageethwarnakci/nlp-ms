/**
 * resolveIntent's unexpected-error path returns a fixed message, never the exception's text (GitHub issue #375).
 *
 * The top-level catch of handleResolveIntentTool answered `Unexpected error: <the exception's text>` with INTERNAL_ERROR /
 * UNEXPECTED_ERROR / 500. The issue names a catalogue-load failure as the example, and that is the failure forced here: the
 * operation catalogue points at a file that does not exist, so the first catalogue read throws ENOENT with the file's path.
 * The code, reason and httpStatus stay as they were; the message is fixed and names the requestId; the path reaches the
 * server log only, and neither the response nor the audit row (readable at GET /api/v1/nlp/audit/resolutions).
 */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import type { Logger } from '../../../src/core/error-handling';
import { auditResolution } from '../../../src/db/audit-repository.js';
import { handleResolveIntentTool, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { resetOperationCatalogue } from '../../../src/tools/operation-catalogue.js';
import { INTERNAL_DETAIL, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';
import { installKb } from './helpers/reasoning-summary-harness.js';

const MISSING_CATALOGUE = path.join(process.cwd(), 'tmp', `missing-${INTERNAL_DETAIL}`, 'intent-operations.openapi.yaml');
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

let savedCatalogue: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
  savedCatalogue = process.env.INTENT_OPERATION_CATALOGUE;
  process.env.INTENT_OPERATION_CATALOGUE = MISSING_CATALOGUE;
  resetOperationCatalogue();
});

afterEach(() => {
  if (savedCatalogue === undefined) delete process.env.INTENT_OPERATION_CATALOGUE;
  else process.env.INTENT_OPERATION_CATALOGUE = savedCatalogue;
  resetOperationCatalogue();
});

describe('a catalogue that cannot be loaded', () => {
  test('answers INTERNAL_ERROR / UNEXPECTED_ERROR / 500 with a fixed message naming the requestId', async () => {
    const response = await handleResolveIntentTool({ intent: 'create a surgical slice in Sydney' }, null, logger, 'req-375');
    const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

    expect(result).toEqual({
      resolved: false,
      requestId: 'req-375',
      errors: [
        {
          code: 'INTERNAL_ERROR',
          reason: 'UNEXPECTED_ERROR',
          message: 'An unexpected error occurred while resolving the intent (requestId req-375)',
          httpStatus: 500,
        },
      ],
    });
    expect(response.structuredContent).toEqual(result);
  });

  test('keeps the exception text out of the response and the audit row, and logs it', async () => {
    const response = await handleResolveIntentTool({ intent: 'create a surgical slice in Sydney' }, null, logger, 'req-375');

    expectNoCanaryIn(response);
    expect(JSON.stringify(response)).not.toContain('ENOENT');
    expect(auditResolution).toHaveBeenCalledTimes(1);
    expectNoCanaryIn(vi.mocked(auditResolution).mock.calls);
    expectCanaryLogged(logger, 'Intent resolution failed', { requestId: 'req-375' });
  });
});
