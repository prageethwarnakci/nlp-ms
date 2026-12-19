/**
 * Integration Test: `npm run test:integration:server` runs an nlp-ms that dispatches (GitHub issue #349 item 1)
 *
 * The script, tests/integration/infrastructure/start-local-server.sh, starts the built server (dist/) on the host, on
 * port 3456 or NLP_MS_LOCAL_PORT, against the test cluster. Before #349 it set no IC_MS_BASE_URL, ID_MS_BASE_URL or DISPATCH_TOKEN_SECRET,
 * so every dispatch through it was refused, and it died at startup in a fresh checkout (no ./tmp/sessions).
 *
 * This file runs the documented local setup for real: the IC-MS and ID-MS stubs the test cluster deploys
 * (stub-ic-ms-server.js, stub-id-ms-server.js), and the server through the script, all on free ports, with
 * DISPATCH_TOKEN_SECRET and IC_MS_BEARER_TOKEN in its environment. It resolves a read and dispatches the result as
 * received, and checks that the stub got the request, with the bearer token. The server is given no AI provider, so
 * the resolution is the deterministic one and the test needs no AI call. tests/unit/ci/integration-server-script.test.ts
 * pins the script's environment handling in detail.
 *
 * The same server shows the default of the /intentManagement/v5 proxy (GitHub issue #805): it is started with no
 * IMS_PROXY_WRITES_ENABLED, so it refuses every write and the stubs receive none, while the proxy GETs still answer. The
 * cluster the runner deploys turns writes on, so the files that write through the proxy cover that side.
 *
 * Runs in BATCH_INFRA, and in CI's `infrastructure` job (its filter matches this directory). Needs `npm run build`
 * (the runner builds unless --skip-build). Its server takes a free port (NLP_MS_LOCAL_PORT), so it runs beside a
 * local server a developer has on 3456 (#349 review CR-003).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { HttpRestApiClient } from '../helpers/http-client.js';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = path.join(__dirname, 'start-local-server.sh');
const BEARER = 'local-dispatch-test-bearer';
/** The server's own token (GitHub #806): with none, and no NLP_MS_AUTH_DISABLED=true, the script starts no server. */
const AUTH_TOKEN = 'local-dispatch-test-auth-token';
const AUTHORIZATION = { Authorization: `Bearer ${AUTH_TOKEN}` };
const STARTUP_TIMEOUT_MS = 30_000;

/** `count` distinct free TCP ports: every probe is held open until all have a port, so none is handed out twice. */
async function freePorts(count: number): Promise<number[]> {
  const probes = Array.from({ length: count }, () => net.createServer().listen(0, '127.0.0.1'));
  await Promise.all(probes.map((probe) => once(probe, 'listening')));
  const ports = probes.map((probe) => (probe.address() as net.AddressInfo).port);
  await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));
  return ports;
}

/** Whether something listens on `port`. */
function inUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** A child process whose output is kept, so a test can read it and a failure can show it. */
interface Started {
  child: ChildProcess;
  output: () => string;
  /** Settles when the process has exited, however it ended. */
  exited: Promise<unknown>;
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv): Started {
  const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk) => (output += chunk));
  child.stderr?.on('data', (chunk) => (output += chunk));
  return { child, output: () => output, exited: once(child, 'exit') };
}

/** Wait until `ready()` holds, failing early if the process exits, or after STARTUP_TIMEOUT_MS. */
async function waitFor(name: string, started: Started, ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (!(await ready())) {
    if (started.child.exitCode !== null) throw new Error(`${name} exited (${started.child.exitCode}) before it was ready:\n${started.output()}`);
    if (Date.now() > deadline) throw new Error(`${name} was not ready within ${STARTUP_TIMEOUT_MS} ms:\n${started.output()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function stop(started: Started | undefined): Promise<void> {
  if (!started) return;
  started.child.kill('SIGTERM');
  await started.exited;
}

/** Only what the local setup needs: no AI provider, no cluster credentials from the runner's own environment. */
function baseEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME };
}

describe.concurrent('npm run test:integration:server dispatches to the local stubs (#349)', () => {
  let icMs: Started | undefined;
  let idMs: Started | undefined;
  let server: Started | undefined;
  let icMsPort: number;
  let idMsPort: number;
  let serverPort: number;
  let client: HttpRestApiClient;

  beforeAll(async () => {
    if (!fs.existsSync(path.join(REPO_ROOT, 'dist/mcp/server.js'))) {
      throw new Error('dist/mcp/server.js is missing: run `npm run build` (the integration runner builds unless --skip-build)');
    }
    [icMsPort, idMsPort, serverPort] = await freePorts(3);
    client = new HttpRestApiClient({ baseUrl: `http://localhost:${serverPort}`, timeout: 60_000, headers: AUTHORIZATION });
    icMs = start('node', ['tests/integration/infrastructure/stub-ic-ms-server.js'], { ...baseEnv(), PORT: String(icMsPort) });
    idMs = start('node', ['tests/integration/infrastructure/stub-id-ms-server.js'], { ...baseEnv(), ID_MS_SERVER_PORT: String(idMsPort) });
    await waitFor('the IC-MS stub', icMs, () => icMs!.output().includes(`listening on port ${icMsPort}`));
    await waitFor('the ID-MS stub', idMs, () => idMs!.output().includes(`listening on port ${idMsPort}`));

    server = start('bash', [SCRIPT], {
      ...baseEnv(),
      DISPATCH_TOKEN_SECRET: randomBytes(32).toString('hex'),
      IC_MS_BEARER_TOKEN: BEARER,
      NLP_MS_AUTH_TOKEN: AUTH_TOKEN,
      IC_MS_BASE_URL: `http://localhost:${icMsPort}`,
      ID_MS_BASE_URL: `http://localhost:${idMsPort}`,
      NLP_MS_LOCAL_PORT: String(serverPort),
    });
    await waitFor('the local server', server, () => inUse(serverPort));
  }, 90_000);

  afterAll(async () => {
    await Promise.all([stop(server), stop(icMs), stop(idMs)]);
  });

  test('the script reports where it dispatches', () => {
    expect(server!.output()).toContain(
      `test:integration:server: dispatching to IC-MS at http://localhost:${icMsPort} and ID-MS at http://localhost:${idMsPort}`
    );
  });

  test('the local server refuses a request without its token', async () => {
    expect(await new HttpRestApiClient({ baseUrl: `http://localhost:${serverPort}` }).get('/api/v1/tools')).toMatchObject({
      success: false,
      error: { code: 'UNAUTHORIZED' },
    });
  });

  test('a read resolved through the local server is dispatched to the IC-MS stub, with the bearer token', async () => {
    const resolved = await client.post('/api/v1/nlp/resolutions', { intent: 'list intents' });

    expect(resolved).toMatchObject({
      success: true,
      data: {
        result: {
          operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read' },
          dispatch: { ready: true, verdict: expect.stringMatching(/^v\d+\./) },
        },
      },
    });

    const dispatched = await client.post('/api/v1/nlp/dispatches', { resolveResult: resolved.data.result });

    expect(dispatched).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'listIntents',
          request: { method: 'GET', path: '/intentManagement/v5/intent' },
          response: { status: 200, body: [] },
        },
      },
    });
    expect(icMs!.output()).toContain('[stub] GET /intentManagement/v5/intent auth=yes');
  });

  describe('the /intentManagement/v5 proxy of a server that was not told to allow writes (#805)', () => {
    const SPECS = '/intentManagement/v5/intentSpecification';
    const PATCH = { 'X-HTTP-Method-Override': 'PATCH' };

    /** A proxy request with the headers given, answered as the parsed body and status. */
    async function send(method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
      const response = await fetch(`http://localhost:${serverPort}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...AUTHORIZATION, ...headers },
        ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify({ name: 'written-through-the-proxy' }) } : {}),
      });
      return { status: response.status, body: await response.json() };
    }

    test.each<[string, string, Record<string, string>]>([
      ['PUT', '/intentManagement/v5/intent/refused-write', {}],
      ['POST', '/intentManagement/v5/intent/refused-write', {}],
      ['POST', '/intentManagement/v5/intent/refused-write', PATCH],
      ['DELETE', '/intentManagement/v5/intent/refused-write', {}],
      ['GET', '/intentManagement/v5/intent/refused-write', PATCH],
      ['POST', SPECS, {}],
      ['PUT', `${SPECS}/draft/refused-write`, {}],
      ['POST', `${SPECS}/draft/refused-write`, PATCH],
      ['DELETE', `${SPECS}/draft/refused-write`, {}],
      ['DELETE', `${SPECS}/refused-write`, {}],
    ])('%s %s %o is refused', async (method, path, headers) => {
      expect(await send(method, path, headers)).toMatchObject({
        status: 403,
        body: { success: false, error: { code: 'PROXY_WRITES_DISABLED' } },
      });
    });

    test('the proxy GETs are still forwarded, and the stubs received no write', async () => {
      // The stubs do not hold these ids: their own 404 shows the request reached them.
      expect((await send('GET', '/intentManagement/v5/intent/a-read')).status).toBe(404);
      expect((await send('GET', `${SPECS}/draft/a-read`)).status).toBe(404);
      expect((await send('GET', `${SPECS}/a-read`)).status).toBe(404);
      await waitFor('the IC-MS stub to log the read', icMs!, () => icMs!.output().includes('[stub] GET /intentManagement/v5/intent/a-read'));
      await waitFor('the ID-MS stub to log the read', idMs!, () => idMs!.output().includes(`${SPECS}/a-read`));

      // Every write above either names `refused-write` or is the POST of a new specification.
      expect(icMs!.output()).not.toContain('refused-write');
      expect(idMs!.output()).not.toContain('refused-write');
      expect(idMs!.output()).not.toMatch(/\[stub-id-ms\] (POST|PUT|PATCH|DELETE) /);
    });
  });

  test('without DISPATCH_TOKEN_SECRET the script refuses to start a server', () => {
    const refused = spawnSync('bash', [SCRIPT], { cwd: REPO_ROOT, env: { ...baseEnv(), IC_MS_BEARER_TOKEN: BEARER }, encoding: 'utf-8', timeout: 10_000 });

    expect({ status: refused.status, stderr: refused.stderr }).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('DISPATCH_TOKEN_SECRET is not set, and without it nlp-ms dispatches nothing.'),
    });
  });
});
