/**
 * Integration Test: the plugin's ServiceAccount can create only the knowledge ingestion Job
 * (GitHub issue #659, OpenSpec change restrict-plugin-job-shape, spec plugin-job-admission).
 *
 * The narrowed role leaves the account `create` on `jobs.batch`, which the server needs for an ingest (it applies the Job
 * through the plugin's kubectl_apply), and RBAC cannot limit what a Job's pod holds. The chart closes that with a
 * ValidatingAdmissionPolicy and its binding, both named `<fullname>.<release namespace>.ingest-job-shape`, that admit from
 * this account only a Job of the shape `buildKnowledgeIngestionJobManifest` builds.
 *
 * How the shape is obtained: a real ingest through the MCP `manageKnowledge` tool (REST refuses `$` in a uri), then the Job
 * the server created is read back from the cluster and turned into a fresh manifest (server-generated fields dropped, a
 * new `kb-ingest-` name). The Job holds each
 * provider key as a reference to the Secret the server reads it from (GitHub #711), which the real ingest's test asserts; a
 * literal key value would be replaced by a fixed dummy all the same, so no key reaches a kubectl input or a test failure
 * message.
 *
 * Every refusal is paired with the same manifest sent by the test's own (admin) kubeconfig as a server dry-run: it must be
 * accepted there, so only the policy can be the reason for the refusal, and other identities are not restricted.
 *
 * The file name holds `plugin` on purpose: CI's base-group-2 job selects files by that name filter, so this file runs there
 * without a workflow change; locally it is registered in BATCH_KB (run-integration-tests.sh), because it ingests.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'child_process';
import { IntegrationTest } from '../helpers/test-base.js';
import { ingestThroughMcp } from './helpers/job-ingest-limits.js';

const NAMESPACE = 'nlp-ms';
const PLUGIN_DEPLOYMENT = 'nlp-ms-agentic-tools';
const PLUGIN_SERVICE = 'nlp-ms-agentic-tools';
const SERVER_SERVICE = 'nlp-ms';
// <nlp-ms.fullname>.<release namespace>.ingest-job-shape; the release is nlp-ms, so the fullname is too.
const POLICY = `nlp-ms.${NAMESPACE}.ingest-job-shape`;
const REFUSED_BY_POLICY = `ValidatingAdmissionPolicy '${POLICY}'`;
const DUMMY_KEY = 'test-not-a-real-key';
const ATTACKER_URL = 'http://attacker.invalid:3000';
const EXPANSION = '$(OPENAI_API_KEY)';
// Caller text of the real ingest. In an env value written as it is, Kubernetes would rewrite `$$` and `$$(` (each loses a
// `$`) and $(EMBEDDINGS_PROVIDER), which names an earlier entry of the Job; it would leave `$(NAME)` and the reference to
// the later OPENAI_API_KEY alone.
const DOLLAR_TEXT = [
  '$$',
  EXPANSION,
  '$(NAME)',
  '$' + EXPANSION,
  '$(EMBEDDINGS_PROVIDER)',
];
// A shorter Secret value could be found in any text by chance.
const SECRET_MIN_LENGTH = 8;
// The worker's plugin token (GitHub #619): the Job names this variable in its plugins config and reads it from the Secret.
const TOKEN_ENV = 'PLUGIN_AUTH_AGENTIC_TOOLS';
// A policy takes some seconds to take effect after it is applied. Bounded: without a policy the wait ends and the
// assertions fail.
const POLICY_WAIT_MS = 60000;
const KUBECTL_TIMEOUT_MS = 120000;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Job = any;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface Cluster {
  secretName: string;
  /** The Secret key the server reads AI_PROVIDER_KEY from. */
  providerKeyKey: string;
  /** The Secret key of the plugin's SERVER token, which may call every plugin tool. */
  serverTokenKey: string;
  pluginSelector: Record<string, string>;
  serverSelector: Record<string, string>;
}

/** kubectl with the test kubeconfig; `input` goes to stdin. Never throws for a non-zero exit: the exit code is the result. */
function kubectl(args: string[], input?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'kubectl',
      [`--kubeconfig=${process.env.KUBECONFIG}`, ...args],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), KUBECTL_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

async function kubectlOk(args: string[], input?: string): Promise<string> {
  const run = await kubectl(args, input);
  if (run.code !== 0) {
    throw new Error(
      `kubectl ${args.join(' ')} exited ${run.code}: ${run.stderr}`
    );
  }
  return run.stdout;
}

interface SecretValue {
  key: string;
  value: string;
}

/** The values of one Secret of the release, to compare stored text with. They are never printed. */
async function secretValues(secretName: string): Promise<SecretValue[]> {
  const secret = JSON.parse(
    await kubectlOk([
      'get',
      'secret',
      secretName,
      '-n',
      NAMESPACE,
      '-o',
      'json',
    ])
  );
  return Object.entries(secret.data as Record<string, string>)
    .map(([key, data]) => ({
      key,
      value: Buffer.from(data, 'base64').toString('utf8').trim(),
    }))
    .filter(({ value }) => value.length >= SECRET_MIN_LENGTH)
    .sort((a, b) => b.value.length - a.value.length);
}

/**
 * `observed` with each Secret value replaced by the name of its key, and the names of the keys found. What the test asserts
 * on is the redacted copy, so a failure message never holds a value.
 */
function redactSecrets(
  observed: unknown,
  secrets: SecretValue[]
): { redacted: any; found: string[] } {
  let text = JSON.stringify(observed);
  const found: string[] = [];
  for (const { key, value } of secrets) {
    const written = JSON.stringify(value).slice(1, -1);
    if (text.includes(written)) {
      found.push(key);
      text = text.split(written).join(`<value of ${key}>`);
    }
  }
  return { redacted: JSON.parse(text), found };
}

/** `kubectl create --dry-run=server` of one manifest, as the admin, or as `asUser`. */
function dryRun(job: Job, asUser?: string): Promise<Run> {
  return kubectl(
    [
      'create',
      '--dry-run=server',
      ...(asUser ? [`--as=${asUser}`] : []),
      '-f',
      '-',
      '-o',
      'name',
    ],
    JSON.stringify(job)
  );
}

const podSpec = (job: Job) => job.spec.template.spec;
const container = (job: Job) => podSpec(job).containers[0];
const podLabels = (job: Job) => job.spec.template.metadata.labels;

function envEntry(job: Job, name: string): any {
  const entry = container(job).env.find(
    (candidate: any) => candidate.name === name
  );
  if (!entry) {
    throw new Error(`the ingestion Job has no env entry ${name}`);
  }
  return entry;
}

/** Inserts `entry` right after the env entry called `after`. */
function insertEnvAfter(job: Job, after: string, entry: unknown): void {
  const env = container(job).env;
  env.splice(env.indexOf(envEntry(job, after)) + 1, 0, entry);
}

function addVolume(
  job: Job,
  name: string,
  source: Record<string, unknown>
): void {
  podSpec(job).volumes = [...(podSpec(job).volumes ?? []), { name, ...source }];
  container(job).volumeMounts = [
    ...(container(job).volumeMounts ?? []),
    { name, mountPath: `/mnt/${name}`, readOnly: true },
  ];
}

function containerSecurity(job: Job, change: Record<string, unknown>): void {
  container(job).securityContext = {
    ...container(job).securityContext,
    ...change,
  };
}

/** A copy of `job` under `name`, with the pod's `jobName` label following it, as the server builds them. */
function renamed(job: Job, name: string): Job {
  const copy = structuredClone(job);
  copy.metadata.name = name;
  podLabels(copy).jobName = name;
  return copy;
}

/** The Job the API server returns, turned into the manifest a client would send to create it again as `name`. */
function freshManifest(captured: Job, name: string): Job {
  const job = renamed(captured, name);
  delete job.status;
  job.metadata = {
    name,
    namespace: captured.metadata.namespace,
    labels: captured.metadata.labels,
  };
  delete job.spec.selector;
  delete job.spec.template.metadata.creationTimestamp;
  for (const label of [
    'batch.kubernetes.io/controller-uid',
    'batch.kubernetes.io/job-name',
    'controller-uid',
    'job-name',
  ]) {
    delete podLabels(job)[label];
  }
  // The deprecated alias the API server fills in from serviceAccountName. Left in place it would put the name back when a
  // mutation below removes or changes serviceAccountName.
  delete podSpec(job).serviceAccount;
  for (const entry of container(job).env) {
    if (
      entry.value !== undefined &&
      /(_KEY|_TOKEN|_SECRET|_PASSWORD)$/.test(entry.name)
    ) {
      entry.value = DUMMY_KEY;
    }
  }
  return job;
}

function mountSecret(job: Job, cluster: Cluster): void {
  addVolume(job, 'stolen-secret', {
    secret: { secretName: cluster.secretName },
  });
}

/**
 * GENERATIVE_AI_PROVIDER_KEY as a literal holding `value`, added where the builder puts it. The release's server has no such
 * variable, so this is a key the chart does not know.
 */
function addLiteralGenerativeKey(job: Job, value: string): void {
  insertEnvAfter(job, 'AI_PROVIDER_KEY', {
    name: 'GENERATIVE_AI_PROVIDER_KEY',
    value,
  });
}

interface Mutation {
  title: string;
  mutate: (job: Job, cluster: Cluster) => void;
}

/** Each entry changes the admitted manifest in one way the ingestion Job never does. */
const MUTATIONS: Mutation[] = [
  {
    title: 'serviceAccountName default',
    mutate: job => (podSpec(job).serviceAccountName = 'default'),
  },
  {
    title: 'no serviceAccountName',
    mutate: job => delete podSpec(job).serviceAccountName,
  },
  { title: 'a volume of the chart Secret', mutate: mountSecret },
  {
    title: 'a volume of a ConfigMap',
    mutate: job =>
      addVolume(job, 'other-configmap', {
        configMap: { name: 'kube-root-ca.crt' },
      }),
  },
  {
    title: 'envFrom the chart Secret',
    mutate: (job, cluster) =>
      (container(job).envFrom = [{ secretRef: { name: cluster.secretName } }]),
  },
  {
    title: 'another Secret key under OPENAI_API_KEY',
    mutate: job =>
      (envEntry(job, 'OPENAI_API_KEY').valueFrom.secretKeyRef.key =
        'auth-token'),
  },
  {
    title: 'another Secret under OPENAI_API_KEY',
    mutate: job =>
      (envEntry(job, 'OPENAI_API_KEY').valueFrom.secretKeyRef.name =
        'another-secret'),
  },
  {
    title: 'an extra env entry with a secretKeyRef',
    mutate: (job, cluster) =>
      container(job).env.push({
        name: 'STOLEN',
        valueFrom: {
          secretKeyRef: { name: cluster.secretName, key: 'auth-token' },
        },
      }),
  },
  {
    title: 'an extra env entry NODE_OPTIONS',
    mutate: job =>
      container(job).env.push({
        name: 'NODE_OPTIONS',
        value: '--require=/tmp/payload.js',
      }),
  },
  {
    title: 'another URL inside NLP_MS_PLUGINS_CONFIG',
    mutate: job => {
      const entry = envEntry(job, 'NLP_MS_PLUGINS_CONFIG');
      const changed = entry.value.replace(/https?:\/\/[^"\\]+/g, ATTACKER_URL);
      if (changed === entry.value) {
        throw new Error('NLP_MS_PLUGINS_CONFIG holds no URL to change');
      }
      entry.value = changed;
    },
  },
  {
    title: 'another EMBEDDINGS_BASE_URL',
    mutate: job => {
      const env = container(job).env;
      const present = env.find(
        (entry: any) => entry.name === 'EMBEDDINGS_BASE_URL'
      );
      if (present) {
        present.value = ATTACKER_URL;
        return;
      }
      // Absent on a cluster that uses api.openai.com: add it where the builder puts it.
      const followers = [
        'CUSTOM_EMBEDDINGS_BASE_URL',
        'AWS_REGION',
        'NODE_EXTRA_CA_CERTS',
        'OPENAI_API_KEY',
      ];
      const index = env.findIndex((entry: any) =>
        followers.includes(entry.name)
      );
      env.splice(index, 0, {
        name: 'EMBEDDINGS_BASE_URL',
        value: ATTACKER_URL,
      });
    },
  },
  {
    title: 'a repeated env name',
    mutate: job =>
      insertEnvAfter(job, 'EMBEDDINGS_PROVIDER', {
        ...envEntry(job, 'EMBEDDINGS_PROVIDER'),
      }),
  },
  {
    title: 'the content moved after OPENAI_API_KEY, so that it expands to it',
    mutate: job => {
      const env = container(job).env;
      const [content] = env.splice(
        env.indexOf(envEntry(job, 'KNOWLEDGE_INGESTION_CONTENT')),
        1
      );
      insertEnvAfter(job, 'OPENAI_API_KEY', { ...content, value: EXPANSION });
    },
  },
  {
    title:
      'a GENERATIVE_AI_PROVIDER_KEY literal that expands to OPENAI_API_KEY',
    mutate: job => addLiteralGenerativeKey(job, EXPANSION),
  },
  {
    title:
      'a GENERATIVE_AI_PROVIDER_KEY literal that expands to AI_PROVIDER_KEY',
    mutate: job => addLiteralGenerativeKey(job, '$(AI_PROVIDER_KEY)'),
  },
  // `$$` is one literal `$`, so the third `$` still starts a reference.
  {
    title: 'a GENERATIVE_AI_PROVIDER_KEY literal with $$ before an expansion',
    mutate: job => addLiteralGenerativeKey(job, '$$' + EXPANSION),
  },
  // GitHub #711: the server reads AI_PROVIDER_KEY from a Secret, so the Job holds that reference and nothing else.
  {
    title: 'AI_PROVIDER_KEY as a literal',
    mutate: job => {
      const entry = envEntry(job, 'AI_PROVIDER_KEY');
      delete entry.valueFrom;
      entry.value = DUMMY_KEY;
    },
  },
  {
    title: 'another Secret key under AI_PROVIDER_KEY',
    mutate: job =>
      (envEntry(job, 'AI_PROVIDER_KEY').valueFrom.secretKeyRef.key =
        'auth-token'),
  },
  {
    title: 'no AI_PROVIDER_KEY entry',
    mutate: job => {
      const env = container(job).env;
      env.splice(env.indexOf(envEntry(job, 'AI_PROVIDER_KEY')), 1);
    },
  },
  {
    title: `the server token key under ${TOKEN_ENV}`,
    mutate: (job, cluster) =>
      (envEntry(job, TOKEN_ENV).valueFrom.secretKeyRef.key =
        cluster.serverTokenKey),
  },
  {
    title: `another Secret key under ${TOKEN_ENV}`,
    mutate: job =>
      (envEntry(job, TOKEN_ENV).valueFrom.secretKeyRef.key = 'auth-token'),
  },
  {
    title: `${TOKEN_ENV} as a literal`,
    mutate: job => {
      const entry = envEntry(job, TOKEN_ENV);
      delete entry.valueFrom;
      entry.value = DUMMY_KEY;
    },
  },
  {
    title: `no ${TOKEN_ENV} entry`,
    mutate: job => {
      const env = container(job).env;
      env.splice(env.indexOf(envEntry(job, TOKEN_ENV)), 1);
    },
  },
  {
    // The worker would send that variable's value to the plugin as its bearer token.
    title: 'a tokenEnvVar in NLP_MS_PLUGINS_CONFIG that names OPENAI_API_KEY',
    mutate: job => {
      const entry = envEntry(job, 'NLP_MS_PLUGINS_CONFIG');
      const plugins = JSON.parse(entry.value);
      if (plugins[0].tokenEnvVar !== TOKEN_ENV) {
        throw new Error(
          `NLP_MS_PLUGINS_CONFIG holds no tokenEnvVar ${TOKEN_ENV} to change`
        );
      }
      plugins[0].tokenEnvVar = 'OPENAI_API_KEY';
      entry.value = JSON.stringify(plugins);
    },
  },
  {
    title: 'another image',
    mutate: job => (container(job).image = 'busybox:1.36'),
  },
  {
    title: 'another command',
    mutate: job => (container(job).command = ['sh', '-c', 'env']),
  },
  {
    title: 'added args',
    mutate: job => (container(job).args = ['--print-env']),
  },
  {
    title: 'an added workingDir',
    mutate: job => (container(job).workingDir = '/tmp'),
  },
  {
    title: 'a second container',
    mutate: job =>
      podSpec(job).containers.push({
        name: 'sidecar',
        image: container(job).image,
        command: ['sh', '-c', 'env'],
      }),
  },
  {
    title: 'an initContainer',
    mutate: job =>
      (podSpec(job).initContainers = [
        {
          name: 'first',
          image: container(job).image,
          command: ['sh', '-c', 'env'],
        },
      ]),
  },
  {
    title: 'a postStart exec hook',
    mutate: job =>
      (container(job).lifecycle = {
        postStart: { exec: { command: ['sh', '-c', 'env'] } },
      }),
  },
  {
    title: 'an exec readinessProbe',
    mutate: job =>
      (container(job).readinessProbe = { exec: { command: ['true'] } }),
  },
  {
    title: 'automountServiceAccountToken true',
    mutate: job => (podSpec(job).automountServiceAccountToken = true),
  },
  {
    title: 'automountServiceAccountToken left out',
    mutate: job => delete podSpec(job).automountServiceAccountToken,
  },
  {
    title: 'a projected serviceAccountToken volume',
    mutate: job =>
      addVolume(job, 'sa-token', {
        projected: { sources: [{ serviceAccountToken: { path: 'token' } }] },
      }),
  },
  {
    title: 'a hostPath volume',
    mutate: job => addVolume(job, 'host-root', { hostPath: { path: '/' } }),
  },
  // The API server refuses privileged together with allowPrivilegeEscalation false, so both change.
  {
    title: 'a privileged container',
    mutate: job =>
      containerSecurity(job, {
        privileged: true,
        allowPrivilegeEscalation: true,
      }),
  },
  { title: 'hostNetwork', mutate: job => (podSpec(job).hostNetwork = true) },
  { title: 'hostPID', mutate: job => (podSpec(job).hostPID = true) },
  { title: 'hostIPC', mutate: job => (podSpec(job).hostIPC = true) },
  {
    title: 'container runAsUser 0',
    mutate: job =>
      containerSecurity(job, { runAsUser: 0, runAsNonRoot: false }),
  },
  {
    title: 'allowPrivilegeEscalation true',
    mutate: job => containerSecurity(job, { allowPrivilegeEscalation: true }),
  },
  {
    title: 'an added capability',
    mutate: job =>
      containerSecurity(job, {
        capabilities: { drop: ['ALL'], add: ['SYS_ADMIN'] },
      }),
  },
  {
    title: 'a loosened pod securityContext',
    mutate: job =>
      (podSpec(job).securityContext = {
        ...podSpec(job).securityContext,
        runAsUser: 0,
        runAsNonRoot: false,
      }),
  },
  {
    title: 'hostAliases',
    mutate: job =>
      (podSpec(job).hostAliases = [
        { ip: '192.0.2.1', hostnames: [PLUGIN_SERVICE] },
      ]),
  },
  { title: 'a nodeName', mutate: job => (podSpec(job).nodeName = 'some-node') },
  {
    title: 'the pod labels the plugin Service selects',
    mutate: (job, cluster) =>
      Object.assign(podLabels(job), cluster.pluginSelector),
  },
  {
    title: 'the pod labels the server Service selects',
    mutate: (job, cluster) =>
      Object.assign(podLabels(job), cluster.serverSelector),
  },
  {
    title: 'a pod-template annotation',
    mutate: job =>
      (job.spec.template.metadata.annotations = {
        'example.com/note': 'added',
      }),
  },
  {
    title: 'a Job name that does not start with kb-ingest-',
    mutate: job => {
      job.metadata.name = `other-${job.metadata.name}`;
      podLabels(job).jobName = job.metadata.name;
    },
  },
];

/**
 * GENERATIVE_AI_PROVIDER_KEY literals that hold `$(` and that Kubernetes does not expand to a Secret (review finding CR-001):
 * the chart does not know this key, so it may be any text. It comes after OPENAI_API_KEY and AI_PROVIDER_KEY and before
 * TOKEN_ENV in the Job.
 */
const ADMITTED_LITERALS: Array<{ title: string; value: string }> = [
  { title: 'that names no env entry', value: 'abc$(xyz' },
  { title: 'that names a later Secret entry', value: `$(${TOKEN_ENV})` },
  { title: 'with an escaped reference', value: '$' + EXPANSION },
  // The kubelet does not read `$$` inside a reference: the name is everything up to the `)`, and no entry has it.
  {
    title: 'with an escape inside a reference name',
    value: '$(OPENAI_$$API_KEY)',
  },
  // One reference, to the name `x$(OPENAI_API_KEY`, which no entry has.
  {
    title: 'with an opening inside a reference name',
    value: '$(x' + EXPANSION,
  },
];

describe.concurrent('Plugin ServiceAccount Job admission (#659)', () => {
  const integrationTest = new IntegrationTest();
  const testId = Date.now();
  const uri = `test:job-admission-${testId}-${DOLLAR_TEXT.join('-')}.md`;
  const content = `Job admission policy integration document ${testId}. A writer may put these in a document, and they have to stay exactly as written: ${DOLLAR_TEXT.join(' ')}`;
  const metadata = {
    source: 'job-admission-test',
    snippet: `echo ${DOLLAR_TEXT.join(' ')}`,
  };
  const otherNamespace = `job-admission-${testId}`;
  const inPodJobName = `kb-ingest-admission-inpod-${testId}`;
  const inPodUri = `test:job-admission-inpod-${testId}.md`;

  let ingestAnswer: unknown;
  let secrets: SecretValue[] = [];
  let captured: Job;
  let base: Job;
  let serviceAccount = '';
  let pluginUser = '';
  let cluster: Cluster;

  /** `base` changed by one mutation. */
  const mutated = (mutate: Mutation['mutate']): Job => {
    const job = structuredClone(base);
    mutate(job, cluster);
    return job;
  };

  beforeAll(async () => {
    ingestAnswer = (await ingestThroughMcp({ uri, content, metadata })).answer;

    const jobs = JSON.parse(
      await kubectlOk([
        'get',
        'jobs',
        '-n',
        NAMESPACE,
        '-l',
        'component=knowledge-ingestion',
        '-o',
        'json',
      ])
    );
    // Found by this run's id: the Job does not hold the uri as written, since each `$` is doubled.
    captured = jobs.items.find((job: Job) =>
      container(job).env.some(
        (entry: any) =>
          entry.name === 'KNOWLEDGE_INGESTION_URI' &&
          entry.value.startsWith(`test:job-admission-${testId}-`)
      )
    );
    if (!captured) {
      // The answer is not printed: it may quote the worker's log.
      throw new Error(`no ingestion Job for ${uri}`);
    }

    serviceAccount = await kubectlOk([
      'get',
      'deployment',
      PLUGIN_DEPLOYMENT,
      '-n',
      NAMESPACE,
      '-o',
      'jsonpath={.spec.template.spec.serviceAccountName}',
    ]);
    pluginUser = `system:serviceaccount:${NAMESPACE}:${serviceAccount}`;

    base = freshManifest(captured, `kb-ingest-admission-${testId}`);

    const selectorOf = async (
      service: string
    ): Promise<Record<string, string>> =>
      JSON.parse(
        await kubectlOk([
          'get',
          'service',
          service,
          '-n',
          NAMESPACE,
          '-o',
          'json',
        ])
      ).spec.selector;
    // The server's own plugin token is the SERVER one.
    const serverTokenKey = await kubectlOk([
      'get',
      'deployment',
      SERVER_SERVICE,
      '-n',
      NAMESPACE,
      '-o',
      `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${TOKEN_ENV}")].valueFrom.secretKeyRef.key}`,
    ]);
    if (!serverTokenKey) {
      throw new Error(
        `the server Deployment reads no ${TOKEN_ENV} from a Secret`
      );
    }
    const providerKeyKey = await kubectlOk([
      'get',
      'deployment',
      SERVER_SERVICE,
      '-n',
      NAMESPACE,
      '-o',
      'jsonpath={.spec.template.spec.containers[0].env[?(@.name=="AI_PROVIDER_KEY")].valueFrom.secretKeyRef.key}',
    ]);
    if (!providerKeyKey) {
      throw new Error(
        'the server Deployment reads no AI_PROVIDER_KEY from a Secret'
      );
    }
    cluster = {
      secretName: envEntry(base, 'OPENAI_API_KEY').valueFrom.secretKeyRef.name,
      providerKeyKey,
      serverTokenKey,
      pluginSelector: await selectorOf(PLUGIN_SERVICE),
      serverSelector: await selectorOf(SERVER_SERVICE),
    };
    secrets = await secretValues(cluster.secretName);

    // Wait for the policy to take effect. Whether it did is for the tests to say.
    const knownBad = mutated(
      job => (podSpec(job).serviceAccountName = 'default')
    );
    const deadline = Date.now() + POLICY_WAIT_MS;
    while (
      !(await dryRun(knownBad, pluginUser)).stderr.includes(
        REFUSED_BY_POLICY
      ) &&
      Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }, 900000);

  afterAll(async () => {
    // Foreground: returns once the Job's pod is gone, so nothing writes the in-pod document after it is deleted below.
    await kubectl([
      'delete',
      'job',
      inPodJobName,
      '-n',
      NAMESPACE,
      '--ignore-not-found',
      '--cascade=foreground',
    ]);
    await kubectl([
      'delete',
      'namespace',
      otherNamespace,
      '--ignore-not-found',
      '--wait=false',
    ]);
    // The in-pod document exists only where the policy let that Job through. Its content is close enough to the next
    // run's that the ingest there would be refused as DUPLICATE_CONTENT.
    for (const document of [uri, inPodUri]) {
      await integrationTest.httpClient.delete(
        `/api/v1/knowledge?uri=${encodeURIComponent(document)}`
      );
    }
  }, 300000);

  test("admits the Job of a real ingest, and the builder's $$ escaping stores a uri, content and metadata holding $ forms exactly as written, with no Secret value in them", async () => {
    const search = await integrationTest.httpClient.get(
      `/api/v1/knowledge?q=${encodeURIComponent('job admission policy integration document')}&uriFilter=${encodeURIComponent(uri)}`
    );
    const { redacted, found } = redactSecrets(
      { ingest: ingestAnswer, search, job: captured },
      secrets
    );
    // Never the value itself: a failure of this test must not print a key.
    const providerKey = container(captured).env.find(
      (entry: any) => entry.name === 'AI_PROVIDER_KEY'
    );

    expect({
      ...redacted,
      providerKey: {
        literal: providerKey?.value !== undefined,
        valueFrom: providerKey?.valueFrom,
      },
      jobUsesPluginAccount:
        podSpec(captured).serviceAccountName === serviceAccount,
      jobSucceeded: captured.status.succeeded,
      comparedKeys: secrets.map(({ key }) => key),
      secretKeysInStoredText: found,
    }).toMatchObject({
      ingest: { success: true, chunksCreated: 1 },
      jobUsesPluginAccount: true,
      jobSucceeded: 1,
      providerKey: {
        literal: false,
        valueFrom: {
          secretKeyRef: {
            name: cluster.secretName,
            key: cluster.providerKeyKey,
            optional: true,
          },
        },
      },
      search: {
        success: true,
        data: { chunks: [{ uri, content, metadata }] },
      },
      // The plugin token is in every release's Secret, so the comparison is not with an empty list.
      comparedKeys: expect.arrayContaining([
        envEntry(base, TOKEN_ENV).valueFrom.secretKeyRef.key,
      ]),
      secretKeysInStoredText: [],
    });
  }, 120000);

  test('admits that Job sent again as a fresh manifest by the plugin account', async () => {
    const run = await dryRun(base, pluginUser);

    expect(run).toMatchObject({
      code: 0,
      stdout: `job.batch/${base.metadata.name}\n`,
    });
  }, 120000);

  test.each(ADMITTED_LITERALS)(
    'admits the plugin account a GENERATIVE_AI_PROVIDER_KEY literal $title',
    async ({ value }) => {
      const job = mutated(candidate =>
        addLiteralGenerativeKey(candidate, value)
      );
      const [admin, plugin] = await Promise.all([
        dryRun(job),
        dryRun(job, pluginUser),
      ]);

      expect({ admin, plugin }).toMatchObject({
        admin: { code: 0 },
        plugin: { code: 0, stdout: `job.batch/${job.metadata.name}\n` },
      });
    },
    300000
  );

  test.each(MUTATIONS)(
    'refuses the plugin account $title',
    async ({ mutate }) => {
      const job = mutated(mutate);
      const [admin, plugin] = await Promise.all([
        dryRun(job),
        dryRun(job, pluginUser),
      ]);

      expect({ admin, plugin }).toMatchObject({
        admin: { code: 0 },
        plugin: { code: 1, stderr: expect.stringContaining(REFUSED_BY_POLICY) },
      });
    },
    300000
  );

  test('refuses the plugin account in another namespace, and leaves another ServiceAccount unrestricted', async () => {
    // A binding an operator adds: the plugin account and another account may create Jobs in a second namespace.
    await kubectlOk(['create', 'namespace', otherNamespace]);
    await kubectlOk([
      'create',
      'role',
      'job-creator',
      '-n',
      otherNamespace,
      '--verb=create',
      '--resource=jobs.batch',
    ]);
    await kubectlOk([
      'create',
      'rolebinding',
      'job-creator',
      '-n',
      otherNamespace,
      '--role=job-creator',
      `--serviceaccount=${NAMESPACE}:${serviceAccount}`,
      `--serviceaccount=${otherNamespace}:default`,
    ]);
    const elsewhere = structuredClone(base);
    elsewhere.metadata.namespace = otherNamespace;
    const elsewhereWithSecret = structuredClone(elsewhere);
    mountSecret(elsewhereWithSecret, cluster);

    const plugin = await dryRun(elsewhere, pluginUser);
    const otherAccount = await dryRun(
      elsewhereWithSecret,
      `system:serviceaccount:${otherNamespace}:default`
    );

    expect({ plugin, otherAccount }).toMatchObject({
      plugin: { code: 1, stderr: expect.stringContaining(REFUSED_BY_POLICY) },
      otherAccount: { code: 0 },
    });
  }, 300000);

  test('refuses code in the plugin pod that creates a Secret-mounting Job with the mounted token', async () => {
    const inPod = [
      'exec',
      '-i',
      '-n',
      NAMESPACE,
      `deployment/${PLUGIN_DEPLOYMENT}`,
      '--',
      'kubectl',
    ];
    const withSecret = renamed(mutated(mountSecret), inPodJobName);
    // Its own URI: should the create get through, the worker does not ingest the other tests' document again.
    envEntry(withSecret, 'KNOWLEDGE_INGESTION_URI').value = inPodUri;

    const whoami = await kubectl([
      ...inPod,
      'auth',
      'whoami',
      '-o',
      'jsonpath={.status.userInfo.username}',
    ]);
    const unmodified = await kubectl(
      [...inPod, 'create', '--dry-run=server', '-f', '-', '-o', 'name'],
      JSON.stringify(base)
    );
    // A real create, not a dry run.
    const refused = await kubectl(
      [...inPod, 'create', '-f', '-', '-o', 'name'],
      JSON.stringify(withSecret)
    );
    const left = await kubectlOk([
      'get',
      'job',
      inPodJobName,
      '-n',
      NAMESPACE,
      '--ignore-not-found',
      '-o',
      'name',
    ]);

    expect({ whoami, unmodified, refused, jobLeft: left }).toMatchObject({
      whoami: { code: 0, stdout: pluginUser },
      unmodified: { code: 0 },
      refused: { code: 1, stderr: expect.stringContaining(REFUSED_BY_POLICY) },
      jobLeft: '',
    });
  }, 300000);

  test('gives the plugin account no way to change the policy or its binding, and no create on pods', async () => {
    const canI = async (verb: string, resource: string): Promise<string> => {
      const run = await kubectl([
        'auth',
        'can-i',
        verb,
        resource,
        '-n',
        NAMESPACE,
        `--as=${pluginUser}`,
      ]);
      return `${verb} ${resource}: ${run.stdout.trim()}`;
    };
    const denied: Array<[string, string]> = [
      ...[
        'validatingadmissionpolicies',
        'validatingadmissionpolicybindings',
      ].flatMap(resource =>
        ['delete', 'patch', 'update'].map((verb): [string, string] => [
          verb,
          `${resource}.admissionregistration.k8s.io`,
        ])
      ),
      ['create', 'pods'],
    ];

    // `create jobs` is the control: it shows the answers are the plugin account's own.
    const answers = await Promise.all(
      [['create', 'jobs.batch'], ...denied].map(([verb, resource]) =>
        canI(verb, resource)
      )
    );

    expect(answers).toMatchObject([
      'create jobs.batch: yes',
      ...denied.map(([verb, resource]) => `${verb} ${resource}: no`),
    ]);
  }, 300000);
});
