/**
 * Integration Test: the size limit of the body of the agentic-tools plugin's POST /execute (GitHub #643)
 *
 * OpenSpec change limit-plugin-execute-body, capability plugin-execute-body-limit. The plugin buffered the whole body
 * of POST /execute, however large, so one caller with a valid token could exhaust its pod's memory. It now answers 413
 * with `Connection: close` to a body over AGENTIC_TOOLS_MAX_BODY_BYTES, which the chart sets: 65,011,712 bytes with the
 * default values, above the largest call the server makes.
 *
 * Every call is made from the plugin's own pod (helpers/plugin-pod.ts), which reads the tokens there; none is read into
 * this process.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  kubectl,
  NAMESPACE,
  PLUGIN_DEPLOYMENT,
  runScriptInPluginPod,
} from '../helpers/plugin-pod.js';

/** 6 × 10,485,760 + 2 × 1,048,576: the limit with the default knowledge.validation.maxContentLength. */
const LIMIT = 65_011_712;
const MAX_CONTENT_CHARACTERS = 10_485_760;

const REFUSED = {
  status: 413,
  connection: 'close',
  body: `{"error":"Request body exceeds the limit of ${LIMIT} bytes"}`,
};

interface Answer {
  status: number;
  connection?: string;
  body: string;
  /** Body bytes the script had handed to the socket when the answer arrived. */
  written: number;
}

/**
 * In the plugin pod: POST /execute with `token`, and answer with what came back. `declared` sends the head with that
 * Content-Length and no body at all. Without it the body is chunked and the request is never ended: exactly the limit in
 * one write and, half a second after that is flushed, one byte more. `written` counts the body bytes the script has handed to
 * the socket, so it is `LIMIT + 1` when the answer arrives after the extra byte was handed over. The half second is a guard,
 * not a proof: a plugin that refused at or below the limit has answered by then, the extra byte is not written and the case
 * fails on `written`, but the client cannot see which byte the plugin acted on. Where the plugin draws the line is pinned by
 * the Deployment's value above and by the limit named in the body of the 413.
 *
 * The first write is ONE write, made before the request has a socket, and nothing is written once the plugin can have
 * answered. Written in pieces from JavaScript until the plugin answered, a piece written after the plugin had answered and
 * closed failed at once with EPIPE, and Node reports that before it reads the answer: the script then died with nothing
 * printed in about 1 call of 30 (GitHub #753). One queued write is sent by libuv, which reads what has arrived before it
 * reports a write that failed; tests/integration/helpers/http-client.ts sends a body in one write for the same reason (#349).
 */
const EXCHANGE = `
  const http = require('node:http');
  const exchange = (token, declared) => new Promise((resolve, reject) => {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    if (declared !== undefined) headers['Content-Length'] = String(declared);
    let written = 0;
    let answered = false;
    const request = http.request(PLUGIN, { method: 'POST', headers, timeout: 60000 }, (response) => {
      answered = true;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => {
        resolve({ status: response.statusCode, connection: response.headers.connection, body, written });
        request.destroy();
      });
    });
    request.on('timeout', () => request.destroy(new Error('no answer in 60 s')));
    // The plugin closes the connection after its answer, so a write that is still under way may fail.
    request.on('error', (error) => { if (!answered) reject(error); });
    if (declared !== undefined) { request.flushHeaders(); return; }
    request.write(Buffer.alloc(${LIMIT}, 'a'), (error) => {
      if (error) return;
      written = ${LIMIT};
      // The body is exactly the limit, so an answer now is an early refusal: give it time to arrive before the byte over.
      setTimeout(() => {
        if (answered || request.destroyed) return;
        written += 1;
        request.write('a');
      }, 500);
    });
  });
`;

describe.concurrent('the plugin POST /execute body limit (#643)', () => {
  const integrationTest = new IntegrationTest();

  // One at a time: the script and the plugin share the pod's memory limit, and each call holds tens of megabytes.
  describe.sequential('calls from the plugin pod', () => {
    test('the chart gives the plugin the limit', () => {
      const value = kubectl(
        `get deployment/${PLUGIN_DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].env[?(@.name=="AGENTIC_TOOLS_MAX_BODY_BYTES")].value}'`
      ).trim();

      expect({ value }).toMatchObject({ value: String(LIMIT) });
    });

    test('refuses a declared length one byte over, with either token, before any of the body is sent', async () => {
      const answers = await runScriptInPluginPod<{
        server: Answer;
        worker: Answer;
      }>(
        integrationTest,
        `${EXCHANGE}
       process.stdout.write(JSON.stringify({
         server: await exchange(SERVER_TOKEN, ${LIMIT + 1}),
         worker: await exchange(WORKER_TOKEN, ${LIMIT + 1}),
       }));`,
        'declared length over the limit',
        { tokens: ['server', 'worker'] }
      );

      expect(answers).toMatchObject({
        server: { ...REFUSED, written: 0 },
        worker: { ...REFUSED, written: 0 },
      });
    }, 120000);

    test.each(['server', 'worker'] as const)(
      'refuses a chunked body once it crosses the limit, %s token',
      async kind => {
        const answer = await runScriptInPluginPod<Answer>(
          integrationTest,
          `${EXCHANGE}
         process.stdout.write(JSON.stringify(await exchange(${kind === 'server' ? 'SERVER_TOKEN' : 'WORKER_TOKEN'})));`,
          'chunked body over the limit',
          { tokens: [kind] }
        );

        expect(answer).toMatchObject(REFUSED);
        // The script had handed the plugin the limit and one byte more before the answer arrived (see EXCHANGE).
        expect(answer.written).toBe(LIMIT + 1);
      },
      180000
    );

    test('still chunks a document at the content limit, sent with the worker token as the ingest sends it', async () => {
      const answer = await runScriptInPluginPod<{
        status: number;
        success: boolean;
        chunks: number;
      }>(
        integrationTest,
        `const paragraph = 'A paragraph of a runbook about restarting the dispatch service safely.\\n\\n';
       const content = paragraph.repeat(Math.ceil(${MAX_CONTENT_CHARACTERS} / paragraph.length)).slice(0, ${MAX_CONTENT_CHARACTERS});
       const response = await fetch(PLUGIN, {
         method: 'POST',
         headers: { Authorization: 'Bearer ' + WORKER_TOKEN, 'Content-Type': 'application/json' },
         body: JSON.stringify({ hook: 'invoke', payload: { tool: 'knowledge_chunk', args: { content, uri: 'https://example.com/body-limit-643.md', version: 1 } } }),
       });
       const json = await response.json();
       process.stdout.write(JSON.stringify({ status: response.status, success: json.result?.success, chunks: json.result?.data?.totalChunks }));`,
        'a document at the content limit',
        { tokens: ['worker'] }
      );

      expect(answer).toMatchObject({ status: 200, success: true });
      expect(answer.chunks).toBeGreaterThan(10000);
    }, 180000);

    test('serves the next call after refusing one', async () => {
      const answer = await runScriptInPluginPod<{ status: number }>(
        integrationTest,
        `const response = await fetch(PLUGIN, {
         method: 'POST',
         headers: { Authorization: 'Bearer ' + SERVER_TOKEN, 'Content-Type': 'application/json' },
         body: JSON.stringify({ hook: 'describe' }),
       });
       process.stdout.write(JSON.stringify({ status: response.status }));`,
        'describe after a refusal'
      );

      expect(answer).toMatchObject({ status: 200 });
    }, 120000);
  });
});
