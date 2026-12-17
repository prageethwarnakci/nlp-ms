/**
 * Integration Test: a deployed caller's plugin call is bounded by the configured timeout (GitHub #647)
 *
 * A Pod and a Service in the test cluster play a plugin whose `vector_query` either answers, or sends the
 * response headers and then trickles a body it never ends. The caller is the KB reconcile worker from the
 * deployed server image, run as a Job whose `NLP_MS_PLUGINS_CONFIG` names that plugin with a short `timeout`.
 * The trickle keeps fetch's own idle body timeout from ever ending the request, so only the configured
 * timeout can.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';

const NAMESPACE = 'nlp-ms';
const DEPLOYMENT = 'nlp-ms';
const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const WORKER = '/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-reconcile-worker.js';
const PLUGIN_TIMEOUT_MS = 3000;

const testId = Date.now();
const pluginName = `reply-timeout-plugin-${testId}`;

/** The plugin's code: `/answers/execute` completes its replies, `/stalls/execute` never ends a tool reply. */
const PLUGIN_SCRIPT = `
require('http').createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (JSON.parse(raw).hook === 'describe') {
      const tool = { name: 'vector_query', type: 'agentic', description: 'q', inputSchema: { type: 'object', properties: {} } };
      res.end(JSON.stringify({ name: 'agentic-tools', version: '0.0.0', tools: [tool] }));
    } else if (req.url.startsWith('/answers/')) {
      const result = { success: true, data: [], nextOffset: null, message: 'ok' };
      res.end(JSON.stringify({ sessionId: '', success: true, result, state: {} }));
    } else {
      res.write('{');
      const trickle = setInterval(() => res.write(' '), 500);
      res.on('close', () => clearInterval(trickle));
    }
  });
}).listen(8080);
`;

function kubectl(args: string, input?: string): string {
  return execSync(`kubectl --kubeconfig=${KUBECONFIG} ${args}`, {
    encoding: 'utf-8',
    input,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function apply(manifest: object): void {
  kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(manifest));
}

/** The image the deployed server runs, so the Job runs the code under test. */
function serverImage(): string {
  return kubectl(
    `get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].image}'`
  ).trim();
}

/** `Complete` or `Failed`, whichever condition the Job reaches first. */
async function waitForJobOutcome(jobName: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = JSON.parse(kubectl(`get job/${jobName} -n ${NAMESPACE} -o json`)) as {
      status?: { conditions?: Array<{ type: string; status: string }> };
    };
    const done = job.status?.conditions?.find(
      (condition) => (condition.type === 'Complete' || condition.type === 'Failed') && condition.status === 'True'
    );
    if (done) return done.type;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return `neither Complete nor Failed after ${timeoutMs / 1000}s`;
}

/** Run one reconcile sweep against the plugin's `path`, and report how the worker ended. */
async function runWorker(path: 'answers' | 'stalls'): Promise<{ outcome: string; exitCode: string; logs: string }> {
  const jobName = `reply-timeout-${path}-${testId}`;
  const plugin = {
    name: 'agentic-tools',
    url: `http://${pluginName}:8080/${path}`,
    timeout: PLUGIN_TIMEOUT_MS,
    required: true,
  };
  apply({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 90,
      template: {
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          containers: [
            {
              name: 'kb-reconcile',
              image: serverImage(),
              imagePullPolicy: 'Never',
              command: ['node', WORKER],
              env: [{ name: 'NLP_MS_PLUGINS_CONFIG', value: JSON.stringify([plugin]) }],
            },
          ],
        },
      },
    },
  });

  const outcome = await waitForJobOutcome(jobName, 120_000);
  // A pod the Job deadline removed has no log and no exit code left to read.
  const read = (args: string): string => {
    try {
      return kubectl(args).trim();
    } catch (error) {
      return `(not readable: ${(error as Error).message})`;
    }
  };
  return {
    outcome,
    exitCode: read(
      `get pods -n ${NAMESPACE} -l job-name=${jobName} -o 'jsonpath={.items[0].status.containerStatuses[0].state.terminated.exitCode}'`
    ),
    logs: read(`logs -n ${NAMESPACE} job/${jobName}`),
  };
}

describe.concurrent('Plugin reply timeout in a deployed worker (#647)', () => {
  beforeAll(async () => {
    apply({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: pluginName, labels: { app: pluginName } },
      spec: {
        automountServiceAccountToken: false,
        containers: [
          {
            name: 'plugin',
            image: serverImage(),
            imagePullPolicy: 'Never',
            command: ['node', '-e', PLUGIN_SCRIPT],
            ports: [{ containerPort: 8080 }],
            readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 1 },
          },
        ],
      },
    });
    apply({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: pluginName },
      spec: { selector: { app: pluginName }, ports: [{ port: 8080, targetPort: 8080 }] },
    });
    kubectl(`wait -n ${NAMESPACE} --for=condition=Ready pod/${pluginName} --timeout=90s`);
  }, 120_000);

  afterAll(() => {
    kubectl(
      `delete -n ${NAMESPACE} --ignore-not-found --wait=false pod/${pluginName} service/${pluginName} ` +
        `job/reply-timeout-answers-${testId} job/reply-timeout-stalls-${testId}`
    );
  });

  test('the worker completes its sweep when the plugin finishes its replies', async () => {
    const { outcome, exitCode, logs } = await runWorker('answers');

    expect({ outcome, exitCode }, logs).toMatchObject({ outcome: 'Complete', exitCode: '0' });
    const summary = logs.split('\n').find((line) => line.startsWith('{') && line.includes('scannedChunks'));
    expect(JSON.parse(summary ?? '{}'), logs).toMatchObject({ scannedChunks: 0, suspects: 0, failed: 0 });
  }, 180_000);

  test('the worker fails with the configured timeout when a reply body never ends', async () => {
    const { outcome, exitCode, logs } = await runWorker('stalls');

    expect({ outcome, exitCode, logs }).toMatchObject({
      outcome: 'Failed',
      exitCode: '1',
      logs: expect.stringContaining(
        `Failed to scan the knowledge base for non-retired chunks: Plugin request timed out after ${PLUGIN_TIMEOUT_MS}ms`
      ),
    });
  }, 180_000);
});
