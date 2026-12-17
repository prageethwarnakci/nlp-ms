/**
 * Integration Test: authentication of the agentic-tools plugin's POST /execute (GitHub #619)
 *
 * OpenSpec change authenticate-plugin-execute-calls, capability plugin-execute-authentication. The plugin ran any of its
 * 17 tools for any caller that reached its Service, `kubectl_apply` included, under a ServiceAccount that then had cluster-wide
 * write. It now needs `Authorization: Bearer <token>` on every POST /execute and knows two credentials: the SERVER token
 * (all 17 tools) and the WORKER token (exactly seven: vector_query, vector_delete, vector_update_payload, vector_store,
 * vector_list, knowledge_chunk, collection_initialize; 403 for every other tool, and, GitHub #644, for any collection
 * but `knowledge-base`). `describe` takes either token.
 *
 * Every call here is made from a pod, and no token is ever read into this process, put in a kubectl argument or printed:
 *  - the calls made from the plugin's own pod read the pod's AGENTIC_TOOLS_SERVER_TOKEN / AGENTIC_TOOLS_WORKER_TOKEN there
 *    (helpers/plugin-pod.ts scrubs them from whatever the script prints);
 *  - the throwaway Job pods get the worker token from a secretKeyRef to the nlp-ms-secrets Secret, as the chart's own sync
 *    and reconcile pods do.
 *
 * The NetworkPolicy is NOT what these tests prove. Whether the cluster's network plugin enforces it depends on the cluster
 * (kindnetd of the Kind v0.31.0 test cluster did, in a hand check on 2026-12-16), so the unlabeled-pod case asserts only
 * that the call did not succeed (401, or a refused or timed-out connection) and that what it tried to create does not exist,
 * never which layer stopped it (design D8, D11). The labeled-pod control keeps a timeout from being blamed on the policy
 * when the plugin was simply down.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { randomBytes } from 'crypto';
import { IntegrationTest } from '../helpers/test-base.js';
import { kubectl, NAMESPACE, readJobLogs, runScriptInPluginPod, waitForJobOutcome } from '../helpers/plugin-pod.js';
import { buildKnowledgeIngestionJobManifest } from '../../../src/core/knowledge-ingestion-job.js';

const DEPLOYMENT = 'nlp-ms';
const TEST_LABEL_KEY = 'integration-test';
const TEST_LABEL_VALUE = 'plugin-auth-619';
const MARKER = 'plugin-auth-619';
const RECONCILE_JOB_PREFIX = 'kb-reconcile-619-';
/** The Secret key of the plugin's worker credential (the runner's default; the live Deployment names it when it is set). */
const DEFAULT_WORKER_KEY = 'plugin-worker-token';

/** What a refused call looks like (design D2): 401, `WWW-Authenticate: Bearer`, a fixed body that echoes nothing. */
const UNAUTHORIZED = { status: 401, wwwAuthenticate: 'Bearer', body: '{"error":"Unauthorized"}', echoesPresentedToken: false };

/** The plain values (no Secret reference) the nlp-ms Deployment gives the server, from envFrom and env; read in beforeAll. */
let serverEnv: Record<string, string> = {};

/**
 * What the calls below ask kubectl_apply to create: the knowledge ingestion Job, the only Job the cluster accepts from the
 * plugin's ServiceAccount (the chart's admission policy, GitHub #659). It exists only if a call ran kubectl_apply. Any other
 * object would be refused by the policy, and so be absent after a call that wrongly ran: its absence would prove nothing.
 * The server's own builder makes it from the server Deployment's env. The content is empty, so the worker exits before it
 * calls anything, and the Job writes nothing.
 */
function probeJobManifest(name: string): string {
  // The builder reads process.env. It is given the Deployment's values and nothing of this process's own, so no key of the
  // test run can reach the manifest.
  const testEnv = process.env;
  let built: string;
  try {
    process.env = { ...serverEnv };
    built = buildKnowledgeIngestionJobManifest({ content: '', uri: `test:${name}`, requestId: name }).manifest;
  } finally {
    process.env = testEnv;
  }
  const job = JSON.parse(built);
  job.metadata.name = name;
  job.metadata.labels[TEST_LABEL_KEY] = TEST_LABEL_VALUE;
  job.spec.template.metadata.labels.jobName = name;
  return JSON.stringify(job);
}

function jobExists(name: string): boolean {
  return kubectl(`get job ${name} -n ${NAMESPACE} --ignore-not-found -o name`).trim() !== '';
}

function deleteJobs(...names: string[]): void {
  kubectl(`delete job ${names.join(' ')} -n ${NAMESPACE} --ignore-not-found --wait=false`);
}

/** The value of one env entry of the live nlp-ms Deployment, so the Jobs below follow whatever the chart configured. */
function deploymentEnv(name: string, fallback: string): string {
  const value = kubectl(
    `get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${name}")].value}'`
  ).trim();
  return value || fallback;
}

/** The one bare-JSON line a Job's script prints, tagged with MARKER; null when there is none. */
function resultLine(logs: string): Record<string, unknown> | null {
  const line = logs
    .split('\n')
    .map((candidate) => candidate.trim())
    .reverse()
    .find((candidate) => candidate.startsWith('{') && candidate.includes(`"marker":"${MARKER}"`));
  return line ? (JSON.parse(line) as Record<string, unknown>) : null;
}

interface PodRun {
  outcome: string;
  logs: string;
  result: Record<string, unknown> | null;
}

/**
 * A throwaway Job pod, built the way kb-gitknowledgesource-sync.test.ts builds its fixture Jobs: the nlp-ms Deployment's own
 * image (which has node), kubectl apply -f -, polling for the outcome, kubectl logs, and a JSON result line. The script
 * prints exactly one JSON line and never a token; `workerTokenKey`, when set, gives the pod PLUGIN_AUTH_AGENTIC_TOOLS from
 * that key of the Secret (optional, so a missing key shows as "no token" in the result instead of an unstarted pod).
 */
async function runPod(options: {
  name: string;
  podLabels: Record<string, string>;
  script: string;
  workerTokenKey?: string;
}): Promise<PodRun> {
  const image = kubectl(`get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o 'jsonpath={.spec.template.spec.containers[0].image}'`).trim();
  const pluginUrl = deploymentEnv('KNOWLEDGE_INGESTION_PLUGIN_URL', '');
  const secretName = deploymentEnv('KNOWLEDGE_INGESTION_SECRET_NAME', 'nlp-ms-secrets');
  expect(
    { image, pluginUrl },
    'the nlp-ms Deployment must expose its image and KNOWLEDGE_INGESTION_PLUGIN_URL for the throwaway pods'
  ).toMatchObject({ image: expect.stringMatching(/\S/), pluginUrl: expect.stringMatching(/\S/) });

  const env: object[] = [{ name: 'PLUGIN_URL', value: pluginUrl }];
  if (options.workerTokenKey) {
    env.push({
      name: 'PLUGIN_AUTH_AGENTIC_TOOLS',
      valueFrom: { secretKeyRef: { name: secretName, key: options.workerTokenKey, optional: true } },
    });
  }
  const job = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: options.name, namespace: NAMESPACE, labels: { [TEST_LABEL_KEY]: TEST_LABEL_VALUE } },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 150,
      template: {
        metadata: { labels: options.podLabels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          containers: [
            { name: 'probe', image, imagePullPolicy: 'Never', command: ['node', '-e', options.script], env },
          ],
        },
      },
    },
  };
  kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(job));
  const outcome = await waitForJobOutcome(options.name, 140000);
  const logs = readJobLogs(options.name);
  return { outcome, logs, result: resultLine(logs) };
}

/** The KB reconcile CronJob of the release, which the chart renders by default and no other test runs. */
function reconcileCronJobName(): string {
  const names = kubectl(`get cronjob -n ${NAMESPACE} -o name`)
    .split('\n')
    .map((line) => line.trim().replace(/^cronjob\.batch\//, ''))
    .filter((name) => name.endsWith('-kb-reconcile'));
  expect(
    { reconcileCronJobs: names.length },
    'the integration cluster must have the KB reconcile CronJob (knowledgeReconcile.enabled defaults to true)'
  ).toMatchObject({ reconcileCronJobs: 1 });
  return names[0];
}

/** What the reconcile worker logs when the plugin refused it: PluginDiscoveryError, or the manager's discovery warning. */
const DISCOVERY_FAILURE = /Required plugins failed to discover|PluginDiscoveryError|Some plugins failed initial discovery/;

describe.concurrent('Plugin POST /execute authentication (GitHub #619)', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(() => {
    // Clean once, before all tests, what an earlier (possibly failed) run left behind: the Jobs of this file carry one
    // label, and the Jobs made from the reconcile CronJob are found by their name prefix. Every test below uses names of
    // its own, so nothing here races a concurrent test.
    kubectl(`delete job -n ${NAMESPACE} -l ${TEST_LABEL_KEY}=${TEST_LABEL_VALUE} --ignore-not-found --wait=false`);
    const leftovers = kubectl(`get jobs -n ${NAMESPACE} -o name`)
      .split('\n')
      .map((line) => line.trim().replace(/^job\.batch\//, ''))
      .filter((name) => name.startsWith(RECONCILE_JOB_PREFIX));
    if (leftovers.length > 0) deleteJobs(...leftovers);

    // As a pod gets them: what the server loads with envFrom from a ConfigMap (the Secret and key names of its provider
    // keys, GitHub #711), then the env entries, which win. The policy refuses a Job built without those names.
    const server = JSON.parse(kubectl(`get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o json`)) as {
      spec: {
        template: {
          spec: { containers: Array<{ env: Array<{ name: string; value?: string }>; envFrom?: Array<{ configMapRef?: { name: string } }> }> };
        };
      };
    };
    const [container] = server.spec.template.spec.containers;
    const loaded = (container.envFrom ?? []).flatMap(({ configMapRef }) => {
      if (!configMapRef) return [];
      const configMap = JSON.parse(kubectl(`get configmap/${configMapRef.name} -n ${NAMESPACE} -o json`)) as {
        data?: Record<string, string>;
      };
      return Object.entries(configMap.data ?? {});
    });
    serverEnv = Object.fromEntries([
      ...loaded,
      ...container.env.flatMap((entry) => (entry.value === undefined ? [] : [[entry.name, entry.value] as [string, string]])),
    ]);
  });

  test('a call with no credential, a malformed one or a wrong token is refused with 401, runs no tool, and echoes nothing', async () => {
    const refusedJob = `kb-ingest-plugin-auth-619-refused-${Date.now()}`;
    const script = `
      const manifest = ${JSON.stringify(probeJobManifest(refusedJob))};
      const applyBody = JSON.stringify({ hook: 'invoke', sessionId: 'integration-619', payload: { tool: 'kubectl_apply', args: { manifest }, state: {} } });
      const describeBody = JSON.stringify({ hook: 'describe' });
      const wrong = require('crypto').randomBytes(32).toString('hex');
      async function post(body, authorization) {
        const headers = { 'Content-Type': 'application/json' };
        if (authorization !== undefined) headers.Authorization = authorization;
        const r = await fetch(PLUGIN, { method: 'POST', headers, body, signal: AbortSignal.timeout(30000) });
        const text = await r.text();
        return { status: r.status, wwwAuthenticate: r.headers.get('www-authenticate'), body: text, echoesPresentedToken: text.includes(wrong) };
      }
      const cases = {};
      cases.noHeaderDescribe = await post(describeBody);
      cases.noHeaderApply = await post(applyBody);
      cases.basicScheme = await post(applyBody, 'Basic ' + Buffer.from('user:' + wrong).toString('base64'));
      cases.bearerWithoutToken = await post(applyBody, 'Bearer');
      cases.wrongToken = await post(applyBody, 'Bearer ' + wrong);
      process.stdout.write(JSON.stringify(cases));
    `;
    try {
      const cases = await runScriptInPluginPod<Record<string, unknown>>(integrationTest, script, 'unauthenticated calls', { tokens: [] });

      expect(cases).toMatchObject({
        noHeaderDescribe: UNAUTHORIZED,
        noHeaderApply: UNAUTHORIZED,
        basicScheme: UNAUTHORIZED,
        bearerWithoutToken: UNAUTHORIZED,
        wrongToken: UNAUTHORIZED,
      });
      // Nothing was applied by any of the four refused kubectl_apply calls (the server-token control of the next test
      // shows that the same manifest, applied, does create its Job).
      expect({ refusedJobExists: jobExists(refusedJob) }).toMatchObject({ refusedJobExists: false });
    } finally {
      deleteJobs(refusedJob);
    }
  }, 180000);

  test('the server token runs any tool; the worker token runs its seven, is refused kubectl_apply with 403, and describe takes either', async () => {
    const id = Date.now();
    const deniedJob = `kb-ingest-plugin-auth-619-worker-denied-${id}`;
    const serverJob = `kb-ingest-plugin-auth-619-server-control-${id}`;
    const script = `
      const invoke = (tool, args) => ({ hook: 'invoke', sessionId: 'integration-619', payload: { tool, args, state: {} } });
      async function post(body, token) {
        const r = await fetch(PLUGIN, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000),
        });
        const text = await r.text();
        let json = {};
        try { json = JSON.parse(text); } catch {}
        return { status: r.status, text, json };
      }
      const out = {};
      const serverDescribe = await post({ hook: 'describe' }, SERVER_TOKEN);
      out.serverDescribe = { status: serverDescribe.status, name: serverDescribe.json.name, tools: (serverDescribe.json.tools || []).map((t) => t.name) };
      const workerDescribe = await post({ hook: 'describe' }, WORKER_TOKEN);
      out.workerDescribe = { status: workerDescribe.status, name: workerDescribe.json.name, tools: (workerDescribe.json.tools || []).map((t) => t.name) };

      const version = await post(invoke('kubectl_version', {}), SERVER_TOKEN);
      out.serverKubectlVersion = {
        status: version.status,
        envelopeSuccess: version.json.success === true,
        toolSuccess: Boolean(version.json.result && version.json.result.success === true),
        hasServerVersion: Boolean(version.json.result && String(version.json.result.data).includes('serverVersion')),
      };

      // A tool of the worker's list on its collection: whatever the tool answers (the collection may not exist yet), it ran (HTTP 200, an envelope), it was not refused.
      const query = await post(invoke('vector_query', { collection: 'knowledge-base', filter: {}, limit: 1 }), WORKER_TOKEN);
      out.workerVectorQuery = { status: query.status, envelopeSuccess: query.json.success === true };

      const denied = await post(invoke('kubectl_apply', { manifest: ${JSON.stringify(probeJobManifest(deniedJob))} }), WORKER_TOKEN);
      out.workerKubectlApply = {
        status: denied.status,
        repeatsToolName: denied.text.includes('kubectl_apply'),
        repeatsManifestName: denied.text.includes(${JSON.stringify(deniedJob)}),
      };

      // The control of the "does not exist" check below: the same call with the server token does create its Job.
      const applied = await post(invoke('kubectl_apply', { manifest: ${JSON.stringify(probeJobManifest(serverJob))} }), SERVER_TOKEN);
      out.serverKubectlApply = { status: applied.status, toolSuccess: Boolean(applied.json.result && applied.json.result.success === true) };
      process.stdout.write(JSON.stringify(out));
    `;
    try {
      const out = await runScriptInPluginPod<Record<string, unknown>>(integrationTest, script, 'authenticated calls', {
        tokens: ['server', 'worker'],
      });

      expect(out).toMatchObject({
        serverDescribe: { status: 200, name: 'agentic-tools', tools: expect.arrayContaining(['kubectl_apply', 'kubectl_version', 'vector_query']) },
        workerDescribe: { status: 200, name: 'agentic-tools', tools: expect.arrayContaining(['kubectl_apply', 'kubectl_version', 'vector_query']) },
        serverKubectlVersion: { status: 200, envelopeSuccess: true, toolSuccess: true, hasServerVersion: true },
        workerVectorQuery: { status: 200, envelopeSuccess: true },
        workerKubectlApply: { status: 403, repeatsToolName: false, repeatsManifestName: false },
        serverKubectlApply: { status: 200, toolSuccess: true },
      });
      // The 403 ran no kubectl: the Job its manifest would have created does not exist, while the one the server token
      // applied does (so a missing Job is the refusal's doing, not a broken apply, a role that forbids it or a failing
      // lookup).
      expect({
        deniedJobExists: jobExists(deniedJob),
        serverJobExists: jobExists(serverJob),
      }).toMatchObject({ deniedJobExists: false, serverJobExists: true });
    } finally {
      deleteJobs(deniedJob, serverJob);
    }
  }, 240000);

  // GitHub #644. A collection of this test's own stands for those of the other features: the server token creates it and
  // stores a point, the worker token then tries each of its collection tools on it, and the server token reads it back.
  test('the worker token is refused on any collection but the knowledge base, and the collection it tried is unchanged', async () => {
    const script = `
      const invoke = (tool, args) => ({ hook: 'invoke', sessionId: 'integration-644', payload: { tool, args, state: {} } });
      async function post(body, token) {
        const r = await fetch(PLUGIN, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000),
        });
        return { status: r.status, json: await r.json().catch(() => ({})) };
      }
      const collection = 'itest-644-not-the-knowledge-base';
      const id = require('crypto').randomUUID();
      const embedding = [0.1, 0.2, 0.3, 0.4];
      const server = async (tool, args) => (await post(invoke(tool, { collection, ...args }), SERVER_TOKEN)).json.result || {};
      const out = {};
      out.created = (await server('collection_initialize', { vectorSize: 4 })).success;
      out.stored = (await server('vector_store', { id, embedding, payload: { owner: 'server' } })).success;
      const attempts = {
        vector_query: { filter: {} },
        vector_list: {},
        vector_update_payload: { id, payload: { owner: 'worker' } },
        vector_store: { id, embedding, payload: { owner: 'worker' } },
        vector_delete: { id },
        collection_initialize: { vectorSize: 8 },
      };
      out.worker = {};
      for (const [tool, args] of Object.entries(attempts)) {
        const reply = await post(invoke(tool, { collection, ...args }), WORKER_TOKEN);
        out.worker[tool] = { status: reply.status, error: reply.json.error || null, ran: 'result' in reply.json };
      }
      const after = await server('vector_get', { id });
      out.pointAfter = after.data ? after.data.payload : null;
      out.vectorSizeAfter = ((await server('collection_stats', {})).data || {}).vectorSize;
      await server('vector_delete', { id });
      process.stdout.write(JSON.stringify(out));
    `;
    const out = await runScriptInPluginPod<Record<string, unknown>>(integrationTest, script, 'worker calls on another collection', {
      tokens: ['server', 'worker'],
    });

    const refused = { status: 403, error: 'Forbidden', ran: false };
    expect(out).toMatchObject({
      created: true,
      stored: true,
      worker: {
        vector_query: refused,
        vector_list: refused,
        vector_update_payload: refused,
        vector_store: refused,
        vector_delete: refused,
        collection_initialize: refused,
      },
      pointAfter: { owner: 'server' },
      vectorSizeAfter: 4,
    });
  }, 240000);

  test('a Job pod with a sync pod\'s labels and the worker token reaches the plugin, and a pod with no allowed label and no credential cannot run kubectl_apply', async () => {
    const id = Date.now();
    const controlJob = `plugin-auth-619-control-${id}`;
    const unlabeledJob = `plugin-auth-619-unlabeled-${id}`;
    const unlabeledApplied = `kb-ingest-plugin-auth-619-unlabeled-applied-${id}`;

    // The labels a KB sync pod carries (charts/templates/kb-sync-cronjob.yaml): the Deployment's selector labels plus
    // app.kubernetes.io/component kb-sync, which the plugin's NetworkPolicy admits.
    const selector = (
      JSON.parse(kubectl(`get deployment/${DEPLOYMENT} -n ${NAMESPACE} -o json`)) as {
        spec: { selector: { matchLabels: Record<string, string> } };
      }
    ).spec.selector.matchLabels;
    const syncPodLabels = { ...selector, 'app.kubernetes.io/component': 'kb-sync' };
    const workerKey = deploymentEnv('KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', DEFAULT_WORKER_KEY);

    // POSITIVE CONTROL: with the worker token and a sync pod's labels, `describe` answers 200. If the plugin were down or
    // unreachable, this fails first and the negative case below is not read as a refusal.
    const controlScript = `
      (async () => {
        const token = process.env.PLUGIN_AUTH_AGENTIC_TOOLS || '';
        const out = { marker: '${MARKER}', tokenPresent: token.length > 0, status: null, name: null, error: null };
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (token) headers.Authorization = 'Bearer ' + token;
          const r = await fetch(process.env.PLUGIN_URL + '/execute', { method: 'POST', headers, body: JSON.stringify({ hook: 'describe' }), signal: AbortSignal.timeout(20000) });
          out.status = r.status;
          const body = await r.json().catch(() => ({}));
          out.name = body.name || null;
        } catch (error) {
          out.error = String((error && error.cause && error.cause.code) || (error && error.name) || 'error');
        }
        process.stdout.write(JSON.stringify(out) + '\\n');
      })();
    `;

    // NEGATIVE CASE: a pod with none of the allowed labels and no credential tries kubectl_apply. It must not succeed
    // (401, or a refused or timed-out connection where the CNI enforces the policy), and the Job it asks for must not exist.
    const unlabeledScript = `
      (async () => {
        const out = { marker: '${MARKER}', reached: false, status: null, toolSucceeded: false, error: null };
        try {
          const r = await fetch(process.env.PLUGIN_URL + '/execute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hook: 'invoke', sessionId: 'integration-619', payload: { tool: 'kubectl_apply', args: { manifest: ${JSON.stringify(probeJobManifest(unlabeledApplied))} }, state: {} } }),
            signal: AbortSignal.timeout(20000),
          });
          out.reached = true;
          out.status = r.status;
          const body = await r.json().catch(() => null);
          out.toolSucceeded = r.status === 200 && Boolean(body) && body.success === true && Boolean(body.result) && body.result.success === true;
        } catch (error) {
          out.error = String((error && error.cause && error.cause.code) || (error && error.name) || 'error');
        }
        out.refused = out.status === 401 || !out.reached;
        process.stdout.write(JSON.stringify(out) + '\\n');
      })();
    `;

    try {
      const [control, unlabeled] = await Promise.all([
        runPod({ name: controlJob, podLabels: syncPodLabels, script: controlScript, workerTokenKey: workerKey }),
        runPod({ name: unlabeledJob, podLabels: { [TEST_LABEL_KEY]: TEST_LABEL_VALUE }, script: unlabeledScript }),
      ]);

      // One assertion, so a failure lists every mismatch at once, the control first: a Job that did not finish, a pod that
      // got no worker token, or a plugin that did not answer 200 to a valid worker token is a failed control, and then a
      // passing negative case proves nothing (the plugin may simply be down). A pod's log is shown only when its Job did
      // not complete.
      const summarize = (run: PodRun) => ({ outcome: run.outcome, result: run.result, ...(run.outcome === 'Complete' ? {} : { logs: run.logs }) });
      expect({
        control: summarize(control),
        unlabeled: summarize(unlabeled),
        unlabeledAppliedExists: jobExists(unlabeledApplied),
      }).toMatchObject({
        control: { outcome: 'Complete', result: { tokenPresent: true, status: 200, name: 'agentic-tools', error: null } },
        unlabeled: { outcome: 'Complete', result: { toolSucceeded: false, refused: true } },
        unlabeledAppliedExists: false,
      });
    } finally {
      deleteJobs(controlJob, unlabeledJob, unlabeledApplied);
    }
  }, 300000);

  // The KB reconcile CronJob is on in the integration cluster (knowledgeReconcile.enabled defaults to true) and no other
  // integration test runs it, so nothing else would notice that its pod lacks the worker credential. These two cases run
  // its real worker from the CronJob's own pod template.
  test('a Job created from the KB reconcile CronJob completes: its worker authenticates and discovers the plugin', async () => {
    const cronJob = reconcileCronJobName();
    const jobName = `${RECONCILE_JOB_PREFIX}${Date.now()}`;
    kubectl(`create job ${jobName} --from=cronjob/${cronJob} -n ${NAMESPACE}`);
    try {
      const outcome = await waitForJobOutcome(jobName, 150000);
      const logs = readJobLogs(jobName);
      // The worker's only bare-JSON line is its sweep summary (logger lines start with "[<timestamp>] LEVEL").
      const summaryLine = logs
        .split('\n')
        .map((line) => line.trim())
        .reverse()
        .find((line) => line.startsWith('{') && line.includes('"uris"'));

      expect({ outcome, discoveryFailure: DISCOVERY_FAILURE.test(logs), summary: summaryLine ? JSON.parse(summaryLine) : null, logs }).toMatchObject({
        outcome: 'Complete',
        discoveryFailure: false,
        summary: { failed: 0, dryRun: false },
      });
    } finally {
      deleteJobs(jobName);
    }
  }, 240000);

  // The negative control of the case above, and the "refused discovery is readable" requirement of the spec: the same
  // worker from the same pod template, with a wrong worker token, is refused. It builds the wiring itself (the variable and
  // `tokenEnvVar`), so it asks the plugin one question only: does it turn away a worker that has a credential that is wrong?
  test('a KB reconcile worker with a wrong worker token is refused: it fails with a warning naming the plugin and the status 401, and nothing logs the token', async () => {
    const cronJob = reconcileCronJobName();
    const jobName = `${RECONCILE_JOB_PREFIX}wrong-${Date.now()}`;
    const wrongToken = randomBytes(32).toString('hex');

    const job = JSON.parse(kubectl(`create job ${jobName} --from=cronjob/${cronJob} -n ${NAMESPACE} --dry-run=client -o json`)) as {
      spec: { backoffLimit?: number; template: { spec: { containers: Array<{ env: Array<{ name: string; value?: string; valueFrom?: object }> }> } } };
    };
    job.spec.backoffLimit = 0; // one pod: the refusal is the worker's own exit, not a retry
    const container = job.spec.template.spec.containers[0];
    const config = container.env.find((entry) => entry.name === 'NLP_MS_PLUGINS_CONFIG');
    expect({ hasPluginsConfig: Boolean(config?.value) }).toMatchObject({ hasPluginsConfig: true });
    config!.value = JSON.stringify(
      (JSON.parse(config!.value as string) as object[]).map((plugin) => ({ ...plugin, tokenEnvVar: 'PLUGIN_AUTH_AGENTIC_TOOLS' }))
    );
    container.env = [...container.env.filter((entry) => entry.name !== 'PLUGIN_AUTH_AGENTIC_TOOLS'), { name: 'PLUGIN_AUTH_AGENTIC_TOOLS', value: wrongToken }];
    kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(job));
    try {
      const outcome = await waitForJobOutcome(jobName, 150000);
      const logs = readJobLogs(jobName);
      const refusalWarnings = logs
        .split('\n')
        .filter((line) => / WARN \[/.test(line) && line.includes('agentic-tools') && /\b401\b/.test(line));

      expect({
        outcome,
        refusalWarned: refusalWarnings.length > 0,
        presentedTokenInLog: logs.includes(wrongToken),
        logs: logs.split(wrongToken).join('[wrong token]'),
      }).toMatchObject({ outcome: 'Failed', refusalWarned: true, presentedTokenInLog: false });
    } finally {
      deleteJobs(jobName);
    }
  }, 240000);
});
