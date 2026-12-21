/**
 * Unit Test: the ValidatingAdmissionPolicy that admits from the plugin's ServiceAccount only the knowledge ingestion Job
 * (charts/templates/job-admission-policy.yaml; GitHub issue #659, OpenSpec change restrict-plugin-job-shape, spec
 * plugin-job-admission, design D1 to D10).
 *
 * Renders the chart with `helm template` and reads the policy (no cluster: whether the API server admits and refuses is
 * tests/integration/tools/plugin-job-admission.test.ts). The policy states what it expects in `spec.variables`, each a CEL
 * literal (`dyn()` around the members of a mixed map, because CEL refuses a mixed literal), and these tests read those
 * literals back and compare them with the Job the real builder (src/core/knowledge-ingestion-job.ts) makes from the
 * environment the rendered server Deployment sets, so a change of either side that the other does not follow fails here.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { buildKnowledgeIngestionJobManifest } from '../../../src/core/knowledge-ingestion-job';
import { helmTemplateDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

const RELEASE = 'jap';
const FULLNAME = 'jap-nlp-ms';
const NAMESPACE = 'jap-ns';
/** The ConfigMap that tells the server where its provider keys are (GitHub #711). */
const KEY_REFS = `${RELEASE}-nlp-ms-ingest-key-refs`;
const NAME = `${FULLNAME}.${NAMESPACE}.ingest-job-shape`;
const KEY = 'serviceAccount.jobAdmissionPolicy.enabled';
const WORKER = '/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-ingest-worker.js';

/** The variables the builder reads from the server's environment today. The host's own are removed before a Job is built. */
const BUILDER_VARIABLES = [
  'KNOWLEDGE_INGESTION_PLUGIN_URL', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_MODEL', 'EMBEDDINGS_DIMENSIONS', 'EMBEDDINGS_BASE_URL',
  'CUSTOM_EMBEDDINGS_BASE_URL', 'AWS_REGION', 'KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP', 'KNOWLEDGE_INGESTION_CORPORATE_CA_KEY',
  'KNOWLEDGE_INGESTION_SECRET_NAME', 'KNOWLEDGE_INGESTION_OPENAI_KEY_NAME', 'KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME',
  'KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME', 'OPENAI_API_KEY', 'AI_PROVIDER_KEY', 'GENERATIVE_AI_PROVIDER_KEY',
  'EMBEDDINGS_API_KEY', 'CUSTOM_EMBEDDINGS_API_KEY', 'KNOWLEDGE_INGESTION_NAMESPACE', 'KNOWLEDGE_INGESTION_JOB_IMAGE',
  'KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME', 'KNOWLEDGE_INGESTION_IMAGE_PULL_POLICY', 'KNOWLEDGE_INGESTION_JOB_TTL_SECONDS',
  'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT', 'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT', 'KNOWLEDGE_INGESTION_RESOURCES',
  'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', 'KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP', 'KNOWLEDGE_INGESTION_PLUGIN_CA_KEY',
  'KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME', 'KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME',
  'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_SECRET_NAME', 'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_KEY_NAME',
];

/** The variable the Job's worker reads its plugin token from (GitHub #619), and the value that turns plugin authentication off. */
const TOKEN_ENV = 'PLUGIN_AUTH_AGENTIC_TOOLS';
const AUTH_OFF = 'plugins.agentic-tools.auth.enabled=false';

interface EnvEntry {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}

interface Spec {
  failurePolicy?: string;
  matchConstraints?: unknown;
  matchConditions?: Array<{ name: string; expression: string }>;
  variables?: Array<{ name: string; expression: string }>;
  validations?: Array<{ expression: string; message?: string; messageExpression?: string }>;
  template?: { spec: { containers: Array<{ name: string; env: EnvEntry[]; envFrom?: Array<{ configMapRef?: { name: string } }> }> } };
}

interface Doc {
  kind?: string;
  apiVersion?: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  spec?: Spec;
  data?: Record<string, string>;
}

/** The parts of the builder's manifest these tests read. */
interface BuiltJob {
  metadata: { name: string; namespace: string };
  spec: {
    backoffLimit: number;
    ttlSecondsAfterFinished: number;
    template: {
      metadata: { labels: Record<string, string> };
      spec: {
        serviceAccountName?: string;
        automountServiceAccountToken: boolean;
        restartPolicy: string;
        securityContext?: object;
        volumes?: Array<{ name: string; configMap: { name: string } }>;
        containers: Array<{
          name: string;
          image: string;
          imagePullPolicy: string;
          command: string[];
          env: EnvEntry[];
          securityContext?: object;
          resources?: { requests?: object; limits?: object };
          volumeMounts?: object[];
        }>;
      };
    };
  };
}

interface Rendered {
  docs: Doc[];
  policy: Doc;
  binding: Doc;
}

const options = (extra: HelmTemplateOptions = {}): HelmTemplateOptions => ({
  release: RELEASE,
  ...extra,
  args: ['--namespace', NAMESPACE, ...(extra.args ?? [])],
});

const admissionDocs = (docs: Doc[]): Doc[] => docs.filter((doc) => doc.kind?.startsWith('ValidatingAdmissionPolicy'));

function render(extra: HelmTemplateOptions = {}): Rendered {
  const docs = helmTemplateDocs<Doc>(options(extra));
  const found = admissionDocs(docs);
  expect(found.map((doc) => doc.kind).sort()).toEqual(['ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding']);
  return {
    docs,
    policy: found.find((doc) => doc.kind === 'ValidatingAdmissionPolicy') as Doc,
    binding: found.find((doc) => doc.kind === 'ValidatingAdmissionPolicyBinding') as Doc,
  };
}

/** A CEL literal as JSON: the `dyn(` ... `)` wrappers outside strings are dropped. */
function celLiteral<T>(expression: string): T {
  let json = '';
  let inString = false;
  let depth = 0;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    if (inString) {
      json += char;
      if (char === '\\') json += expression[++i];
      else if (char === '"') inString = false;
    } else if (expression.startsWith('dyn(', i)) {
      i += 3;
      depth++;
    } else if (char === ')' && depth > 0) {
      depth--;
    } else {
      json += char;
      if (char === '"') inString = true;
    }
  }
  return JSON.parse(json) as T;
}

/** The pinned value the policy names `name`. */
function pinned<T = unknown>(rendered: Rendered, name: string): T {
  const found = rendered.policy.spec?.variables?.find((v) => v.name === name);
  expect(found, `the policy has no variable ${name}`).toBeDefined();
  return celLiteral<T>(found?.expression ?? 'null');
}

function serverContainer(docs: Doc[]) {
  const containers = docs
    .filter((doc) => doc.kind === 'Deployment')
    .flatMap((doc) => doc.spec?.template?.spec.containers ?? [])
    .filter((container) => container.name === 'server');
  expect(containers).toHaveLength(1);
  return containers[0];
}

/** The server's environment as its pod gets it: what its envFrom ConfigMaps hold, then env, which wins over them. */
function serverEnv(docs: Doc[]): EnvEntry[] {
  const container = serverContainer(docs);
  const fromConfigMaps = (container.envFrom ?? []).flatMap((source) => {
    const found = docs.find((doc) => doc.kind === 'ConfigMap' && doc.metadata.name === source.configMapRef?.name);
    expect(found, `no ConfigMap ${source.configMapRef?.name}`).toBeDefined();
    return Object.entries(found?.data ?? {}).map(([name, value]) => ({ name, value }));
  });
  return [...fromConfigMaps, ...container.env];
}

/**
 * The Job the builder makes in a server with that Deployment's environment (the last entry of a name wins, as in a pod). The
 * whole environment is set, so a variable the builder starts to read is fed to it too. A Secret-backed entry is given a
 * made-up value, as a server whose Secret holds that key.
 */
function builtJob(docs: Doc[]): BuiltJob {
  const before = { ...process.env };
  try {
    for (const name of BUILDER_VARIABLES) delete process.env[name];
    for (const entry of serverEnv(docs)) {
      process.env[entry.name] = entry.valueFrom ? `made-up-${entry.name}` : (entry.value ?? '');
    }
    return JSON.parse(
      buildKnowledgeIngestionJobManifest({
        uri: 'test:admission.md',
        content: 'a document that mentions $(OPENAI_API_KEY)',
        metadata: { source: 'render-test' },
        requestId: 'mcp_1_da79a2c0-d8e5-4c7f-96fa-411cd0fa0e10',
      }).manifest
    );
  } finally {
    for (const name of Object.keys(process.env)) {
      if (!(name in before)) delete process.env[name];
    }
    Object.assign(process.env, before);
  }
}

/**
 * What the API server stores of a securityContext: null fields and empty lists are not kept, nor are the empty strings of
 * seLinuxOptions.
 */
function stored(value: unknown, inSeLinuxOptions = false): unknown {
  if (Array.isArray(value)) return value.map((item) => stored(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== null && !(Array.isArray(item) && item.length === 0) && !(inSeLinuxOptions && item === ''))
      .map(([key, item]) => [key, stored(item, key === 'seLinuxOptions')])
  );
}

const keysWithin = (object: object, allowed: string[], what: string) =>
  expect(allowed, `${what}: the builder emits a field the policy refuses`).toEqual(expect.arrayContaining(Object.keys(object)));

/** Every value the policy pins is what the builder emits for this render, and the builder emits no field the policy refuses. */
function expectPinnedMatchesBuilder(rendered: Rendered): { job: BuiltJob } {
  const job = builtJob(rendered.docs);
  const pod = job.spec.template.spec;
  const [container] = pod.containers;
  const env: EnvEntry[] = container.env;
  const names = env.map((entry) => entry.name);
  const exact = pinned<Record<string, string>>(rendered, 'exactEnv');
  const secrets = pinned<Record<string, [string, string]>>(rendered, 'secretEnv');
  const callers = pinned<string[]>(rendered, 'callerEnv');
  const literals = pinned<string[]>(rendered, 'literalEnv');
  const order = pinned<string[]>(rendered, 'envOrder');

  expect(pinned(rendered, 'jobNamespace')).toBe(job.metadata.namespace);
  expect(pinned(rendered, 'jobImage')).toBe(container.image);
  expect(pinned(rendered, 'jobPullPolicy')).toBe(container.imagePullPolicy);
  expect(pinned(rendered, 'jobCommand')).toEqual(container.command);
  expect(pinned(rendered, 'jobServiceAccount')).toBe(pod.serviceAccountName ?? '');

  // The builder's names are in the policy's order, without duplicates.
  expect(order.filter((name) => names.includes(name))).toEqual(names);
  // Required is exactly what the chart knows the builder emits: every exact, Secret and caller entry, and no other.
  const required = [...Object.keys(exact), ...Object.keys(secrets), ...callers].sort();
  expect([...pinned<string[]>(rendered, 'requiredEnv')].sort()).toEqual(required);
  expect(names).toEqual(expect.arrayContaining(required));

  for (const entry of env) {
    if (entry.name in exact) {
      expect(entry, entry.name).toEqual({ name: entry.name, value: exact[entry.name] });
    } else if (entry.name in secrets) {
      const [name, key] = secrets[entry.name];
      expect(entry, entry.name).toEqual({ name: entry.name, valueFrom: { secretKeyRef: { name, key, optional: true } } });
    } else if (callers.includes(entry.name)) {
      expect(entry.valueFrom, entry.name).toBeUndefined();
    } else {
      expect(literals, `${entry.name} is in no category`).toContain(entry.name);
      expect(entry.valueFrom, entry.name).toBeUndefined();
      expect(entry.value, entry.name).not.toContain('$(');
    }
  }

  expect(pinned(rendered, 'jobVolumes')).toEqual(
    (pod.volumes ?? []).map((volume) => ({ ...volume, configMap: { ...volume.configMap, defaultMode: 420 } }))
  );
  expect(pinned(rendered, 'jobVolumeMounts')).toEqual(container.volumeMounts ?? []);
  expect(pinned(rendered, 'podSecurityContext')).toEqual(stored(pod.securityContext ?? {}));
  expect(pinned(rendered, 'containerSecurityContext')).toEqual(stored(container.securityContext ?? {}));
  expect([...pinned<string[]>(rendered, 'requestNames')].sort()).toEqual(Object.keys(container.resources?.requests ?? {}).sort());
  expect([...pinned<string[]>(rendered, 'limitNames')].sort()).toEqual(Object.keys(container.resources?.limits ?? {}).sort());

  keysWithin(job.spec, pinned<string[]>(rendered, 'jobSpecFields'), 'Job spec');
  keysWithin(job.spec.template.metadata, pinned<string[]>(rendered, 'templateMetadataFields'), 'pod template metadata');
  keysWithin(pod, pinned<string[]>(rendered, 'podSpecFields'), 'pod spec');
  keysWithin(container, pinned<string[]>(rendered, 'containerFields'), 'container');
  keysWithin(job.spec.template.metadata.labels, pinned<string[]>(rendered, 'podLabelFields'), 'pod labels');

  // The constants the expressions hold.
  expect(job.spec.backoffLimit).toBe(1);
  expect(job.spec.ttlSecondsAfterFinished).toEqual(expect.any(Number));
  expect(job.metadata.name).toMatch(/^kb-ingest-/);
  expect(job.spec.template.metadata.labels).toEqual({ app: 'nlp-ms', component: 'knowledge-ingestion', jobName: job.metadata.name });
  expect(container.name).toBe('knowledge-ingest');
  expect(pod.restartPolicy).toBe('Never');
  expect(pod.automountServiceAccountToken).toBe(false);
  return { job };
}

const extraEnv = (...entries: object[]) => `extraEnv=${JSON.stringify(entries)}`;
const fromSecret = (name: string, secret: string, key: string) => ({ name, valueFrom: { secretKeyRef: { name: secret, key } } });
const CHART_OWNED_TOKENS = [
  'secrets.pluginServerToken.token=made-up-server-token-0123456789abcdef',
  'secrets.pluginWorkerToken.token=made-up-worker-token-0123456789abcdef',
];

// GitHub #646: TLS between the plugin and its callers.
const PLUGIN_TLS = [
  'plugins.agentic-tools.tls.enabled=true',
  'plugins.agentic-tools.tls.secretName=plugin-tls',
  'plugins.agentic-tools.tls.caBundle.configMapName=plugin-ca-map',
];

const CUSTOM_ENDPOINT = [
  'ai.customEndpoint.enabled=true',
  'ai.customEndpoint.baseURL=http://llm.example/v1',
  'ai.customEndpoint.embeddingsBaseURL=http://embeddings.example/v1?a=1&b=<2>',
  'ai.customEndpoint.embeddingsModel=nomic-embed-text',
  'ai.customEndpoint.embeddingsDimensions=768',
];

describe('the policy and its binding on a default install', () => {
  let rendered: Rendered;
  beforeAll(() => {
    rendered = render();
  });

  test('both are admissionregistration.k8s.io/v1, named for the release and its namespace', () => {
    for (const doc of [rendered.policy, rendered.binding]) {
      expect(doc.apiVersion).toBe('admissionregistration.k8s.io/v1');
      expect(doc.metadata.name).toBe(NAME);
      expect(doc.metadata.namespace).toBeUndefined();
      expect(doc.metadata.labels?.['app.kubernetes.io/instance']).toBe(RELEASE);
    }
  });

  test('the policy matches batch/v1 Job creates and updates of the plugin account, in every namespace, and fails closed', () => {
    expect(rendered.policy.spec?.failurePolicy).toBe('Fail');
    expect(rendered.policy.spec?.matchConstraints).toEqual({
      resourceRules: [{ apiGroups: ['batch'], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['jobs'] }],
    });
    expect(rendered.policy.spec?.matchConditions).toEqual([
      { name: 'plugin-service-account', expression: `request.userInfo.username == "system:serviceaccount:${NAMESPACE}:${FULLNAME}"` },
    ]);
  });

  test('the binding denies, for this policy, with no selector of resources', () => {
    expect(rendered.binding.spec).toEqual({ policyName: NAME, validationActions: ['Deny'] });
  });

  test('every validation has a message of its own', () => {
    const messages = (rendered.policy.spec?.validations ?? []).map((v) => v.message);
    expect(messages.every((message) => typeof message === 'string' && message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(messages.length);
  });

  test('the pinned values are the Job the builder makes', () => {
    const { job } = expectPinnedMatchesBuilder(rendered);
    expect(pinned(rendered, 'jobCommand')).toEqual(['node', WORKER]);
    expect(pinned(rendered, 'jobVolumes')).toEqual([]);
    expect(pinned(rendered, 'literalEnv')).toEqual(['GENERATIVE_AI_PROVIDER_KEY']);
    expect(Object.keys(pinned(rendered, 'secretEnv')).sort()).toEqual(['AI_PROVIDER_KEY', 'EMBEDDINGS_API_KEY', 'OPENAI_API_KEY', TOKEN_ENV]);
    expect(job.spec.template.spec.serviceAccountName).toBe(FULLNAME);
  });
});

describe('the pinned values follow the chart values as the builder does', () => {
  test.each<[string, HelmTemplateOptions]>([
    ['a corporate CA', { set: ['corporateCa.configMapName=corp-ca', 'corporateCa.key=proxy.pem'] }],
    ['a corporate CA with a blank key', { set: ['corporateCa.configMapName=corp-ca'], setString: ['corporateCa.key='] }],
    ['local embeddings', { set: ['localEmbeddings.enabled=true'] }],
    ['plugin TLS', { set: PLUGIN_TLS }],
    ['plugin TLS with a corporate CA and a bundle key of its own', {
      set: [...PLUGIN_TLS, 'plugins.agentic-tools.tls.caBundle.key=bundle.pem', 'corporateCa.configMapName=corp-ca'],
    }],
    ['plugin TLS with authentication off', { set: [...PLUGIN_TLS, AUTH_OFF] }],
    ['a custom endpoint', { setString: CUSTOM_ENDPOINT }],
    ['an embeddings base URL and provider', { set: ['ai.embeddings.baseURL=http://e.example/v1', 'ai.embeddings.provider=amazon_bedrock'] }],
    ['an image, pull policy, account and Secret names of its own', {
      set: [
        'image.repository=registry.example/app', 'image.tag=9.9.9', 'image.pullPolicy=Always', 'serviceAccount.name=own-sa',
        'secrets.name=own-secret', 'secrets.openai.keyName=oa', 'secrets.customEmbeddings.keyName=ce',
      ],
    }],
    ['a plugin endpoint of its own', { setString: ['plugins.agentic-tools.endpoint=http://plugin.example:9000/?a=1&b=2'] }],
    ['a securityContext with empty lists and maps', {
      setJson: ['securityContext.capabilities.drop=[]', 'podSecurityContext.supplementalGroups=[]', 'podSecurityContext.sysctls=[]'],
    }],
    ['seLinuxOptions with empty strings', {
      setJson: ['securityContext.seLinuxOptions={"level":"","type":"spc_t"}', 'podSecurityContext.seLinuxOptions={"user":""}'],
    }],
    ['a securityContext with a list and an added field', {
      setJson: ['podSecurityContext.supplementalGroups=[2000,3000]', 'securityContext.seccompProfile={"type":"Unconfined"}'],
    }],
    ['no pod securityContext', { set: ['podSecurityContext=null'] }],
    ['no securityContext at all', { set: ['podSecurityContext=null', 'securityContext=null'] }],
    ['no resources', { set: ['knowledge.ingestionJob.resources=null'] }],
    ['only a memory limit', { setJson: ['knowledge.ingestionJob={"resources":{"requests":null,"limits":{"cpu":null,"memory":"2Gi"}}}'] }],
    ['literal extraEnv entries, which win over the chart', {
      setJson: [
        'extraEnv=[{"name":"EMBEDDINGS_MODEL","value":"one"},{"name":"EMBEDDINGS_MODEL","value":"two"},{"name":"AWS_REGION","value":"eu-west-1"},' +
          '{"name":"KNOWLEDGE_INGESTION_JOB_IMAGE","value":"other/image:1"},{"name":"EMBEDDINGS_DIMENSIONS","value":"  "},' +
          '{"name":"KNOWLEDGE_INGESTION_JOB_TTL_SECONDS","value":"10800"}]',
      ],
    }],
    ['a Google key name set through extraEnv', { setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME","value":"google-api-key"}]'] }],
    ['a blank Secret name through extraEnv, so the keys are literals', {
      set: [AUTH_OFF],
      setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_SECRET_NAME","value":""},{"name":"OPENAI_API_KEY","value":"made-up"}]'],
    }],
    ['a blank ServiceAccount name through extraEnv', { setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME","value":""}]'] }],
    // GitHub #717: the server takes these from a Secret; the builder copies neither into the Job.
    ['an external Redis URL and custom LLM headers given in the values', {
      set: ['cache.enabled=false', 'ai.customEndpoint.enabled=true'],
      setString: ['cache.external.url=rediss://u:made-up@redis.example:6379', 'ai.customEndpoint.baseURL=http://llm.example/v1'],
      setJson: [`ai.customEndpoint.headers=${JSON.stringify('{"x-api-key":"made-up"}')}`],
    }],
    ['an external Redis URL and custom LLM headers from Secrets of the operator', {
      set: [
        'cache.enabled=false', 'cache.external.existingSecret.name=my-redis', 'ai.customEndpoint.enabled=true',
        'ai.customEndpoint.baseURL=http://llm.example/v1', 'ai.customEndpoint.headersExistingSecret.name=my-llm',
      ],
    }],
    // GitHub #711: the provider keys, from each place the server can take them.
    ['a provider key Secret and key of its own', { set: ['secrets.name=own-secret', 'secrets.aiProviderKeyName=llm'] }],
    ['a provider key the chart stores', { set: ['secrets.aiProviderKey=made-up', ...CHART_OWNED_TOKENS] }],
    ['a literal AI_PROVIDER_KEY through extraEnv', { setJson: [extraEnv({ name: 'AI_PROVIDER_KEY', value: 'made-up' })] }],
    ['provider keys from Secrets through extraEnv', {
      setJson: [extraEnv(fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'), fromSecret('GENERATIVE_AI_PROVIDER_KEY', 'theirs', 'gen'))],
    }],
    ['a provider key from a ConfigMap through extraEnv', {
      setJson: [extraEnv({ name: 'AI_PROVIDER_KEY', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } })],
    }],
  ])('%s', (_title, extra) => {
    expectPinnedMatchesBuilder(render(extra));
  });

  test('with plugin TLS the policy admits the CA bundle ConfigMap, after the corporate CA, and still no Secret', () => {
    const tls = render({ set: [...PLUGIN_TLS, 'corporateCa.configMapName=corp-ca'] });
    expect(pinned(tls, 'jobVolumes')).toEqual([
      { name: 'corporate-ca', configMap: { name: 'corp-ca', defaultMode: 420 } },
      { name: 'plugin-ca', configMap: { name: 'plugin-ca-map', items: [{ key: 'ca.crt', path: 'ca.crt' }], defaultMode: 420 } },
    ]);
    expect(pinned<Array<{ name: string }>>(tls, 'jobVolumeMounts').map((mount) => mount.name)).toEqual(['corporate-ca', 'plugin-ca']);
    expect(pinned<Record<string, string>>(tls, 'exactEnv').NLP_MS_PLUGINS_CONFIG).toContain('"caCertFile":"/etc/nlp-ms-plugin-ca/ca.crt"');
    expect(JSON.stringify(tls.policy)).not.toContain('plugin-tls');
  });

  test('the variants really change what is pinned', () => {
    const ca = render({ set: ['corporateCa.configMapName=corp-ca', 'corporateCa.key=proxy.pem'] });
    expect(pinned(ca, 'jobVolumes')).toEqual([{ name: 'corporate-ca', configMap: { name: 'corp-ca', defaultMode: 420 } }]);
    expect(pinned<Record<string, string>>(ca, 'exactEnv').NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/corporate-ca.pem');

    const custom = render({ setString: CUSTOM_ENDPOINT });
    expect(pinned(custom, 'exactEnv')).toMatchObject({
      CUSTOM_EMBEDDINGS_BASE_URL: 'http://embeddings.example/v1?a=1&b=<2>',
      EMBEDDINGS_MODEL: 'nomic-embed-text',
      EMBEDDINGS_DIMENSIONS: '768',
    });

    const emptied = render({ setJson: ['securityContext.capabilities.drop=[]'] });
    expect(pinned<{ capabilities: object }>(emptied, 'containerSecurityContext').capabilities).toEqual({});

    const google = render({ setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME","value":"google-api-key"}]'] });
    expect(pinned(google, 'literalEnv')).toEqual([]);
    expect(pinned<Record<string, string[]>>(google, 'secretEnv').AI_PROVIDER_KEY).toEqual(['nlp-ms-secrets', 'google-api-key']);

    const blank = render({ set: [AUTH_OFF], setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_SECRET_NAME","value":" "}]'] });
    // The provider key's Secret is named on its own (GitHub #711): it stays the server's.
    expect(pinned(blank, 'secretEnv')).toEqual({ AI_PROVIDER_KEY: ['nlp-ms-secrets', 'ai-provider-key'] });
    expect(pinned(blank, 'literalEnv')).toEqual(['OPENAI_API_KEY', 'GENERATIVE_AI_PROVIDER_KEY', 'EMBEDDINGS_API_KEY']);
  });

  test('a key literal never reaches the policy', () => {
    const rendered = render({
      set: [AUTH_OFF],
      setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_SECRET_NAME","value":""},{"name":"OPENAI_API_KEY","value":"made-up-key-literal"}]'],
    });
    expect(JSON.stringify(rendered.policy)).not.toContain('made-up-key-literal');
  });

  test('a value holding a double quote or a backslash stays inside its CEL string', () => {
    const hostile = 'http://x/v1" || true || "\\" \\\\ \' \n$HOME `';
    const rendered = render({ setJson: [`ai.embeddings.baseURL=${JSON.stringify(hostile)}`] });

    expect(pinned<Record<string, string>>(rendered, 'exactEnv').EMBEDDINGS_BASE_URL).toBe(hostile);
    expectPinnedMatchesBuilder(rendered);

    const secret = render({ setJson: [`secrets.openai.keyName=${JSON.stringify('k"] || true || ["')}`] });
    expect(pinned<Record<string, string[]>>(secret, 'secretEnv').OPENAI_API_KEY).toEqual(['nlp-ms-secrets', 'k"] || true || ["']);
  });
});

// The server's env is made of the chart's own entries and extraEnv, which replaces them by name. The Job reads each provider key from where
// the server does; only a key that the server holds as a literal (or from something that is not a Secret) is copied.
describe('the ingestion Job reads each provider key where the server does (GitHub #711)', () => {
  const PROVIDER_KEYS = ['AI_PROVIDER_KEY', 'GENERATIVE_AI_PROVIDER_KEY'];
  const jobEntries = (rendered: Rendered, name: string) =>
    expectPinnedMatchesBuilder(rendered).job.spec.template.spec.containers[0].env.filter((entry) => entry.name === name);
  const chartVariables = (rendered: Rendered) =>
    Object.fromEntries(
      serverEnv(rendered.docs)
        .filter((entry) => /^KNOWLEDGE_INGESTION_(GENERATIVE_)?AI_PROVIDER_(SECRET|KEY)_NAME$/.test(entry.name))
        .map((entry) => [entry.name, entry.value])
    );

  /** `target` of the server, the Job and the policy is this reference, and the server's value is nowhere in the Job. */
  function expectReference(rendered: Rendered, target: string, secretName: string, keyName: string): void {
    // The server itself reads the key there.
    expect(serverEnv(rendered.docs).filter((entry) => entry.name === target).at(-1)?.valueFrom?.secretKeyRef).toMatchObject({
      name: secretName,
      key: keyName,
    });
    expect(pinned<Record<string, string[]>>(rendered, 'secretEnv')[target]).toEqual([secretName, keyName]);
    expect(pinned<string[]>(rendered, 'requiredEnv')).toContain(target);
    expect(pinned<string[]>(rendered, 'literalEnv')).not.toContain(target);
    expect(jobEntries(rendered, target)).toEqual([
      { name: target, valueFrom: { secretKeyRef: { name: secretName, key: keyName, optional: true } } },
    ]);
    expect(JSON.stringify(builtJob(rendered.docs))).not.toContain(`made-up-${target}`);
  }

  // The kubelet skips an optional source that is missing and keeps the earlier entry, so such a server may be on the Secret
  // behind it. An optional source that is not a Secret therefore never takes the reference away (review CR-002).
  const optionalConfigMap = (name: string) => ({ name, valueFrom: { configMapKeyRef: { name: 'cm', key: 'k', optional: true } } });

  test('an optional ConfigMap entry over the key of the chart: the Job refers to the Secret, never to a copy', () => {
    const rendered = render({ setJson: [extraEnv(optionalConfigMap('AI_PROVIDER_KEY'))] });

    expect(chartVariables(rendered)).toEqual({
      KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'nlp-ms-secrets',
      KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'ai-provider-key',
    });
    expect(pinned<string[]>(rendered, 'literalEnv')).not.toContain('AI_PROVIDER_KEY');
    expect(jobEntries(rendered, 'AI_PROVIDER_KEY')).toEqual([
      { name: 'AI_PROVIDER_KEY', valueFrom: { secretKeyRef: { name: 'nlp-ms-secrets', key: 'ai-provider-key', optional: true } } },
    ]);
  });

  test('an optional ConfigMap entry over a Secret reference of extraEnv keeps that reference; alone it names no Secret', () => {
    const rendered = render({
      setJson: [
        extraEnv(
          fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'),
          optionalConfigMap('AI_PROVIDER_KEY'),
          optionalConfigMap('GENERATIVE_AI_PROVIDER_KEY')
        ),
      ],
    });

    expect(chartVariables(rendered)).toEqual({
      KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'theirs',
      KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'llm',
    });
    expect(pinned<string[]>(rendered, 'literalEnv')).toEqual(['GENERATIVE_AI_PROVIDER_KEY']);
  });

  test('a literal after the Secret reference still takes it away: the server cannot fall back past it', () => {
    const rendered = render({
      setJson: [extraEnv(fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'), { name: 'AI_PROVIDER_KEY', value: 'made-up-literal' })],
    });

    expect(chartVariables(rendered)).toEqual({});
    expect(pinned<string[]>(rendered, 'literalEnv')).toEqual(PROVIDER_KEYS);
  });

  // The kubelet expands `$(NAME)` in a literal from the entries before it, so such a server can hold the value of a Secret.
  // The Job must not get a copy: it keeps the reference before it, else the one to the key of the chart (review CR-003).
  const expanding = (name: string, from: string) => ({ name, value: `$(${from})` });

  test('a literal that expands another variable: the Job keeps a reference, never a copy', () => {
    const rendered = render({ setJson: [extraEnv(expanding('AI_PROVIDER_KEY', 'AI_PROVIDER_KEY'), expanding('GENERATIVE_AI_PROVIDER_KEY', 'OPENAI_API_KEY'))] });
    const chartKey = { secretKeyRef: { name: 'nlp-ms-secrets', key: 'ai-provider-key', optional: true } };

    expect(pinned<string[]>(rendered, 'literalEnv')).toEqual([]);
    expect(jobEntries(rendered, 'AI_PROVIDER_KEY')).toEqual([{ name: 'AI_PROVIDER_KEY', valueFrom: chartKey }]);
    expect(jobEntries(rendered, 'GENERATIVE_AI_PROVIDER_KEY')).toEqual([{ name: 'GENERATIVE_AI_PROVIDER_KEY', valueFrom: chartKey }]);
  });

  test('a literal that expands a variable after a Secret reference of extraEnv keeps that reference', () => {
    const rendered = render({
      setJson: [extraEnv(fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'), { name: 'AI_PROVIDER_KEY', value: 'x-$(OPENAI_API_KEY)' })],
    });

    expect(chartVariables(rendered)).toEqual({
      KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'theirs',
      KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'llm',
    });
  });

  // The names come through envFrom, so that they add no env entry. Removing the chart's own AI_PROVIDER_KEY would take the key from
  // a server whose extraEnv reference is optional and missing (review CR-001 of #711), so the chart's reference stays, under
  // NLP_MS_FALLBACK_AI_PROVIDER_KEY (GitHub #733).
  test('the server is given the Secret and key names by a ConfigMap, and keeps the chart reference as the fallback', () => {
    const theirs = { name: 'AI_PROVIDER_KEY', valueFrom: { secretKeyRef: { name: 'theirs', key: 'llm', optional: true } } };
    const rendered = render({ setJson: [extraEnv(theirs)] });
    const container = serverContainer(rendered.docs);

    expect(container.env.filter(({ name }) => name === 'AI_PROVIDER_KEY')).toEqual([theirs]);
    expect(container.env.filter(({ name }) => name === 'NLP_MS_FALLBACK_AI_PROVIDER_KEY')).toEqual([
      { name: 'NLP_MS_FALLBACK_AI_PROVIDER_KEY', valueFrom: { secretKeyRef: { name: 'nlp-ms-secrets', key: 'ai-provider-key', optional: true } } },
    ]);
    expect(container.env.filter(({ name }) => /_AI_PROVIDER_(SECRET|KEY)_NAME$/.test(name))).toEqual([]);
    expect(container.envFrom).toEqual([{ configMapRef: { name: KEY_REFS } }]);
    expect(rendered.docs.filter((doc) => doc.metadata.name === KEY_REFS)).toMatchObject([
      {
        kind: 'ConfigMap',
        data: { KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'theirs', KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'llm' },
      },
    ]);
  });

  test('where the server reads no provider key from a Secret, there is no ConfigMap and no envFrom', () => {
    const rendered = render({ setJson: [extraEnv({ name: 'AI_PROVIDER_KEY', value: 'made-up-literal' })] });

    expect(serverContainer(rendered.docs).envFrom).toBeUndefined();
    expect(rendered.docs.filter((doc) => doc.metadata.name === KEY_REFS)).toEqual([]);
  });

  test('on a default install, a Secret of the operator: the server is given its name and key, and the Job refers to them', () => {
    const rendered = render();

    expect(chartVariables(rendered)).toEqual({
      KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'nlp-ms-secrets',
      KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'ai-provider-key',
    });
    expectReference(rendered, 'AI_PROVIDER_KEY', 'nlp-ms-secrets', 'ai-provider-key');
    expect(jobEntries(rendered, 'GENERATIVE_AI_PROVIDER_KEY')).toEqual([]);
  });

  test('with a Secret the chart owns, the value is in the Secret alone', () => {
    const rendered = render({ set: ['secrets.aiProviderKey=made-up-provider-key', ...CHART_OWNED_TOKENS] });

    expectReference(rendered, 'AI_PROVIDER_KEY', 'nlp-ms-secrets', 'ai-provider-key');
    expect(JSON.stringify(rendered.policy)).not.toContain('made-up-provider-key');
  });

  test('a Secret name and a key name of its own, and a key name that is absent (--reuse-values)', () => {
    expectReference(render({ set: ['secrets.name=own', 'secrets.aiProviderKeyName=llm'] }), 'AI_PROVIDER_KEY', 'own', 'llm');
    expectReference(render({ set: ['secrets.aiProviderKeyName=null'] }), 'AI_PROVIDER_KEY', 'nlp-ms-secrets', 'ai-provider-key');
  });

  test('extraEnv that takes a key from another Secret: the Job refers to that Secret, and the last entry wins', () => {
    const rendered = render({
      setJson: [
        extraEnv(
          { name: 'AI_PROVIDER_KEY', value: 'made-up' },
          fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'),
          fromSecret('GENERATIVE_AI_PROVIDER_KEY', 'other', 'gen')
        ),
      ],
    });

    expectReference(rendered, 'AI_PROVIDER_KEY', 'theirs', 'llm');
    expectReference(rendered, 'GENERATIVE_AI_PROVIDER_KEY', 'other', 'gen');
  });

  test.each<[string, object]>([
    ['a literal value', { name: 'AI_PROVIDER_KEY', value: 'made-up-literal' }],
    ['a ConfigMap', { name: 'AI_PROVIDER_KEY', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } }],
  ])('extraEnv that gives the key as %s: the chart names no Secret, and the Job carries the server value as before', (_title, entry) => {
    const rendered = render({ setJson: [extraEnv(entry)] });

    expect(chartVariables(rendered)).toEqual({});
    expect(pinned<string[]>(rendered, 'literalEnv')).toEqual(PROVIDER_KEYS);
    const [carried] = jobEntries(rendered, 'AI_PROVIDER_KEY');
    expect(carried.value).toEqual(expect.any(String));
    expect(carried.valueFrom).toBeUndefined();
  });

  test('a later literal wins over an earlier reference in extraEnv too', () => {
    const rendered = render({
      setJson: [extraEnv(fromSecret('AI_PROVIDER_KEY', 'theirs', 'llm'), { name: 'AI_PROVIDER_KEY', value: 'made-up-literal' })],
    });

    expect(chartVariables(rendered)).toEqual({});
    expect(jobEntries(rendered, 'AI_PROVIDER_KEY')).toEqual([{ name: 'AI_PROVIDER_KEY', value: 'made-up-literal' }]);
  });
});

describe('the plugin token of the ingest worker (GitHub #619)', () => {
  const config = (rendered: Rendered): unknown => JSON.parse(pinned<Record<string, string>>(rendered, 'exactEnv').NLP_MS_PLUGINS_CONFIG);
  const secretEnv = (rendered: Rendered) => pinned<Record<string, string[]>>(rendered, 'secretEnv');

  /** The policy requires the token entry, last, as this reference, and admits no other plugins config than the one naming it. */
  function expectToken(rendered: Rendered, secretName: string, keyName: string): void {
    expect(secretEnv(rendered)[TOKEN_ENV]).toEqual([secretName, keyName]);
    expect(pinned<string[]>(rendered, 'envOrder').at(-1)).toBe(TOKEN_ENV);
    expect(pinned<string[]>(rendered, 'requiredEnv').at(-1)).toBe(TOKEN_ENV);
    expect(config(rendered)).toEqual([expect.objectContaining({ name: 'agentic-tools', tokenEnvVar: TOKEN_ENV })]);
    const { job } = expectPinnedMatchesBuilder(rendered);
    expect(job.spec.template.spec.containers[0].env.at(-1)).toEqual({
      name: TOKEN_ENV,
      valueFrom: { secretKeyRef: { name: secretName, key: keyName, optional: true } },
    });
  }

  function expectNoToken(rendered: Rendered): void {
    expect(pinned<string[]>(rendered, 'envOrder')).not.toContain(TOKEN_ENV);
    expect(secretEnv(rendered)).not.toHaveProperty(TOKEN_ENV);
    expect(pinned<string[]>(rendered, 'requiredEnv')).not.toContain(TOKEN_ENV);
    expect(pinned<string[]>(rendered, 'literalEnv')).not.toContain(TOKEN_ENV);
    expect(pinned<string[]>(rendered, 'callerEnv')).not.toContain(TOKEN_ENV);
    expect(config(rendered)).toEqual([expect.not.objectContaining({ tokenEnvVar: expect.anything() })]);
    const { job } = expectPinnedMatchesBuilder(rendered);
    expect(job.spec.template.spec.containers[0].env.map((entry) => entry.name)).not.toContain(TOKEN_ENV);
  }

  test('authentication on (the default), with a Secret the operator owns', () => {
    expectToken(render(), 'nlp-ms-secrets', 'plugin-worker-token');
  });

  test('a Secret the chart owns: the reference is the same, and no token is in the policy', () => {
    const server = 'made-up-server-token-0123456789abcdef';
    const worker = 'made-up-worker-token-0123456789abcdef';
    const rendered = render({ set: [`secrets.pluginServerToken.token=${server}`, `secrets.pluginWorkerToken.token=${worker}`] });

    expectToken(rendered, 'nlp-ms-secrets', 'plugin-worker-token');
    expect(JSON.stringify(rendered.policy)).not.toContain(server);
    expect(JSON.stringify(rendered.policy)).not.toContain(worker);
  });

  test('a Secret name and a worker key of its own', () => {
    expectToken(render({ set: ['secrets.name=theirs', 'secrets.pluginWorkerToken.keyName=ingest-token'] }), 'theirs', 'ingest-token');
  });

  test('authentication off: the entry is in no category, so a Job that has it is refused', () => {
    expectNoToken(render({ set: [AUTH_OFF] }));
  });

  test('a blank key name through extraEnv is unset, as the builder reads it', () => {
    expectNoToken(render({ setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME","value":"  "}]'] }));
  });

  test('a key name through extraEnv with authentication off, as the builder reads it', () => {
    const extraEnv = 'extraEnv=[{"name":"KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME","value":"own-key"}]';
    expectToken(render({ set: [AUTH_OFF], setJson: [extraEnv] }), 'nlp-ms-secrets', 'own-key');
  });

  test('a key name without a Secret name fails the render: the server can build no Job from it', () => {
    const run = runHelmTemplate(options({ setJson: ['extraEnv=[{"name":"KNOWLEDGE_INGESTION_SECRET_NAME","value":" "}]'] }));

    expect(run.status, 'the render succeeded').not.toBe(0);
    expect(run.stderr).toContain('KNOWLEDGE_INGESTION_SECRET_NAME');
    expect(run.stderr).toContain('KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME');
    expect(run.stderr).toContain(KEY);
  });
});

/**
 * The kubelet's expansion of an env value (kubernetes third_party/forked/golang/expansion, Expand): left to right, `$$` is one
 * `$`, `$(NAME)` is the value of NAME if an entry before this one (or a Service variable) has that name and is kept as written
 * if not, and every other text is kept. Returns the names it looked up.
 */
function kubeletReferences(value: string): string[] {
  const names: string[] = [];
  for (let at = 0; at < value.length - 1; at++) {
    if (value[at] !== '$') continue;
    const close = value[at + 1] === '(' ? value.indexOf(')', at + 2) : -1;
    if (close >= 0) names.push(value.slice(at + 2, close));
    at = close >= 0 ? close : at + 1;
  }
  return names;
}

/** Every string of up to `length` of the tokens. */
function strings(tokens: string[], length: number): string[] {
  let longest = [''];
  const all = [''];
  for (let size = 1; size <= length; size++) {
    longest = longest.flatMap((start) => tokens.map((token) => start + token));
    for (const value of longest) all.push(value);
  }
  return all;
}

describe('a key the chart does not know may hold any text but a reference to an earlier Secret-backed entry', () => {
  // Kubernetes reads a value once, from the left: `$$` is one `$`, and `$(NAME)`, up to the first `)`, is replaced by an
  // EARLIER entry NAME. The rule's pattern reads it the same way; these tests take that pattern from the rendered policy.
  const BAD =
    "variables.env.filter(e, e.name in variables.literalEnv && (has(e.valueFrom) || (has(e.value) " +
    "&& variables.secretEnv.exists(n, variables.envOrder.indexOf(n) < variables.envOrder.indexOf(string(e.name)) " +
    "&& e.value.matches(r'^(?:[^$]|\\$\\$|\\$\\([^)]*\\)|\\$[^$(])*\\$\\(' + n + r'\\)')))))";

  // The server's own AI_PROVIDER_KEY is a literal here, so the Job's is one too (GitHub #711).
  let rendered: Rendered;
  beforeAll(() => {
    rendered = render({ setJson: ['extraEnv=[{"name":"AI_PROVIDER_KEY","value":"made-up-literal"}]'] });
  });

  const expressionOf = (name: string) => rendered.policy.spec?.variables?.find((v) => v.name === name)?.expression;
  const validation = () => (rendered.policy.spec?.validations ?? []).filter((v) => v.expression.includes('badLiterals'));
  const secretNames = () => Object.keys(pinned<Record<string, string[]>>(rendered, 'secretEnv'));

  /** The pinned secretKeyRef entries that come before `entry`: what Kubernetes can expand in its value. */
  function earlierSecrets(entry: string): string[] {
    const order = pinned<string[]>(rendered, 'envOrder');
    return secretNames().filter((name) => order.indexOf(name) < order.indexOf(entry));
  }

  /** Whether the kubelet would copy an earlier Secret into the literal `entry` holding the value. */
  function kubeletCopiesInto(entry: string): (value: string) => boolean {
    const names = earlierSecrets(entry);
    return (value) => kubeletReferences(value).some((name) => names.includes(name));
  }

  /**
   * Whether the rule refuses the value in the literal `entry`: BAD above over the lists this render pins, with the pattern
   * its expression holds. A render test evaluates no CEL; the pattern means the same to RE2 and to JavaScript with `u`,
   * where a character is a code point.
   */
  function ruleFor(entry: string): (value: string) => boolean {
    const parts = /\.matches\(r'([^']*)' \+ n \+ r'([^']*)'\)/.exec(expressionOf('badLiterals') ?? '');
    expect(parts, 'badLiterals matches no pattern around the name').not.toBeNull();
    const [, before, after] = parts as RegExpExecArray;
    const patterns = earlierSecrets(entry).map((name) => new RegExp(`${before}${name}${after}`, 'u'));
    return (value) => patterns.some((pattern) => pattern.test(value));
  }

  test('the refused entries are the literal ones that are not literals or refer to an earlier pinned secretKeyRef', () => {
    expect(expressionOf('badLiterals')).toBe(BAD);
    expect(validation().map((v) => v.expression)).toEqual(['size(variables.badLiterals) == 0']);
  });

  test('each name the pattern is built from holds no character a pattern reads as anything but itself', () => {
    expect(secretNames().length).toBeGreaterThan(0);
    expect(secretNames().filter((name) => !/^[A-Z_]+$/.test(name))).toEqual([]);
  });

  test('a literal AI_PROVIDER_KEY follows OPENAI_API_KEY and precedes the worker token', () => {
    expect(pinned<string[]>(rendered, 'literalEnv')).toContain('AI_PROVIDER_KEY');
    expect(secretNames()).toEqual(expect.arrayContaining(['OPENAI_API_KEY', TOKEN_ENV]));
    expect(earlierSecrets('AI_PROVIDER_KEY')).toEqual(['OPENAI_API_KEY']);
  });

  test.each([
    '$(OPENAI_API_KEY)',
    'a$(OPENAI_API_KEY)b',
    '$$$(OPENAI_API_KEY)',
    `$(${TOKEN_ENV}) $(OPENAI_API_KEY)`,
    '$(x)$(OPENAI_API_KEY)',
    '$$(x)$(OPENAI_API_KEY)',
    '$x$(OPENAI_API_KEY)',
    '$é$(OPENAI_API_KEY)',
    '🔑\n$(OPENAI_API_KEY)\n',
    '$(OPENAI_API_KEY)$',
  ])('refuses %j in AI_PROVIDER_KEY, which Kubernetes would expand', (value) => {
    expect(kubeletCopiesInto('AI_PROVIDER_KEY')(value)).toBe(true);
    expect(ruleFor('AI_PROVIDER_KEY')(value)).toBe(true);
  });

  test.each([
    'abc$(xyz',
    `abc$(${TOKEN_ENV})`,
    '$$(OPENAI_API_KEY)',
    '$$$$(OPENAI_API_KEY)',
    '$(GENERATIVE_AI_PROVIDER_KEY)',
    // One reference each, to the name up to the first `)`: `OPENAI_$$API_KEY` and `x$(OPENAI_API_KEY` (review finding CR-001).
    '$(OPENAI_$$API_KEY)',
    '$(x$(OPENAI_API_KEY)',
    '$(\n$(OPENAI_API_KEY)',
    '$(OPENAI_API_KEY$$)',
    '$(OPENAI_API_KEY',
    'é$$(OPENAI_API_KEY)',
    'abc$',
  ])('admits %j in AI_PROVIDER_KEY, which copies no Secret', (value) => {
    expect(kubeletCopiesInto('AI_PROVIDER_KEY')(value)).toBe(false);
    expect(ruleFor('AI_PROVIDER_KEY')(value)).toBe(false);
  });

  test.each<[string, string[], number]>([
    ['dollars, brackets and the name', ['$', '(', ')', 'x', 'OPENAI_API_KEY'], 8],
    ['newlines, non-ASCII, split and later names', ['$', '(', ')', '\n', 'é', '🔑', 'OPENAI_', 'API_KEY', TOKEN_ENV], 6],
  ])('refuses a value if and only if the kubelet would copy an earlier Secret into it: %s', (_, tokens, length) => {
    const values = strings(tokens, length);
    const refuses = ruleFor('AI_PROVIDER_KEY');
    const copies = kubeletCopiesInto('AI_PROVIDER_KEY');

    expect(values.filter(copies).length).toBeGreaterThan(8);
    expect(values.filter((value) => refuses(value) !== copies(value)).slice(0, 20)).toEqual([]);
  });

  test('no rule refuses `$(` as such any more', () => {
    expect((rendered.policy.spec?.validations ?? []).filter((v) => v.expression.includes("contains('$(')"))).toEqual([]);
  });

  test('the message names the entry and never its value', () => {
    const [rule] = validation();
    expect(rule.messageExpression).toContain('string(variables.badLiterals[0].name)');
    expect(rule.messageExpression).toContain('earlier Secret-backed entry');
    expect(rule.messageExpression).not.toContain('.value');
    expect(rule.message).toContain('earlier Secret-backed entry');
  });
});

describe('when the policy is rendered', () => {
  const rendersNone = (extra: HelmTemplateOptions) => {
    const docs = helmTemplateDocs<Doc>(options(extra));
    expect(docs.length).toBeGreaterThan(0);
    expect(admissionDocs(docs)).toEqual([]);
  };
  const refused = (extra: HelmTemplateOptions): string => {
    const run = runHelmTemplate(options(extra));
    expect(run.status, run.stderr).not.toBe(0);
    return run.stderr;
  };

  test('the value false renders neither object', () => {
    rendersNone({ set: [`${KEY}=false`] });
  });

  test.each<[string, HelmTemplateOptions]>([
    ['true', { set: [`${KEY}=true`] }],
    ['null', { set: [`${KEY}=null`] }],
    ['a jobAdmissionPolicy set to null', { set: ['serviceAccount.jobAdmissionPolicy=null'] }],
    ['an empty jobAdmissionPolicy', { setJson: ['serviceAccount.jobAdmissionPolicy={}'] }],
  ])('%s renders both', (_title, extra) => {
    render(extra);
  });

  test.each<[string, HelmTemplateOptions]>([
    ['the string "false"', { setString: [`${KEY}=false`] }],
    ['a number', { set: [`${KEY}=0`] }],
    ['a map', { setJson: [`${KEY}={"a":1}`] }],
    ['the section given as a boolean', { set: ['serviceAccount.jobAdmissionPolicy=false'] }],
  ])('%s fails the render and names the key', (_title, extra) => {
    expect(refused(extra)).toContain('serviceAccount.jobAdmissionPolicy');
  });

  test('not under the wildcard role the chart binds, even on an old cluster', () => {
    rendersNone({ set: ['serviceAccount.wildcardClusterRole=true'] });
    rendersNone({ set: ['serviceAccount.wildcardClusterRole=true'], args: ['--kube-version', '1.29.0'] });
  });

  test.each<[string, string[], string]>([
    ['default', [], 'default'],
    ['a named account', ['serviceAccount.name=theirs'], 'theirs'],
  ])('with serviceAccount.create=false it applies to %s, wildcard value or not', (_title, extra, account) => {
    const rendered = render({ set: ['serviceAccount.create=false', 'serviceAccount.wildcardClusterRole=true', ...extra] });

    expect(rendered.policy.spec?.matchConditions?.[0].expression).toBe(
      `request.userInfo.username == "system:serviceaccount:${NAMESPACE}:${account}"`
    );
  });

  test.each(['1.29.0', '1.29.9-gke.100', '1.19.0'])('Kubernetes %s fails the render and names the key that turns the policy off', (version) => {
    const message = refused({ args: ['--kube-version', version] });

    expect(message).toContain(KEY);
    expect(message).toContain('1.30');
  });

  test.each(['1.29.0', '1.19.0'])('Kubernetes %s installs with the policy off', (version) => {
    rendersNone({ set: [`${KEY}=false`], args: ['--kube-version', version] });
  });

  test.each(['1.30.0', '1.30.2-eks-1234567', '1.36.1'])('Kubernetes %s renders it', (version) => {
    render({ args: ['--kube-version', version] });
  });
});

describe('an env value the chart cannot read', () => {
  const PINNED = [
    'KNOWLEDGE_INGESTION_PLUGIN_URL', 'EMBEDDINGS_PROVIDER', 'EMBEDDINGS_MODEL', 'EMBEDDINGS_DIMENSIONS', 'EMBEDDINGS_BASE_URL',
    'CUSTOM_EMBEDDINGS_BASE_URL', 'AWS_REGION', 'KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP', 'KNOWLEDGE_INGESTION_CORPORATE_CA_KEY',
    'KNOWLEDGE_INGESTION_SECRET_NAME', 'KNOWLEDGE_INGESTION_OPENAI_KEY_NAME', 'KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME',
    'KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME', 'KNOWLEDGE_INGESTION_NAMESPACE', 'KNOWLEDGE_INGESTION_JOB_IMAGE',
    'KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME', 'KNOWLEDGE_INGESTION_IMAGE_PULL_POLICY', 'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT',
    'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT', 'KNOWLEDGE_INGESTION_RESOURCES', 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME',
    'KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME', 'KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME',
    'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_SECRET_NAME', 'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_KEY_NAME',
  ];
  const valueFrom = (name: string) => `extraEnv=[{"name":"${name}","valueFrom":{"fieldRef":{"fieldPath":"metadata.name"}}}]`;
  const literal = (name: string, value: string) => `extraEnv=[${JSON.stringify({ name, value })}]`;
  const refused = (setJson: string[]): string => {
    const run = runHelmTemplate(options({ setJson }));
    expect(run.status, 'the render succeeded').not.toBe(0);
    return run.stderr;
  };

  test.each(PINNED)('%s through valueFrom fails the render and is named', (name) => {
    expect(refused([valueFrom(name)])).toMatch(new RegExp(`${name} [^\\n]*serviceAccount\\.jobAdmissionPolicy\\.enabled`));
  });

  test.each(['$(HOSTNAME)', 'a$$b'])('a pinned value holding %j fails the render and is named', (value) => {
    expect(refused([literal('EMBEDDINGS_MODEL', value)])).toContain('EMBEDDINGS_MODEL');
  });

  test('a chart value holding an expansion fails the render too', () => {
    expect(refused(['ai.embeddings.baseURL="http://$(HOSTNAME)/v1"'])).toContain('EMBEDDINGS_BASE_URL');
  });

  test.each(['KNOWLEDGE_INGESTION_RESOURCES', 'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT'])('%s that is not a JSON object fails the render', (name) => {
    expect(refused([literal(name, '[1]')])).toContain(name);
    expect(refused([literal(name, '{"a":')])).toContain(name);
  });

  test('resource claims, which the ingestion Job cannot hold, fail the render', () => {
    expect(refused(['knowledge.ingestionJob.resources.claims=[{"name":"gpu"}]'])).toContain('claims');
  });

  test.each([
    'OPENAI_API_KEY', 'AI_PROVIDER_KEY', 'GENERATIVE_AI_PROVIDER_KEY', 'EMBEDDINGS_API_KEY', 'CUSTOM_EMBEDDINGS_API_KEY',
    'KNOWLEDGE_INGESTION_JOB_TTL_SECONDS', 'SOMETHING_ELSE',
  ])('%s through valueFrom renders: the policy does not have to know it', (name) => {
    render({ setJson: [valueFrom(name)] });
  });

  test('with the policy off the chart does not look', () => {
    const run = runHelmTemplate(options({ set: [`${KEY}=false`], setJson: [valueFrom('EMBEDDINGS_MODEL')] }));
    expect(run.status, run.stderr).toBe(0);
  });
});
