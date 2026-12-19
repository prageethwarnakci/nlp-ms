/**
 * Unit tests for `waitForIngress` (tests/integration/helpers/ingress-wait.ts): what an integration test waits for after a
 * rollout, before it sends a request that it must not repeat (GitHub #608). For a moment after `rollout status` returns,
 * the ingress may still send requests to the replaced pod. The helper runs here against a real local server.
 */

import { describe, test, expect, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { waitForIngress } from '../../integration/helpers/ingress-wait.js';

let server: Server;

/** A server that answers its n-th request with `answer(n)`; returns its URL, the requests and the closed connections. */
async function serve(answer: (n: number, response: ServerResponse) => void) {
  const requests: IncomingMessage[] = [];
  const closed = { count: 0 };
  server = createServer((request, response) => {
    request.socket.once('close', () => closed.count++);
    answer(requests.push(request) - 1, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, closed };
}

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

describe('waitForIngress', () => {
  test.each<{ answers: number[]; calls: number; when: string }>([
    { answers: [200], calls: 3, when: 'the ingress serves at once' },
    { answers: [504, 0, 200], calls: 5, when: 'it fails first' },
    { answers: [200, 200, 502, 200], calls: 6, when: 'a failure breaks a run of answers' },
  ])('returns after 3 answers in a row when $when', async ({ answers, calls }) => {
    // A status of 0 stands for a connection that is cut with no answer.
    const { baseUrl, requests } = await serve((n, response) => {
      const status = answers[Math.min(n, answers.length - 1)];
      if (status === 0) response.destroy();
      else response.writeHead(status).end();
    });

    await waitForIngress({ target: { baseUrl, host: 'nlp-ms.test' }, intervalMs: 1 });

    expect(requests.map((request) => [request.url, request.headers.host])).toEqual(Array(calls).fill(['/healthz', 'nlp-ms.test']));
  });

  test.each<{ when: string; answer: (n: number, response: ServerResponse) => void }>([
    { when: 'the ingress only refuses', answer: (_, response) => void response.writeHead(504).end() },
    { when: 'a request gets no answer', answer: () => undefined },
    { when: 'the answer comes after the bound', answer: (_, response) => void setTimeout(() => response.end(), 400) },
    {
      when: 'an answer keeps sending and never ends',
      answer: (_, response) => {
        const trickle = setInterval(() => response.write('.'), 20);
        response.on('close', () => clearInterval(trickle));
      },
    },
  ])('fails at its bound, and leaves no request open, when $when', async ({ answer }) => {
    const { baseUrl, requests, closed } = await serve(answer);
    const started = Date.now();

    await expect(waitForIngress({ target: { baseUrl }, maxWaitMs: 150, intervalMs: 10 })).rejects.toThrow(
      'The ingress did not serve /healthz 3 times in a row within 150 ms'
    );

    expect(Date.now() - started).toBeLessThan(2_000);
    await expect.poll(() => closed.count).toBe(requests.length);
  });
});
