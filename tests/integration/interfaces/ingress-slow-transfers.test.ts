/**
 * Integration Test: what the ingress waits for (GitHub #608, OpenSpec change replace-ingress-nginx)
 *
 * The repository's clusters serve the chart's Ingress through Traefik. Two waits longer than a minute must not end a
 * request: a server that sends nothing for that long before it answers (the chart's proxy-read-timeout annotation, which
 * Traefik translates; its own default is 60 s), and a client that takes that long to send its body (Traefik's
 * entry-point readTimeout, which bounds the whole request and is 60 s unless raised).
 */

import { describe, test, expect } from 'vitest';
import * as http from 'node:http';
import { HttpRestApiClient } from '../helpers/http-client.js';
import { IntegrationTest } from '../helpers/test-base.js';

/** Longer than the 60 s defaults by enough that a controller that keeps either default has cut the request. */
const PAUSE_MS = 70_000;

describe.concurrent('Waits longer than a minute through the ingress (#608)', () => {
  const integrationTest = new IntegrationTest();

  /** POSTs `first`, waits `pauseMs`, sends `second`, through the ingress; resolves with the status and the body. */
  function postInTwoHalves(path: string, first: string, second: string, pauseMs: number): Promise<{ status: number; body: string }> {
    const client = new HttpRestApiClient();
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(first) + Buffer.byteLength(second),
      Authorization: `Bearer ${process.env.NLP_MS_AUTH_TOKEN}`,
    };
    const host = client.getHostHeader();
    if (host) headers.Host = host;

    return new Promise((resolve, reject) => {
      const request = http.request(new URL(path, client.getBaseUrl()), { method: 'POST', headers, agent: false }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => {
          clearTimeout(pause);
          resolve({ status: response.statusCode ?? 0, body });
        });
      });
      request.on('error', (error) => {
        clearTimeout(pause);
        reject(error);
      });
      request.write(first);
      const pause = setTimeout(() => request.end(second), pauseMs);
    });
  }

  // The server answers only once it has the whole body: a body that is not valid JSON gets its own 400.
  test('a request body that takes 70 seconds to arrive reaches the server, which answers it', async () => {
    const started = Date.now();
    const response = await postInTwoHalves('/api/v1/slow-upload-probe', '{not ', 'json', PAUSE_MS);

    expect({ status: response.status, body: JSON.parse(response.body), waited: Date.now() - started >= PAUSE_MS }).toMatchObject({
      status: 400,
      body: { success: false, error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' } },
      waited: true,
    });
  }, 240_000);

  // The IC-MS stub is silent for the time its id names, and the server's proxy route waits for it.
  test('a reply that starts after 70 seconds of silence reaches the client', async () => {
    const response = await integrationTest.httpClient.get(`/intentManagement/v5/intent/slow-reply-${PAUSE_MS}`);

    expect(response).toMatchObject({ success: true, data: { delayedMs: PAUSE_MS } });
  }, 240_000);
});
