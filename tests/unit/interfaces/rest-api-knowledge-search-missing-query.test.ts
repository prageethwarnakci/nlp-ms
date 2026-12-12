/**
 * GET /api/v1/knowledge without a query names both accepted parameters (GitHub issue #319, item 2).
 *
 * handleKnowledgeSearch reads `q` and, when `q` is missing or empty, its documented alias `query` (cross-agent review CR-006,
 * 2026-07-28). The 400 still said only "Missing or empty required parameter: q". The message now names both; the status and
 * code are unchanged. The text is written out here, not read from the production code.
 */
import { describe, expect, test } from 'vitest';
import { routerAnswer } from './helpers/rest-router-harness';

const MISSING_QUERY = {
  status: 400,
  body: { success: false, error: { code: 'INVALID_REQUEST', message: 'Missing or empty required parameter: q (or its alias, query)' } },
};

describe('a search with no usable q or query answers 400 naming both', () => {
  test.each([
    ['neither parameter', '/api/v1/knowledge'],
    ['an empty q', '/api/v1/knowledge?q='],
    ['a blank q', '/api/v1/knowledge?q=%20%20'],
    ['an empty query', '/api/v1/knowledge?query='],
    ['a blank query', '/api/v1/knowledge?query=%20'],
    ['both empty', '/api/v1/knowledge?q=&query='],
    ['only other parameters', '/api/v1/knowledge?limit=5'],
  ])('%s', async (_label, url) => {
    expect(await routerAnswer('GET', url)).toMatchObject(MISSING_QUERY);
  });
});

describe('a search with q or query gets past this check', () => {
  // Without the plugin system the next step answers its own error; what matters here is that it is not the missing-query 400.
  test.each([
    ['q', '/api/v1/knowledge?q=kubernetes'],
    ['query alone', '/api/v1/knowledge?query=kubernetes'],
    ['an empty q and a query', '/api/v1/knowledge?q=&query=kubernetes'],
  ])('%s', async (_label, url) => {
    const answer = await routerAnswer('GET', url);

    expect(answer.body?.error?.code).not.toBe('INVALID_REQUEST');
    expect(answer.body?.error?.message ?? '').not.toContain('Missing or empty required parameter');
  });
});
