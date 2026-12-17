/**
 * Integration Test: user info in a request-target sent through the ingress stays out of the server's log (GitHub issue
 * #368)
 *
 * The server logs a request's URL in a warning when its body is not valid JSON. Before #368 that line kept the user info
 * of a request-target such as `http://user:secret@host/path`. Measured through this ingress-nginx:
 * - an absolute-form target with user info is refused by nginx with its own 400 page, and never reaches the server;
 * - a scheme-relative `//user:secret@host/path` and `/\user:secret@host/path` are passed on unchanged, and the server
 *   serves them on `/path`: its URL parser reads `user:secret` as user info. These two are the forms with user info that
 *   reach the server through the ingress.
 * The server's warning for each holds only the router's path and the query placeholder, and no line of the server pod's
 * log holds the user info or the query.
 *
 * The path is unique to the run, so this file's lines are told apart from any other test's. Every form, the debug lines
 * and the trace span are covered against a real server in tests/unit/interfaces/request-url-userinfo-logging-http.test.ts.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

const INGRESS_HOST = 'nlp-ms.127.0.0.1.nip.io';
const NOT_JSON = '{not json';

describe.concurrent('User info in a request-target through the ingress (#368)', () => {
  const integrationTest = new IntegrationTest();

  /** The server pods' log lines since `since` that mention `needle`. */
  async function serverLogLines(since: string, needle: string): Promise<string[]> {
    // Strict, so that a failed read cannot pass as "no line mentions it". The server pods only (as malformed-request-target.test.ts
    // selects them): the chart's CronJob and Job pods carry app.kubernetes.io/name=nlp-ms too, and `kubectl logs` of a pod whose
    // container cannot be read yet is an error, which a strict read must not trip over.
    const output = await integrationTest.kubectlStrict(
      `logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server --tail=-1 --since-time=${since}`
    );
    return output.split('\n').filter((line) => line.includes(needle));
  }

  test('the forms nginx passes on are served on their path, and the server log holds neither user info nor query', async () => {
    const since = new Date(Date.now() - 1_000).toISOString();
    const runId = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    const secret = `USERINFO${runId}CANARY`;
    const query = `QUERY${runId}CANARY`;
    const path = `/api/v1/userinfo-probe-${runId}`;

    const absoluteForm = await integrationTest.httpClient.postRaw(`http://user:${secret}@${INGRESS_HOST}${path}?token=${query}`, NOT_JSON);
    expect(absoluteForm).toMatchObject({
      success: false,
      error: { code: 'INVALID_JSON', message: expect.stringContaining('<center>nginx</center>') },
    });

    for (const target of [`//user:${secret}@${INGRESS_HOST}${path}?token=${query}`, `/\\user:${secret}@${INGRESS_HOST}${path}?token=${query}`]) {
      const response = await integrationTest.httpClient.postRaw(target, NOT_JSON);
      expect(response).toMatchObject({
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' },
      });
    }

    // The two warnings may reach the pod's log a moment after the answers.
    let warnings: string[] = [];
    for (let attempt = 0; attempt < 10 && warnings.length < 2; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
      warnings = (await serverLogLines(since, path)).filter((line) => line.includes('Request body is not valid JSON'));
    }
    expect({ warnings: warnings.map((line) => line.slice(line.indexOf('{'))) }).toMatchObject({
      warnings: [`{"url":"${path}?<redacted>"}`, `{"url":"${path}?<redacted>"}`],
    });

    expect({ linesWithUserInfo: await serverLogLines(since, secret), linesWithQuery: await serverLogLines(since, query) }).toMatchObject({
      linesWithUserInfo: [],
      linesWithQuery: [],
    });
  });
});
