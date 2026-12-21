/**
 * Unit Test: how helpers/ai-stub.ts runs its admin calls (`kubectl exec ... node -e`, design D5).
 *
 * tests/integration/tools/ai-stub-resolve-intent.test.ts runs its cases concurrently, and every scripted request costs three
 * admin calls. While each call ran through execSync it blocked the vitest worker, so every other case waited for it too:
 * each case was charged for all the others' calls against its own timeout, and on a slow runner three cases passed 300 s.
 * Two things made a call dear: blocking, and the in-pod program's `fetch`, whose first use costs most of the call's CPU in a
 * pod limited to half a core. So the calls must not block, only a few may run in the pod at once (each is a node process in a
 * 512 MiB pod), and the program must not use `fetch`.
 *
 * The `kubectl` here is a fake, first on PATH: it notes how many of it run at once and runs the in-pod program with this
 * machine's node against a local HTTP server that stands for the stub. No cluster is touched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { IntegrationTest } from '../../integration/helpers/test-base';
import { clearAiScript, getAiCalls, scriptAi } from '../../integration/helpers/ai-stub';
import { createSuiteDir, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'ai-stub-helper-transport-test');
// The most admin calls the helper may have running in the stub pod at once.
const MOST_AT_ONCE = 4;

// The preload of the in-pod program: it stands for the pod. The program calls the stub on 127.0.0.1:3002, which is sent to
// the local server; `fetch` is refused, since loading it is most of a call's CPU.
const POD_PRELOAD = `
const http = require('http');
const request = http.request;
http.request = (url, ...rest) => request(String(url).replace(':3002/', ':' + process.env.STUB_PORT + '/'), ...rest);
globalThis.fetch = () => { throw new Error('the in-pod program must use node:http, not fetch'); };
`;

// The fake kubectl. It records its words, counts the fakes running beside it, waits until HOLD_UNTIL of them are running
// (to prove that calls overlap), stays STAY_SECONDS, then runs the program it was given: its last argument, after `-e`.
const FAKE_KUBECTL = `#!/usr/bin/env bash
printf '%s\\n' "\${*:1:\${#}-1}" >> "$CALLS_DIR/words.log"
touch "$CALLS_DIR/running/$$"
running() { ls "$CALLS_DIR/running" | wc -l; }
for ((i = 0; i < 100; i++)); do
  [ "$(running)" -ge "$HOLD_UNTIL" ] && break
  [ -e "$CALLS_DIR/met" ] && break
  sleep 0.05
done
if [ "$(running)" -lt "$HOLD_UNTIL" ] && [ ! -e "$CALLS_DIR/met" ]; then
  rm "$CALLS_DIR/running/$$"
  echo '{"ok":false,"error":"no other call was running beside this one"}'
  exit 0
fi
touch "$CALLS_DIR/met"
running >> "$CALLS_DIR/at-once.log"
sleep "$STAY_SECONDS"
rm "$CALLS_DIR/running/$$"
exec node --require "$CALLS_DIR/pod-preload.cjs" -e "\${!#}"
`;

interface SeenRequest {
  method: string;
  url: string;
  body: string;
}

type Answer = (request: SeenRequest, response: http.ServerResponse) => void;

const ok: Answer = (_request, response) => response.end('{"ok":true,"calls":[]}');

let seen: SeenRequest[] = [];
let answer: Answer = ok;
let server: http.Server;
let suiteDir = '';
let callsDir = '';
let integrationTest: IntegrationTest;

const ENV_NAMES = ['PATH', 'KUBECONFIG', 'CALLS_DIR', 'STUB_PORT', 'HOLD_UNTIL', 'STAY_SECONDS'];
const SAVED_ENV = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record = { method: request.method ?? '', url: request.url ?? '', body: Buffer.concat(chunks).toString('utf8') };
      seen.push(record);
      answer(record, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  writeExecutable(path.join(suiteDir, 'bin', 'kubectl'), FAKE_KUBECTL);
  // Parses and points nowhere: only the constructor of IntegrationTest reads it.
  const kubeconfigFile = path.join(suiteDir, 'kubeconfig.yaml');
  fs.writeFileSync(
    kubeconfigFile,
    [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      '  - { name: fake, cluster: { server: "http://127.0.0.1:1" } }',
      'users:',
      '  - { name: fake, user: {} }',
      'contexts:',
      '  - { name: fake, context: { cluster: fake, user: fake } }',
      'current-context: fake',
      '',
    ].join('\n')
  );

  process.env.PATH = `${path.join(suiteDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.KUBECONFIG = kubeconfigFile;
  process.env.STUB_PORT = String((server.address() as AddressInfo).port);
  integrationTest = new IntegrationTest();
});

afterAll(async () => {
  for (const name of ENV_NAMES) {
    const saved = SAVED_ENV[name];
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeSuiteDir(suiteDir, BASE_DIR);
});

beforeEach(() => {
  seen = [];
  answer = ok;
  callsDir = fs.mkdtempSync(path.join(suiteDir, 'calls-'));
  fs.mkdirSync(path.join(callsDir, 'running'));
  fs.writeFileSync(path.join(callsDir, 'pod-preload.cjs'), POD_PRELOAD);
  process.env.CALLS_DIR = callsDir;
  process.env.HOLD_UNTIL = '1';
  process.env.STAY_SECONDS = '0';
});

const logged = (file: string): string[] => fs.readFileSync(path.join(callsDir, file), 'utf8').trim().split('\n');

describe('helpers/ai-stub.ts runs its admin calls', () => {
  test('register, read and clear are one kubectl exec each, and the in-pod program sends the request', async () => {
    await scriptAi(integrationTest, { id: 'a.1', match: `an "intent" with $HOME and 'quotes'`, json: { resolved: true } });
    await getAiCalls(integrationTest, 'a.1');
    await clearAiScript(integrationTest, 'a.1');

    expect(seen).toEqual([
      {
        method: 'PUT',
        url: '/__admin/scripts/a.1',
        body: JSON.stringify({ match: `an "intent" with $HOME and 'quotes'`, json: { resolved: true } }),
      },
      { method: 'GET', url: '/__admin/calls?scriptId=a.1', body: '' },
      { method: 'DELETE', url: '/__admin/scripts/a.1', body: '' },
    ]);
    expect(logged('words.log')).toEqual(
      Array(3).fill(
        `--kubeconfig=${process.env.KUBECONFIG} exec -n stub-services deploy/stub-ai-provider -- node -e`
      )
    );
  });

  test('a call does not block the worker: a second one starts while the first is still running', async () => {
    // Neither fake goes on until both are running, so a helper that waits for one call before the next could start gets
    // a refusal from the first.
    process.env.HOLD_UNTIL = '2';

    await expect(
      Promise.all([clearAiScript(integrationTest, 'first'), clearAiScript(integrationTest, 'second')])
    ).resolves.toHaveLength(2);
  });

  test(`no more than ${MOST_AT_ONCE} calls run in the pod at once, and every one of them is made`, { timeout: 60_000 }, async () => {
    process.env.STAY_SECONDS = '0.3';
    const ids = Array.from({ length: 3 * MOST_AT_ONCE }, (_, index) => `many-${index}`);

    await Promise.all(ids.map((id) => clearAiScript(integrationTest, id)));

    expect(seen).toHaveLength(ids.length);
    const most = Math.max(...logged('at-once.log').map(Number));
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(MOST_AT_ONCE);
  });

  test('a call that fails gives its place to the next one', { timeout: 60_000 }, async () => {
    answer = (_request, response) => response.end('{"ok":false,"error":"refused"}');
    const failures = await Promise.allSettled(
      Array.from({ length: MOST_AT_ONCE + 1 }, (_, index) => clearAiScript(integrationTest, `failing-${index}`))
    );
    answer = ok;

    expect(failures.map((each) => each.status)).toEqual(Array(MOST_AT_ONCE + 1).fill('rejected'));
    await expect(clearAiScript(integrationTest, 'next')).resolves.toBeUndefined();
  });

  test.each<[string, Answer, string]>([
    ['the stub refuses', (_request, response) => response.end('{"ok":false,"error":"match is required"}'), 'the stub reported failure: match is required'],
    ['the answer is not JSON', (_request, response) => response.end('oops'), 'did not answer with JSON'],
    ['the answer is empty', (_request, response) => response.end(''), 'kubectl exec produced no output'],
    ['the connection is cut', (_request, response) => response.destroy(), 'the stub reported failure: admin request failed: '],
  ])('rejects, naming the script, when %s', async (_name, respond, expected) => {
    answer = respond;

    await expect(clearAiScript(integrationTest, 'refused')).rejects.toThrow(
      new RegExp(`cannot clear script "refused": .*${expected}`)
    );
  });

  test('gives up after 10 s when the stub does not answer', { timeout: 30_000 }, async () => {
    answer = () => {};

    await expect(clearAiScript(integrationTest, 'silent')).rejects.toThrow(
      /cannot clear script "silent": the stub reported failure: admin call timed out after 10000 ms/
    );
  });
});
