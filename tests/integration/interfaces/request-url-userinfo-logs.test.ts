/**
 * Integration Test: user info in a request-target sent through the ingress stays out of the server's log (GitHub issues
 * #368 and #608)
 *
 * The server logs a request's URL in a warning when its body is not valid JSON. Measured through the Traefik of the
 * repository's clusters:
 * - an absolute-form target with user info, `http://user:secret@host/path`, reaches the server as `/path`;
 * - `//user:secret@host/path`, `/\user:secret@host/path` and their variants reach the server with one leading `/` and
 *   everything after it as path text, the literal `@` included.
 * So the server records a path that holds a literal `@` as `<unparseable>`, and no line of the server pod's log holds
 * the user info or the query.
 *
 * Every secret is unique to the run. The log lines, the debug lines and the trace spans of each form are covered against
 * a real server in tests/unit/interfaces/request-url-userinfo-logging-http.test.ts.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

const INGRESS_HOST = 'nlp-ms.127.0.0.1.nip.io';
const NOT_JSON = '{not json';
const WARNING = 'Request body is not valid JSON';
const REFUSED = { success: false, error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' } };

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

  /** The `url` of the warnings for a body that is not JSON since `since`, once at least `count` of them match `url`. */
  async function warningUrls(since: string, url: string, count: number): Promise<string[]> {
    let warnings: string[] = [];
    // A warning may reach the pod's log a moment after its answer.
    for (let attempt = 0; attempt < 10 && warnings.length < count; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
      warnings = (await serverLogLines(since, WARNING))
        .map((line) => line.slice(line.indexOf('{')))
        .filter((data) => data === `{"url":"${url}"}`);
    }
    return warnings;
  }

  function runSecrets() {
    const runId = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    return { since: new Date(Date.now() - 1_000).toISOString(), secret: `USERINFO${runId}CANARY`, query: `QUERY${runId}CANARY`, runId };
  }

  test('an absolute-form target reaches the server on its path alone', async () => {
    const { since, secret, query, runId } = runSecrets();
    const path = `/api/v1/userinfo-probe-${runId}`;

    const response = await integrationTest.httpClient.postRaw(`http://user:${secret}@${INGRESS_HOST}${path}?token=${query}`, NOT_JSON);

    expect(response).toMatchObject(REFUSED);
    expect({ warnings: await warningUrls(since, `${path}?<redacted>`, 1) }).toMatchObject({
      warnings: [`{"url":"${path}?<redacted>"}`],
    });
    expect({ linesWithUserInfo: await serverLogLines(since, secret), linesWithQuery: await serverLogLines(since, query) }).toMatchObject({
      linesWithUserInfo: [],
      linesWithQuery: [],
    });
  });

  test('the forms that arrive as path text are logged as <unparseable>, and the server log holds neither user info nor query', async () => {
    const { since, secret, query } = runSecrets();
    const host = `${INGRESS_HOST}/path`;
    const targets = [
      `//user:${secret}@${host}`,
      `//${secret}@${host}`,
      `/\\user:${secret}@${host}`,
      `/\\${secret}@${host}`,
      `//user%3A${secret}@${host}`,
      `//user:${secret}/${secret}@${host}`,
      `//api/${secret}@${host}`,
    ];

    for (const target of targets) {
      expect(await integrationTest.httpClient.postRaw(`${target}?token=${query}`, NOT_JSON)).toMatchObject(REFUSED);
    }

    // Other runs of these forms would log the same line, so at least one per target is what is asked for.
    const warnings = await warningUrls(since, '<unparseable>', targets.length);
    expect({ warnings: warnings.length >= targets.length }).toMatchObject({ warnings: true });
    expect({ linesWithUserInfo: await serverLogLines(since, secret), linesWithQuery: await serverLogLines(since, query) }).toMatchObject({
      linesWithUserInfo: [],
      linesWithQuery: [],
    });
  });
});
