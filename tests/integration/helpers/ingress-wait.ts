/**
 * Waits until the ingress serves the server again after a rollout.
 *
 * `kubectl rollout status` returns while the ingress may still send requests to the replaced pod. Traefik applies the new
 * endpoints within 100 ms on this repository's clusters (scripts/traefik-values.yaml), and a request that meets the old
 * pod in that time gets 502 or 504. Call this before a request that must not be repeated, such as an ingest.
 */

import * as http from 'node:http';
import { HttpRestApiClient } from './http-client.js';

/** The answers in a row that count as served: they span a second at the default interval. */
const IN_A_ROW = 3;
/** The longest one probe waits. The ingress itself answers 504 only after 15 s. */
const PROBE_TIMEOUT_MS = 5_000;

interface Target {
  baseUrl: string;
  host?: string;
}

export interface IngressWaitOptions {
  maxWaitMs?: number;
  intervalMs?: number;
  /** Where to probe; the ingress that the tests' HTTP client uses, unless given. */
  target?: Target;
}

function testIngress(): Target {
  const client = new HttpRestApiClient();
  return { baseUrl: client.getBaseUrl(), host: client.getHostHeader() };
}

/**
 * Whether GET /healthz gets a whole 200 within `timeoutMs`. The request is destroyed at that time, whatever it has
 * received: a socket timeout, which measures silence only, would let an answer that keeps sending run on.
 */
function healthy({ baseUrl, host }: Target, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const options = { headers: host ? { Host: host } : {}, agent: false, signal: AbortSignal.timeout(timeoutMs) };
    const request = http.get(new URL('/healthz', baseUrl), options, (response) => {
      response.on('error', () => resolve(false));
      response.on('close', () => resolve(response.complete && response.statusCode === 200));
      response.resume();
    });
    request.on('error', () => resolve(false));
  });
}

export async function waitForIngress({ maxWaitMs = 90_000, intervalMs = 500, target = testIngress() }: IngressWaitOptions = {}): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  let served = 0;
  for (let left = maxWaitMs; left > 0; left = deadline - Date.now()) {
    served = (await healthy(target, Math.min(left, PROBE_TIMEOUT_MS))) ? served + 1 : 0;
    if (served === IN_A_ROW && Date.now() <= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(intervalMs, deadline - Date.now()))));
  }
  throw new Error(`The ingress did not serve /healthz ${IN_A_ROW} times in a row within ${maxWaitMs} ms`);
}
