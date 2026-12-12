/**
 * Unit tests for the one GitHub Copilot retry rule (GitHub issue #329, OpenSpec change retry-copilot-embedding-403).
 *
 * The chat path (the `copilot` AI provider, vercel-provider.ts) and the embedding path (the `openai` embedding provider at
 * a Copilot base URL, embedding-service.ts) both send Copilot requests through retryCopilotAuthStatuses: a 401 or 403 is
 * sent again, at most 3 attempts in all; any other status ends the retries; a discarded response's body is drained; the
 * last response is returned. isCopilotEndpoint decides which embedding base URLs get the rule.
 *
 * The chat path's own tests (vercel-provider.copilot.createOpenAI.test.ts) still pin the rule through the real
 * copilotFetch, unchanged.
 */

import { describe, expect, test } from 'vitest';
import {
  COPILOT_MAX_ATTEMPTS,
  COPILOT_RETRYABLE_STATUSES,
  isCopilotEndpoint,
  retryCopilotAuthStatuses,
} from '../../../../src/core/providers/copilot-fetch-retry';

/** A send function that answers `statuses` in order (the last one again once they run out), and what it saw. */
function scriptedSend(statuses: number[]) {
  const responses: Response[] = [];
  const send = async (): Promise<Response> => {
    const status = statuses[Math.min(responses.length, statuses.length - 1)];
    const response = new Response(`body ${responses.length + 1}`, { status });
    responses.push(response);
    return response;
  };
  return { send, responses };
}

describe('the Copilot retry rule', () => {
  test('the rule is 401 and 403, 3 attempts in all', () => {
    expect([...COPILOT_RETRYABLE_STATUSES].sort()).toEqual([401, 403]);
    expect(COPILOT_MAX_ATTEMPTS).toBe(3);
  });

  test.each([
    ['403, 403, 200', [403, 403, 200], 3, 200],
    ['403, 200', [403, 200], 2, 200],
    ['401, 200', [401, 200], 2, 200],
    ['401, 403, 200', [401, 403, 200], 3, 200],
  ])('%s: sent until the success, which is returned', async (_name, statuses, sends, status) => {
    const { send, responses } = scriptedSend(statuses);

    const response = await retryCopilotAuthStatuses(send);

    expect(responses).toHaveLength(sends);
    expect(response.status).toBe(status);
    expect(response).toBe(responses[responses.length - 1]);
    // Every discarded response was drained; the returned one was not.
    expect(responses.slice(0, -1).every(r => r.bodyUsed)).toBe(true);
    expect(response.bodyUsed).toBe(false);
  });

  test.each([[403], [401]])('%s on every attempt: sent exactly 3 times, and the last response is returned undrained', async status => {
    const { send, responses } = scriptedSend([status]);

    const response = await retryCopilotAuthStatuses(send);

    expect(responses).toHaveLength(3);
    expect(response).toBe(responses[2]);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('body 3');
  });

  test.each([[200], [400], [404], [429], [500]])('%s: sent once and returned as it is', async status => {
    const { send, responses } = scriptedSend([status, 200]);

    const response = await retryCopilotAuthStatuses(send);

    expect(responses).toHaveLength(1);
    expect(response).toBe(responses[0]);
    expect(response.bodyUsed).toBe(false);
  });

  test('a send that throws is not retried: the error reaches the caller', async () => {
    let sends = 0;
    const failing = async (): Promise<Response> => {
      sends += 1;
      throw new TypeError('fetch failed');
    };

    await expect(retryCopilotAuthStatuses(failing)).rejects.toThrow('fetch failed');
    expect(sends).toBe(1);
  });
});

describe('isCopilotEndpoint', () => {
  test.each([
    'https://api.githubcopilot.com',
    'https://api.githubcopilot.com/',
    'https://api.githubcopilot.com/v1',
    'https://API.GithubCopilot.com',
    'https://api.business.githubcopilot.com',
    'https://api.enterprise.githubcopilot.com',
    'https://api.individual.githubcopilot.com',
    'https://githubcopilot.com',
  ])('%s is a Copilot endpoint', url => {
    expect(isCopilotEndpoint(url)).toBe(true);
  });

  test.each([
    ['native OpenAI', 'https://api.openai.com/v1'],
    ['another OpenAI-compatible endpoint', 'https://llm.example.test/v1'],
    ['a look-alike host', 'https://githubcopilot.com.example.test/v1'],
    ['a host that ends with the name but is not a subdomain', 'https://notgithubcopilot.com'],
    ['the name in the path only', 'https://llm.example.test/api.githubcopilot.com'],
    ['the name as a user name only', 'https://api.githubcopilot.com@llm.example.test/v1'],
    ['an unparsable URL', 'api.githubcopilot.com'],
    ['an empty string', ''],
    ['no URL', undefined],
  ])('%s (%s) is not', (_name, url) => {
    expect(isCopilotEndpoint(url)).toBe(false);
  });
});
