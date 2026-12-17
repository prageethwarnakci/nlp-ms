/**
 * Boundary-level unit tests (GitHub #692): the Kyverno check of the `version` tool against the REAL PluginManager, PluginClient
 * and plugin registry, with an in-process stub plugin, so that no cluster is needed.
 *
 * The mocked tests of `getKyvernoStatusViaPlugin` (`version.test.ts`) replace `invokePluginTool`. This file does not: the answer
 * of the stub travels as JSON over HTTP through the real client and registry into the real check, so it shows that the nested
 * `errorKind` is still there when the check reads it. The producer's half is pinned in the plugin package (`handleInvoke` in
 * `packages/agentic-tools/tests/unit/tools/kubectl-failure-kind-handlers.test.ts`, "the kind reaches the server inside the invoke
 * hook result"), and the answers below have that shape. That test cannot run here against the real plugin handler: the root unit
 * run starts before the plugin's own dependencies are installed (`.github/workflows/ci.yml`).
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConsoleLogger, LogLevel } from '../../../src/core/error-handling';
import { PluginManager } from '../../../src/core/plugin-manager';
import { initializePluginRegistry, resetPluginRegistry } from '../../../src/core/plugin-registry';
import { getKyvernoStatusViaPlugin } from '../../../src/tools/version';

const DEPLOYMENT = 'deployment/kyverno-admission-controller';
const WEBHOOK = 'validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg';
const NOT_FOUND_DEPLOYMENT =
  'Error from server (NotFound): deployments.apps "kyverno-admission-controller" not found\n';
const FORBIDDEN_FRAME = 'Error from server (Forbidden): User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource\n';

/** The answer of the invoke hook, with the nested result of `kubectl_get_resource_json` as the plugin sends it. */
const invokeAnswer = (result: object) => ({ sessionId: 's', success: true, result, state: {} });
const found = invokeAnswer({ success: true, data: '{}' });
const readyDeployment = invokeAnswer({
  success: true,
  data: JSON.stringify({ status: { readyReplicas: 1, replicas: 1 } }),
});
const failure = (resource: string, text: string, errorKind?: string) =>
  invokeAnswer({
    success: false,
    error: text,
    ...(errorKind === undefined ? {} : { errorKind }),
    message: `Failed to get ${resource} as JSON: ${text}`,
  });

describe('the Kyverno check through the real plugin client and registry', () => {
  let server: Server;
  let baseUrl: string;
  /** What the stub answers for each resource that is read; the CRD is always found. */
  let answers: Record<string, unknown>;
  let reads: string[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          hook: string;
          payload?: { args?: { resource?: string } };
        };
        let body: unknown;
        if (request.hook === 'describe') {
          body = {
            name: 'agentic-tools',
            version: '0.0.0-boundary-test',
            tools: [
              {
                name: 'kubectl_get_resource_json',
                type: 'agentic',
                description: 'Get a resource as JSON',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          };
        } else {
          const resource = request.payload?.args?.resource ?? '';
          reads.push(resource);
          body = answers[resource] ?? found;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  beforeEach(async () => {
    answers = {};
    reads = [];
    const manager = new PluginManager(new ConsoleLogger('boundary-test', LogLevel.FATAL));
    await manager.discoverPlugins([{ name: 'agentic-tools', url: baseUrl, required: true, timeout: 2000 }]);
    initializePluginRegistry(manager);
  });

  afterEach(() => {
    resetPluginRegistry();
  });

  test('control: every read answered, the Deployment ready, reports ready', async () => {
    answers = { [DEPLOYMENT]: readyDeployment };

    expect(await getKyvernoStatusViaPlugin()).toEqual({ installed: true, webhookReady: true, policyGenerationReady: true });
    expect(reads).toHaveLength(3);
  });

  test('a Deployment read that fails with errorKind Forbidden is unknown, and the webhook configuration is not read', async () => {
    answers = { [DEPLOYMENT]: failure(DEPLOYMENT, `Command failed: kubectl get ${DEPLOYMENT} -o json\n${FORBIDDEN_FRAME}`, 'Forbidden') };

    const result = await getKyvernoStatusViaPlugin();

    expect(result).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno status unknown: the read of the Kyverno Deployment failed (FORBIDDEN)',
    });
    expect(JSON.stringify(result)).not.toContain('system:serviceaccount');
    expect(reads).toHaveLength(2);
  });

  test('a webhook configuration read that fails with errorKind Timeout is unknown, with no version', async () => {
    answers = {
      [DEPLOYMENT]: readyDeployment,
      [WEBHOOK]: failure(WEBHOOK, `Command failed: kubectl get ${WEBHOOK} -o json\n`, 'Timeout'),
    };

    expect(await getKyvernoStatusViaPlugin()).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno status unknown: the read of the Kyverno webhook configuration failed (KUBECTL_ERROR)',
    });
  });

  test('a Deployment read that fails with errorKind NotFound is not ready', async () => {
    answers = { [DEPLOYMENT]: failure(DEPLOYMENT, `Command failed\n${NOT_FOUND_DEPLOYMENT}`, 'NotFound') };

    expect(await getKyvernoStatusViaPlugin()).toEqual({
      installed: true,
      webhookReady: true,
      policyGenerationReady: false,
      reason: 'Kyverno deployment is not ready',
    });
  });

  // An older plugin sends no errorKind, so the text decides, as for the CRD.
  test.each([
    ["kubectl's NotFound line for the Deployment is not ready", NOT_FOUND_DEPLOYMENT, { reason: 'Kyverno deployment is not ready' }],
    [
      'a Forbidden frame is unknown',
      FORBIDDEN_FRAME,
      { error: 'Kyverno status unknown: the read of the Kyverno Deployment failed (FORBIDDEN)' },
    ],
    [
      "kubectl's generic NotFound, which names no object, is unknown",
      'Error from server (NotFound): the server could not find the requested resource\n',
      { error: 'Kyverno status unknown: the read of the Kyverno Deployment failed (KUBECTL_ERROR)' },
    ],
  ])('with no errorKind, %s', async (_when, text, expected) => {
    answers = { [DEPLOYMENT]: failure(DEPLOYMENT, `Command failed\n${text}`) };

    expect(await getKyvernoStatusViaPlugin()).toMatchObject(expected);
  });
});
