/**
 * Unit Tests: Knowledge Ingestion Job Orchestration
 *
 * Covers job manifest generation and the Kubernetes job execution flow.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling.js';
import { isPluginInitialized, invokePluginTool } from '../../../src/core/plugin-registry.js';
import { dummyValue } from '../ci/_helpers/ai-key-provider-cases';
import { newToken } from './_helpers/plugin-credential';
import { CONFLICT_CODES, expectNoHostileContent, hostileConflictError, narrowedOf } from './_helpers/ingest-conflict-payload';
import { kubeletExpand } from './_helpers/kubelet-env-expansion';

describe('KnowledgeIngestionJob', () => {
  const originalEnv = process.env;

  const mockLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations and unconsumed mockResolvedValueOnce
    // entries; reset them so a polling test's mockImplementation (or a leftover
    // queued response) can never leak into the next test.
    vi.mocked(invokePluginTool).mockReset();
    process.env = { ...originalEnv };
    vi.mocked(isPluginInitialized).mockReturnValue(true);
    // Real-timer retry delay for the succeeded-pod lookup -- keep it tiny so
    // these tests don't actually wait out the ~15s production default.
    process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_RETRY_MS = '1';
    // Real-timer poll interval for the Job status poll -- a few milliseconds so
    // no test waits out the 5s production default. Tests that pin the default
    // or a specific interval use fake timers and set or delete this themselves.
    // `process.env` is restored from `originalEnv` in afterEach.
    process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('builds a Kubernetes Job manifest with the expected runtime configuration', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_NAMESPACE = 'dot-ai-test';
    process.env.KNOWLEDGE_INGESTION_IMAGE_PULL_POLICY = 'Always';
    process.env.KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME = 'dot-ai-runner';
    process.env.KNOWLEDGE_INGESTION_SECRET_NAME = 'custom-secrets';
    process.env.KNOWLEDGE_INGESTION_OPENAI_KEY_NAME = 'custom-openai-key';

    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

    const input = {
      content: '# Hello world\n\nThis is a job test document.',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-mode-test.md',
      metadata: { source: 'unit-test', version: 1 },
      requestId: 'req-12345678',
    };

    const { namespace, jobName, manifest } = buildKnowledgeIngestionJobManifest(input);
    const parsed = JSON.parse(manifest);

    expect(namespace).toBe('dot-ai-test');
    expect(jobName).toMatch(/^kb-ingest-/);
    expect(jobName.length).toBeLessThanOrEqual(63);
    expect(parsed).toMatchObject({
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: 'dot-ai-test',
        labels: {
          app: 'nlp-ms',
          component: 'knowledge-ingestion',
          requestId: 'req-12345678',
        },
      },
    });
    expect(parsed.spec.template.spec.serviceAccountName).toBe('dot-ai-runner');

    const container = parsed.spec.template.spec.containers[0];
    expect(container).toMatchObject({
      name: 'knowledge-ingest',
      image: 'dot-ai:test',
      imagePullPolicy: 'Always',
      command: ['node', '/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-ingest-worker.js'],
    });

    const envByName = Object.fromEntries(container.env.map((item: { name: string; value?: string }) => [item.name, item.value]));
    expect(envByName.NLP_MS_PLUGINS_CONFIG).toBe(
      JSON.stringify([
        {
          name: 'agentic-tools',
          url: 'http://agentic-tools.dot-ai.svc.cluster.local:8080',
          required: true,
        },
      ])
    );
    expect(envByName.EMBEDDINGS_PROVIDER).toBe('openai');
    expect(envByName.KNOWLEDGE_INGESTION_URI).toBe(input.uri);
    expect(envByName.KNOWLEDGE_INGESTION_CONTENT).toBe(input.content);
    expect(envByName.KNOWLEDGE_INGESTION_METADATA).toBe(JSON.stringify(input.metadata));
    expect(envByName.KNOWLEDGE_INGESTION_REQUEST_ID).toBe(input.requestId);
    expect(container.env).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'OPENAI_API_KEY',
          valueFrom: {
            secretKeyRef: {
              name: 'custom-secrets',
              key: 'custom-openai-key',
              optional: true,
            },
          },
        }),
      ])
    );
  });

  test('propagates non-default embeddings configuration into the worker manifest', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:9090';
    process.env.KNOWLEDGE_INGESTION_SECRET_NAME = 'embedding-secrets';
    process.env.KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME = 'google-embedding-key';
    process.env.KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME = 'custom-embedding-key';
    process.env.EMBEDDINGS_PROVIDER = 'google';
    process.env.EMBEDDINGS_MODEL = 'gemini-embedding-001';
    process.env.EMBEDDINGS_DIMENSIONS = '768';
    process.env.EMBEDDINGS_BASE_URL = 'https://embeddings.example.com/v1';
    process.env.AWS_REGION = 'ap-southeast-2';

    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

    const { manifest } = buildKnowledgeIngestionJobManifest({
      content: 'Worker env propagation',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/worker-env.md',
      requestId: 'req-google-worker',
    });

    const parsed = JSON.parse(manifest);
    const container = parsed.spec.template.spec.containers[0];
    const envByName = Object.fromEntries(container.env.map((item: { name: string; value?: string }) => [item.name, item.value]));

    expect(envByName.EMBEDDINGS_PROVIDER).toBe('google');
    expect(envByName.EMBEDDINGS_MODEL).toBe('gemini-embedding-001');
    expect(envByName.EMBEDDINGS_DIMENSIONS).toBe('768');
    expect(envByName.EMBEDDINGS_BASE_URL).toBe('https://embeddings.example.com/v1');
    expect(envByName.AWS_REGION).toBe('ap-southeast-2');
    expect(container.env).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'AI_PROVIDER_KEY',
          valueFrom: {
            secretKeyRef: {
              name: 'embedding-secrets',
              key: 'google-embedding-key',
              optional: true,
            },
          },
        }),
        expect.objectContaining({
          name: 'GENERATIVE_AI_PROVIDER_KEY',
          valueFrom: {
            secretKeyRef: {
              name: 'embedding-secrets',
              key: 'google-embedding-key',
              optional: true,
            },
          },
        }),
        expect.objectContaining({
          name: 'EMBEDDINGS_API_KEY',
          valueFrom: {
            secretKeyRef: {
              name: 'embedding-secrets',
              key: 'custom-embedding-key',
              optional: true,
            },
          },
        }),
      ])
    );
  });

  test('mounts the corporate CA ConfigMap and sets NODE_EXTRA_CA_CERTS when configured', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP = 'nlp-ms-corporate-ca';
    process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_KEY = 'corporate-ca.pem';

    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

    const { manifest } = buildKnowledgeIngestionJobManifest({
      content: 'Corporate CA propagation',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/corporate-ca.md',
      requestId: 'req-corporate-ca',
    });

    const parsed = JSON.parse(manifest);
    const podSpec = parsed.spec.template.spec;
    const container = podSpec.containers[0];
    const envByName = Object.fromEntries(container.env.map((item: { name: string; value?: string }) => [item.name, item.value]));

    expect(envByName.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/corporate-ca.pem');
    expect(container.volumeMounts).toEqual([
      {
        name: 'corporate-ca',
        mountPath: '/etc/ssl/certs/corporate-ca.pem',
        subPath: 'corporate-ca.pem',
        readOnly: true,
      },
    ]);
    expect(podSpec.volumes).toEqual([
      {
        name: 'corporate-ca',
        configMap: { name: 'nlp-ms-corporate-ca' },
      },
    ]);
  });

  test('defaults the corporate CA key to corporate-ca.pem when only the ConfigMap name is set', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP = 'nlp-ms-corporate-ca';

    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

    const { manifest } = buildKnowledgeIngestionJobManifest({
      content: 'Corporate CA default key',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/corporate-ca-default.md',
      requestId: 'req-corporate-ca-default',
    });

    const container = JSON.parse(manifest).spec.template.spec.containers[0];
    expect(container.volumeMounts[0].subPath).toBe('corporate-ca.pem');
  });

  test('does NOT set NODE_EXTRA_CA_CERTS or add volumes when corporate CA is not configured', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    delete process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP;
    delete process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_KEY;

    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

    const { manifest } = buildKnowledgeIngestionJobManifest({
      content: 'No corporate CA configured',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/no-corporate-ca.md',
      requestId: 'req-no-corporate-ca',
    });

    const parsed = JSON.parse(manifest);
    const podSpec = parsed.spec.template.spec;
    const container = podSpec.containers[0];
    const envNames = container.env.map((item: { name: string }) => item.name);

    expect(envNames).not.toContain('NODE_EXTRA_CA_CERTS');
    expect(container.volumeMounts).toBeUndefined();
    expect(podSpec.volumes).toBeUndefined();
  });

  // GitHub #646 (OpenSpec change add-plugin-tls, design D7): with plugin TLS on, the chart gives the server the https URL
  // and names the ConfigMap with the CA bundle that the Job's worker verifies the plugin against.
  describe('the plugin CA bundle', () => {
    const build = async (env: Record<string, string>) => {
      Object.assign(process.env, {
        KNOWLEDGE_INGESTION_JOB_IMAGE: 'dot-ai:test',
        KNOWLEDGE_INGESTION_PLUGIN_URL: 'https://rel-agentic-tools.dot-ai.svc.cluster.local:8080',
        KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME: 'plugin-worker-token',
        KNOWLEDGE_INGESTION_SECRET_NAME: 'custom-secrets',
        KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP: '',
        KNOWLEDGE_INGESTION_PLUGIN_CA_KEY: '',
        KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP: '',
        ...env,
      });
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      return buildKnowledgeIngestionJobManifest({ content: 'TLS', uri: 'docs/tls.md', requestId: 'req-tls' }).manifest;
    };
    const pluginsConfig = (manifest: string): string =>
      JSON.parse(manifest).spec.template.spec.containers[0].env.find((entry: { name: string }) => entry.name === 'NLP_MS_PLUGINS_CONFIG').value;
    const corporate = { name: 'corporate-ca', configMap: { name: 'corp' } };
    const corporateMount = { name: 'corporate-ca', mountPath: '/etc/ssl/certs/corporate-ca.pem', subPath: 'corporate-ca.pem', readOnly: true };

    test.each<{ name: string; env: Record<string, string>; key: string; before: { volumes: object[]; mounts: object[] } }>([
      { name: 'alone', env: {}, key: 'ca.crt', before: { volumes: [], mounts: [] } },
      {
        name: 'after the corporate CA, with its own key',
        env: { KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP: 'corp', KNOWLEDGE_INGESTION_PLUGIN_CA_KEY: 'bundle.pem' },
        key: 'bundle.pem',
        before: { volumes: [corporate], mounts: [corporateMount] },
      },
    ])('is named in the worker\'s plugin config and mounted $name', async ({ env, key, before }) => {
      const manifest = await build({ KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP: 'plugin-ca-map', ...env });
      const podSpec = JSON.parse(manifest).spec.template.spec;

      // The key order is what the admission policy states literally.
      expect(pluginsConfig(manifest)).toBe(
        '[{"name":"agentic-tools","url":"https://rel-agentic-tools.dot-ai.svc.cluster.local:8080","required":true,' +
          '"caCertFile":"/etc/nlp-ms-plugin-ca/ca.crt","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}]'
      );
      expect(podSpec.volumes).toEqual([
        ...before.volumes,
        { name: 'plugin-ca', configMap: { name: 'plugin-ca-map', items: [{ key, path: 'ca.crt' }] } },
      ]);
      expect(podSpec.containers[0].volumeMounts).toEqual([
        ...before.mounts,
        { name: 'plugin-ca', mountPath: '/etc/nlp-ms-plugin-ca', readOnly: true },
      ]);
      expect(JSON.stringify(podSpec)).not.toContain('secretName');
    });

    test('unset or blank leaves the manifest as it was, whatever key is named', async () => {
      const without = await build({});
      expect(without).not.toContain('plugin-ca');
      expect(without).not.toContain('caCertFile');
      expect(await build({ KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP: '  ', KNOWLEDGE_INGESTION_PLUGIN_CA_KEY: 'bundle.pem' })).toBe(without);
    });
  });

  // GitHub issue #305 (OpenSpec change keep-kb-failure-evidence-across-ttl-and-redeploy, design D1): production
  // keeps 300 s; only an explicit, valid KNOWLEDGE_INGESTION_JOB_TTL_SECONDS (the test runner sets 10800 through
  // the chart's extraEnv) changes it. Anything Kubernetes would refuse for an int32 falls back to 300, so a bad
  // value can never make a Job unappliable.
  describe('ttlSecondsAfterFinished', () => {
    async function ttlFor(value: string | undefined): Promise<unknown> {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
      if (value === undefined) delete process.env.KNOWLEDGE_INGESTION_JOB_TTL_SECONDS;
      else process.env.KNOWLEDGE_INGESTION_JOB_TTL_SECONDS = value;
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const { manifest } = buildKnowledgeIngestionJobManifest({ content: 'TTL', uri: 'docs/ttl.md', requestId: 'req-ttl' });
      return JSON.parse(manifest).spec.ttlSecondsAfterFinished;
    }

    test.each([
      ['unset', undefined],
      ['empty', ''],
    ])('is 300 when KNOWLEDGE_INGESTION_JOB_TTL_SECONDS is %s', async (_label, value) => {
      expect(await ttlFor(value)).toBe(300);
    });

    test.each(['10800', '1', '2147483647'])('is %s when KNOWLEDGE_INGESTION_JOB_TTL_SECONDS says so', async (value) => {
      expect(await ttlFor(value)).toBe(Number(value));
    });

    test.each(['0', '-5', '1.5', '1e4', ' 600', '600 ', '0600', '+600', 'abc', '2147483648', '99999999999'])(
      'ignores the unusable value %j and keeps 300',
      async (value) => {
        expect(await ttlFor(value)).toBe(300);
      }
    );
  });

  // GitHub issue #584 (OpenSpec change ingest-job-security-context-and-resources, design D1 to D4). The Job is a hand-built
  // manifest the chart does not render, so the chart hands the pod's security context, the container's security context and the
  // container's resources to the server as three JSON env variables, and the builder puts each object on the Job as it is. The
  // samples below are the chart's defaults (charts/values.yaml), but the builder holds no default of its own: an unset, blank or
  // empty variable gives no field, and a value that is not a JSON object fails the ingest before any Job is applied.
  describe('the security context and resources the chart hands the Job', () => {
    const POD_VARIABLE = 'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT';
    const CONTAINER_VARIABLE = 'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT';
    const RESOURCES_VARIABLE = 'KNOWLEDGE_INGESTION_RESOURCES';
    const ALL_VARIABLES = [POD_VARIABLE, CONTAINER_VARIABLE, RESOURCES_VARIABLE];

    const POD_CONTEXT = {
      runAsGroup: 10001,
      runAsNonRoot: true,
      runAsUser: 10001,
      seccompProfile: { type: 'RuntimeDefault' },
    };
    const CONTAINER_CONTEXT = {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      readOnlyRootFilesystem: true,
    };
    const RESOURCES = {
      limits: { cpu: '500m', memory: '1Gi' },
      requests: { cpu: '50m', memory: '128Mi' },
    };

    interface BuiltJob {
      spec: {
        template: {
          spec: {
            securityContext?: unknown;
            containers: Array<{ securityContext?: unknown; resources?: unknown }>;
          };
        };
      };
    }

    const readPodContext = (job: BuiltJob) => job.spec.template.spec.securityContext;
    const readContainerContext = (job: BuiltJob) => job.spec.template.spec.containers[0].securityContext;
    const readResources = (job: BuiltJob) => job.spec.template.spec.containers[0].resources;

    // Each variable, where its object lands on the Job, a valid sample, and a different valid object for the override case.
    const FIELDS = [
      {
        variable: POD_VARIABLE,
        read: readPodContext,
        sample: POD_CONTEXT,
        override: { runAsUser: 20002, runAsNonRoot: true },
      },
      {
        variable: CONTAINER_VARIABLE,
        read: readContainerContext,
        sample: CONTAINER_CONTEXT,
        override: { readOnlyRootFilesystem: false, allowPrivilegeEscalation: false },
      },
      {
        variable: RESOURCES_VARIABLE,
        read: readResources,
        sample: RESOURCES,
        override: { limits: { memory: '2Gi' } },
      },
    ];

    const INPUT = {
      content: 'A security context test document.',
      uri: 'docs/security-context.md',
      requestId: 'req-sec-ctx-1234',
    };

    // The three variables come from the developer's own environment, so each test starts from none of them.
    beforeEach(() => {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
      for (const name of ALL_VARIABLES) delete process.env[name];
    });

    function setVariables(values: Record<string, string | undefined>): void {
      for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    async function build(values: Record<string, string | undefined> = {}) {
      setVariables(values);
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const built = buildKnowledgeIngestionJobManifest(INPUT);
      return { ...built, job: JSON.parse(built.manifest) as BuiltJob };
    }

    async function buildWithNone() {
      return build({ [POD_VARIABLE]: undefined, [CONTAINER_VARIABLE]: undefined, [RESOURCES_VARIABLE]: undefined });
    }

    const ALL_THREE_SET = {
      [POD_VARIABLE]: JSON.stringify(POD_CONTEXT),
      [CONTAINER_VARIABLE]: JSON.stringify(CONTAINER_CONTEXT),
      [RESOURCES_VARIABLE]: JSON.stringify(RESOURCES),
    };

    test('puts the pod context, the container context and the resources on the Job, each as the JSON object it was given', async () => {
      const { job } = await build(ALL_THREE_SET);

      expect(readPodContext(job)).toEqual(POD_CONTEXT);
      expect(readContainerContext(job)).toEqual(CONTAINER_CONTEXT);
      expect(readResources(job)).toEqual(RESOURCES);
      // A numeric ID stays a number: Kubernetes rejects a quoted runAsUser.
      expect(readPodContext(job)).toMatchObject({ runAsUser: 10001, runAsGroup: 10001 });
      expect(typeof (readPodContext(job) as { runAsUser: unknown }).runAsUser).toBe('number');
    });

    test('adds a security context only to the pod and the container, and resources only to the container', async () => {
      const set = await build(ALL_THREE_SET);
      expect(set.manifest.split('"securityContext"')).toHaveLength(3);
      expect(set.manifest.split('"resources"')).toHaveLength(2);

      const none = await buildWithNone();
      expect(none.manifest).not.toContain('securityContext');
      expect(none.manifest).not.toContain('resources');
    });

    test('changes nothing else in the Job when the three variables are set', async () => {
      process.env.KNOWLEDGE_INGESTION_NAMESPACE = 'dot-ai-test';
      process.env.KNOWLEDGE_INGESTION_IMAGE_PULL_POLICY = 'Always';
      process.env.KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME = 'dot-ai-runner';
      process.env.KNOWLEDGE_INGESTION_JOB_TTL_SECONDS = '900';
      process.env.KNOWLEDGE_INGESTION_SECRET_NAME = 'custom-secrets';
      process.env.KNOWLEDGE_INGESTION_OPENAI_KEY_NAME = 'custom-openai-key';

      const without = await buildWithNone();
      const withAll = await build(ALL_THREE_SET);

      expect(withAll.jobName).toBe(without.jobName);
      expect(withAll.namespace).toBe('dot-ai-test');
      expect(withAll.job).toMatchObject({
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: withAll.jobName,
          namespace: 'dot-ai-test',
          labels: { app: 'nlp-ms', component: 'knowledge-ingestion', requestId: INPUT.requestId },
        },
        spec: {
          backoffLimit: 1,
          ttlSecondsAfterFinished: 900,
          template: {
            metadata: { labels: { app: 'nlp-ms', component: 'knowledge-ingestion', jobName: withAll.jobName } },
            spec: {
              restartPolicy: 'Never',
              serviceAccountName: 'dot-ai-runner',
              containers: [{ name: 'knowledge-ingest', image: 'dot-ai:test', imagePullPolicy: 'Always' }],
            },
          },
        },
      });

      // Take the three fields away and what is left is the Job built without them: the env, the labels, every other field.
      const stripped = JSON.parse(withAll.manifest) as BuiltJob;
      delete stripped.spec.template.spec.securityContext;
      delete stripped.spec.template.spec.containers[0].securityContext;
      delete stripped.spec.template.spec.containers[0].resources;
      expect(stripped).toEqual(without.job);
    });

    test('keeps the corporate CA volume and mount next to the security context and resources', async () => {
      process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP = 'corporate-ca-bundle';
      process.env.KNOWLEDGE_INGESTION_CORPORATE_CA_KEY = 'bundle.pem';

      const { job } = await build(ALL_THREE_SET);
      const podSpec = job.spec.template.spec as unknown as Record<string, unknown>;
      const container = job.spec.template.spec.containers[0] as unknown as Record<string, unknown>;

      expect(podSpec.volumes).toEqual([{ name: 'corporate-ca', configMap: { name: 'corporate-ca-bundle' } }]);
      expect(container.volumeMounts).toEqual([
        {
          name: 'corporate-ca',
          mountPath: '/etc/ssl/certs/corporate-ca.pem',
          subPath: 'bundle.pem',
          readOnly: true,
        },
      ]);
      expect(container.env).toEqual(
        expect.arrayContaining([{ name: 'NODE_EXTRA_CA_CERTS', value: '/etc/ssl/certs/corporate-ca.pem' }])
      );
      expect(podSpec.securityContext).toEqual(POD_CONTEXT);
      expect(container.securityContext).toEqual(CONTAINER_CONTEXT);
      expect(container.resources).toEqual(RESOURCES);
    });

    // A value is not ours to repair or complete: what the chart renders is what the Job gets, however it differs from the
    // chart's defaults, and nothing the chart left out is added.
    const BAD_VALUES: Array<[string, string]> = [
      ['malformed JSON', '{"runAsUser":'],
      ['an array', '[]'],
      ['a JSON string', '"x"'],
      ['null', 'null'],
      ['a number', '5'],
      ['true', 'true'],
      ['text that looks like a credential', 'sk-test-SECRET-12345'],
    ];

    describe.each(FIELDS)('$variable', ({ variable, read, sample, override }) => {
      const others = ALL_VARIABLES.filter((name) => name !== variable);

      test('is the only variable that adds its field', async () => {
        const { job } = await build({ [variable]: JSON.stringify(sample) });

        expect(read(job)).toEqual(sample);
        const fieldsPresent = FIELDS.filter((field) => field.read(job) !== undefined).map((field) => field.variable);
        expect(fieldsPresent).toEqual([variable]);
      });

      test('passes a different object through as given, with no default merged in', async () => {
        const { job } = await build({ [variable]: JSON.stringify(override) });

        expect(read(job)).toEqual(override);
      });

      test.each([
        ['unset', undefined],
        ['empty', ''],
        ['blank', '   '],
        ['an empty object', '{}'],
      ])('gives no field, and the Job built without it, when it is %s', async (_label, value) => {
        const without = await buildWithNone();
        const { job, manifest } = await build({ [variable]: value });

        expect(read(job)).toBeUndefined();
        expect(job).toEqual(without.job);
        expect(manifest).toBe(without.manifest);
      });

      test.each(BAD_VALUES)('rejects %s, naming the variable and not repeating the value', async (_label, value) => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
        // The other two variables are valid, so the error is this one's.
        const valid = Object.fromEntries(
          FIELDS.filter((field) => others.includes(field.variable)).map((field) => [field.variable, JSON.stringify(field.sample)])
        );
        setVariables({ ...valid, [variable]: value });
        const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');

        let failure: unknown;
        try {
          buildKnowledgeIngestionJobManifest(INPUT);
        } catch (error) {
          failure = error;
        }

        expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
        const message = (failure as Error).message;
        expect(message).toBe(`${variable} must be a JSON object`);
        expect(message).not.toContain(value);
        // The parser's own message quotes the text it could not read; the error carries none of it.
        let parserMessage: string | undefined;
        try {
          JSON.parse(value);
        } catch (error) {
          parserMessage = (error as Error).message;
        }
        if (parserMessage) expect(message).not.toContain(parserMessage);
        expect(message).not.toMatch(/Unexpected|not valid|position \d/i);
      });

      test.each(BAD_VALUES)(
        'makes the ingest fail for %s before any Job is applied, with nothing logged about the value',
        async (_label, value) => {
          const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
          const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
          setVariables({ [variable]: value });

          const failure = await runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger).then(
            () => undefined,
            (error: unknown) => error
          );

          expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
          expect((failure as Error).message).toBe(`${variable} must be a JSON object`);
          expect(vi.mocked(invokePluginTool)).not.toHaveBeenCalled();
          // Each logged call on its own: a run that logged nothing has no text to hold the value (`[]` is in an empty list's JSON).
          const loggedCalls = [
            ...mockLogger.debug.mock.calls,
            ...mockLogger.info.mock.calls,
            ...mockLogger.warn.mock.calls,
            ...mockLogger.error.mock.calls,
          ];
          for (const call of loggedCalls) {
            expect(JSON.stringify(call)).not.toContain(value);
          }
        }
      );
    });

    test('the runner applies the Job with the context and the resources when all three variables are good', async () => {
      const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
      setVariables(ALL_THREE_SET);
      // The control for the refusals above: the same call does reach kubectl_apply when the values are good. The apply is
      // made to fail so the run ends there.
      vi.mocked(invokePluginTool).mockRejectedValueOnce(new Error('apply stopped by the test'));

      await expect(runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger)).rejects.toThrow(
        'apply stopped by the test'
      );

      expect(vi.mocked(invokePluginTool)).toHaveBeenCalledTimes(1);
      const [plugin, tool, params] = vi.mocked(invokePluginTool).mock.calls[0] as [string, string, { manifest: string }];
      expect([plugin, tool]).toEqual(['agentic-tools', 'kubectl_apply']);
      const applied = JSON.parse(params.manifest) as BuiltJob;
      expect(readPodContext(applied)).toEqual(POD_CONTEXT);
      expect(readContainerContext(applied)).toEqual(CONTAINER_CONTEXT);
      expect(readResources(applied)).toEqual(RESOURCES);
    });
  });

  // GitHub issue #618 (OpenSpec change ingest-job-no-service-account-token, requirement "The ingestion Job's pod mounts no
  // ServiceAccount token"). The Job runs as the chart's ServiceAccount, which can create and delete Jobs and read pods and their
  // logs in the release namespace, read four named cluster objects and, with serviceAccount.wildcardClusterRole=true, change any
  // object in the cluster (#642), and the worker never calls the Kubernetes API, so the pod must not get that account's token:
  // the field is on the pod spec, always, and `serviceAccountName` stays so the account's imagePullSecrets still apply.
  describe('the ServiceAccount token is not mounted into the Job pod', () => {
    const SERVICE_ACCOUNT_VARIABLE = 'KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME';
    // Every environment variable the builder reads for the pod; each test starts from none of them.
    const POD_VARIABLES = [
      SERVICE_ACCOUNT_VARIABLE,
      'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT',
      'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT',
      'KNOWLEDGE_INGESTION_RESOURCES',
      'KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP',
      'KNOWLEDGE_INGESTION_CORPORATE_CA_KEY',
    ];

    const INPUT = {
      content: 'A service account token test document.',
      uri: 'docs/no-token.md',
      requestId: 'req-no-token-1234',
    };

    interface BuiltPod {
      spec: {
        template: {
          spec: Record<string, unknown> & {
            automountServiceAccountToken?: unknown;
            serviceAccountName?: unknown;
            containers: Array<Record<string, unknown>>;
          };
        };
      };
    }

    beforeEach(() => {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
      for (const name of POD_VARIABLES) delete process.env[name];
    });

    async function buildPod(values: Record<string, string> = {}) {
      Object.assign(process.env, values);
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const built = buildKnowledgeIngestionJobManifest(INPUT);
      const job = JSON.parse(built.manifest) as BuiltPod;
      return { ...built, job, podSpec: job.spec.template.spec };
    }

    test('sets automountServiceAccountToken to the boolean false on the pod and keeps the service account name', async () => {
      const { podSpec } = await buildPod({ [SERVICE_ACCOUNT_VARIABLE]: 'nlp-ms' });

      expect(podSpec.automountServiceAccountToken).toBe(false);
      expect(podSpec.serviceAccountName).toBe('nlp-ms');
    });

    test('sets it with no service account name too (a server started outside the chart)', async () => {
      const unset = await buildPod();
      expect(unset.podSpec.automountServiceAccountToken).toBe(false);
      expect(unset.podSpec).not.toHaveProperty('serviceAccountName');

      const blank = await buildPod({ [SERVICE_ACCOUNT_VARIABLE]: '   ' });
      expect(blank.podSpec.automountServiceAccountToken).toBe(false);
      expect(blank.podSpec).not.toHaveProperty('serviceAccountName');
    });

    test('sets it when the security context, the resources and the corporate CA are set as well', async () => {
      const { podSpec } = await buildPod({
        [SERVICE_ACCOUNT_VARIABLE]: 'dot-ai-runner',
        KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT: JSON.stringify({ runAsNonRoot: true, runAsUser: 10001 }),
        KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT: JSON.stringify({ readOnlyRootFilesystem: true }),
        KNOWLEDGE_INGESTION_RESOURCES: JSON.stringify({ limits: { memory: '1Gi' } }),
        KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP: 'corporate-ca-bundle',
      });

      expect(podSpec.automountServiceAccountToken).toBe(false);
      expect(podSpec.serviceAccountName).toBe('dot-ai-runner');
      expect(podSpec.securityContext).toEqual({ runAsNonRoot: true, runAsUser: 10001 });
      expect(podSpec.volumes).toEqual([{ name: 'corporate-ca', configMap: { name: 'corporate-ca-bundle' } }]);
    });

    test('adds no other field to the pod spec: with the service account set, the pod spec has exactly these keys', async () => {
      const { podSpec } = await buildPod({ [SERVICE_ACCOUNT_VARIABLE]: 'nlp-ms' });

      expect(Object.keys(podSpec).sort()).toEqual(
        ['automountServiceAccountToken', 'containers', 'restartPolicy', 'serviceAccountName'].sort()
      );
      expect(podSpec.restartPolicy).toBe('Never');
    });

    test('is on the pod spec only, once: not on the container, not elsewhere in the Job', async () => {
      const { manifest, job, podSpec } = await buildPod({ [SERVICE_ACCOUNT_VARIABLE]: 'nlp-ms' });

      expect(manifest.split('"automountServiceAccountToken"')).toHaveLength(2);
      expect(podSpec.containers[0]).not.toHaveProperty('automountServiceAccountToken');
      expect(job.spec).not.toHaveProperty('automountServiceAccountToken');
    });

    test('is not configuration: no environment variable turns it on', async () => {
      const { podSpec } = await buildPod({
        [SERVICE_ACCOUNT_VARIABLE]: 'nlp-ms',
        KNOWLEDGE_INGESTION_AUTOMOUNT_SERVICE_ACCOUNT_TOKEN: 'true',
        AUTOMOUNT_SERVICE_ACCOUNT_TOKEN: 'true',
        KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_TOKEN: 'true',
      });

      expect(podSpec.automountServiceAccountToken).toBe(false);
    });

    test('puts the field in the manifest the runner applies', async () => {
      const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
      process.env.KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME = 'nlp-ms';
      // The apply is made to fail so the run ends there; the manifest it was given is what is read.
      vi.mocked(invokePluginTool).mockRejectedValueOnce(new Error('apply stopped by the test'));

      await expect(runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger)).rejects.toThrow(
        'apply stopped by the test'
      );

      const [plugin, tool, params] = vi.mocked(invokePluginTool).mock.calls[0] as [string, string, { manifest: string }];
      expect([plugin, tool]).toEqual(['agentic-tools', 'kubectl_apply']);
      const applied = JSON.parse(params.manifest) as BuiltPod;
      expect(applied.spec.template.spec.automountServiceAccountToken).toBe(false);
      expect(applied.spec.template.spec.serviceAccountName).toBe('nlp-ms');
    });
  });

  // GitHub issue #619 (OpenSpec change authenticate-plugin-execute-calls, design D6, requirement "The knowledge ingestion Job
  // gets the worker token by secret reference only"). The plugin wants a bearer token on POST /execute, and the Job's worker
  // is a caller: it gets the worker credential from the Secret by reference, never as a value. The server learns the key name
  // from KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME. No token is printed: the token of each test is made at run time and every
  // assertion about it is a comparison of booleans.
  describe('the plugin credential the Job worker gets (#619)', () => {
    const KEY_NAME_VARIABLE = 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME';
    const SECRET_NAME_VARIABLE = 'KNOWLEDGE_INGESTION_SECRET_NAME';
    const TOKEN_VARIABLE = 'PLUGIN_AUTH_AGENTIC_TOOLS';
    const PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    // A key name no other test uses, so a copy of it into an error is found by a plain substring test.
    const KEY_NAME = 'worker-key-Zq7Kx9Wv3Pm2';
    const SECRET_NAME = 'release-secrets-Hn5Bt8Lc4Dy1';
    const FIXED_ERROR = `${SECRET_NAME_VARIABLE} is required when ${KEY_NAME_VARIABLE} is set`;

    const INPUT = {
      content: 'A plugin credential test document.',
      uri: 'docs/plugin-credential.md',
      requestId: 'req-plugin-credential-1234',
    };

    interface BuiltCredentialJob {
      spec: {
        template: {
          spec: {
            containers: Array<{ env: Array<{ name: string; value?: string; valueFrom?: unknown }> }>;
          };
        };
      };
    }

    beforeEach(() => {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = PLUGIN_URL;
      for (const name of [KEY_NAME_VARIABLE, SECRET_NAME_VARIABLE, TOKEN_VARIABLE]) delete process.env[name];
    });

    function setVariables(values: Record<string, string | undefined>): void {
      for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    async function build(values: Record<string, string | undefined> = {}) {
      setVariables(values);
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const built = buildKnowledgeIngestionJobManifest(INPUT);
      const job = JSON.parse(built.manifest) as BuiltCredentialJob;
      const env = job.spec.template.spec.containers[0].env;
      const pluginsConfig = JSON.parse(env.find((entry) => entry.name === 'NLP_MS_PLUGINS_CONFIG')?.value ?? 'null') as unknown;
      return { ...built, job, env, pluginsConfig };
    }

    /** What the builder throws for these values, or undefined when it does not throw. */
    async function failureOf(values: Record<string, string | undefined>): Promise<unknown> {
      setVariables(values);
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      try {
        buildKnowledgeIngestionJobManifest(INPUT);
      } catch (error) {
        return error;
      }
      return undefined;
    }

    const CONFIGURED = { [KEY_NAME_VARIABLE]: KEY_NAME, [SECRET_NAME_VARIABLE]: SECRET_NAME };

    test('names tokenEnvVar in the plugin configuration and gives the container the variable as a secretKeyRef with no value', async () => {
      const { env, pluginsConfig } = await build(CONFIGURED);

      expect(pluginsConfig).toEqual([{ name: 'agentic-tools', url: PLUGIN_URL, required: true, tokenEnvVar: TOKEN_VARIABLE }]);
      const entries = env.filter((entry) => entry.name === TOKEN_VARIABLE);
      expect(entries).toEqual([
        { name: TOKEN_VARIABLE, valueFrom: { secretKeyRef: { name: SECRET_NAME, key: KEY_NAME, optional: true } } },
      ]);
      expect(entries[0]).not.toHaveProperty('value');
    });

    test('the secretKeyRef is optional, so a Secret without the key never keeps the pod from starting (the worker then fails loudly on the empty variable)', async () => {
      const { env } = await build(CONFIGURED);
      const entry = env.find((item) => item.name === TOKEN_VARIABLE) as { valueFrom: { secretKeyRef: { optional?: boolean } } };

      expect(entry.valueFrom.secretKeyRef.optional).toBe(true);
    });

    test('adds nothing but that env entry and that one field: with the key name set, the Job is the one built without it, plus the two', async () => {
      process.env.KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME = 'dot-ai-runner';
      process.env.KNOWLEDGE_INGESTION_OPENAI_KEY_NAME = 'custom-openai-key';
      const without = await build({ [SECRET_NAME_VARIABLE]: SECRET_NAME });
      const withKey = await build(CONFIGURED);

      const strip = (built: Awaited<ReturnType<typeof build>>) => {
        const copy = JSON.parse(built.manifest) as BuiltCredentialJob;
        const container = copy.spec.template.spec.containers[0];
        container.env = container.env
          .filter((entry) => entry.name !== TOKEN_VARIABLE)
          .map((entry) =>
            entry.name === 'NLP_MS_PLUGINS_CONFIG'
              ? {
                  ...entry,
                  value: JSON.stringify(
                    (JSON.parse(entry.value as string) as Array<Record<string, unknown>>).map(({ tokenEnvVar: _removed, ...rest }) => rest)
                  ),
                }
              : entry
          );
        return copy;
      };
      expect(strip(withKey)).toEqual(without.job);
      expect(withKey.env.length).toBe(without.env.length + 1);
    });

    test('uses the key name and the Secret name it is given, whatever they are', async () => {
      const { env } = await build({ [KEY_NAME_VARIABLE]: 'other-worker-key', [SECRET_NAME_VARIABLE]: 'other-secrets' });

      expect(env.find((entry) => entry.name === TOKEN_VARIABLE)).toEqual({
        name: TOKEN_VARIABLE,
        valueFrom: { secretKeyRef: { name: 'other-secrets', key: 'other-worker-key', optional: true } },
      });
    });

    describe('a literal of the variable in the server own environment', () => {
      let literal: string;

      beforeEach(() => {
        literal = newToken();
      });

      test('appears nowhere in the manifest when the key name and the Secret name are set, and the entry is still the reference', async () => {
        const { manifest, env } = await build({ ...CONFIGURED, [TOKEN_VARIABLE]: literal });

        expect(manifest.includes(literal)).toBe(false);
        expect(env.find((entry) => entry.name === TOKEN_VARIABLE)).toEqual({
          name: TOKEN_VARIABLE,
          valueFrom: { secretKeyRef: { name: SECRET_NAME, key: KEY_NAME, optional: true } },
        });
      });

      test('appears nowhere in the manifest when the key name is unset either, and no token entry is added', async () => {
        const { manifest, env, pluginsConfig } = await build({ [SECRET_NAME_VARIABLE]: SECRET_NAME, [TOKEN_VARIABLE]: literal });

        expect(manifest.includes(literal)).toBe(false);
        expect(env.some((entry) => entry.name === TOKEN_VARIABLE)).toBe(false);
        expect(pluginsConfig).toEqual([{ name: 'agentic-tools', url: PLUGIN_URL, required: true }]);
      });

      test('never becomes a plaintext env value when the Secret name is missing: the ingest fails instead (no fallback to a copy of the value)', async () => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
        const failure = await failureOf({ [KEY_NAME_VARIABLE]: KEY_NAME, [TOKEN_VARIABLE]: literal });

        expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
        expect(((failure as Error).message).includes(literal)).toBe(false);
      });

      test('appears in nothing the runner sends to kubectl_apply or logs', async () => {
        const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
        setVariables({ ...CONFIGURED, [TOKEN_VARIABLE]: literal });
        vi.mocked(invokePluginTool).mockRejectedValueOnce(new Error('apply stopped by the test'));

        await expect(runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger)).rejects.toThrow('apply stopped by the test');

        expect(vi.mocked(invokePluginTool)).toHaveBeenCalledTimes(1);
        const [plugin, tool, params] = vi.mocked(invokePluginTool).mock.calls[0] as [string, string, { manifest: string }];
        expect([plugin, tool]).toEqual(['agentic-tools', 'kubectl_apply']);
        // The whole request, not only its manifest field.
        expect(JSON.stringify(vi.mocked(invokePluginTool).mock.calls).includes(literal)).toBe(false);
        const applied = JSON.parse(params.manifest) as BuiltCredentialJob;
        expect(applied.spec.template.spec.containers[0].env.find((entry) => entry.name === TOKEN_VARIABLE)).toEqual({
          name: TOKEN_VARIABLE,
          valueFrom: { secretKeyRef: { name: SECRET_NAME, key: KEY_NAME, optional: true } },
        });
        const logged = [
          ...mockLogger.debug.mock.calls,
          ...mockLogger.info.mock.calls,
          ...mockLogger.warn.mock.calls,
          ...mockLogger.error.mock.calls,
        ];
        expect(logged.some((call) => JSON.stringify(call).includes(literal))).toBe(false);
      });
    });

    describe('the key name set and the Secret name not', () => {
      test.each([
        ['unset', undefined],
        ['empty', ''],
        ['blank', '   '],
      ])('throws KnowledgeIngestionJobError with fixed text when the Secret name is %s, and the text holds neither value', async (_label, secretName) => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
        const failure = await failureOf({ [KEY_NAME_VARIABLE]: KEY_NAME, [SECRET_NAME_VARIABLE]: secretName });

        expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
        const message = (failure as Error).message;
        expect(message).toBe(FIXED_ERROR);
        expect(message.includes(KEY_NAME)).toBe(false);
      });

      test('makes the ingest fail before kubectl_apply is called, with nothing logged about the key name', async () => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
        const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
        setVariables({ [KEY_NAME_VARIABLE]: KEY_NAME });

        const failure = await runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger).then(
          () => undefined,
          (error: unknown) => error
        );

        expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
        expect((failure as Error).message).toBe(FIXED_ERROR);
        expect(vi.mocked(invokePluginTool)).not.toHaveBeenCalled();
        const logged = [
          ...mockLogger.debug.mock.calls,
          ...mockLogger.info.mock.calls,
          ...mockLogger.warn.mock.calls,
          ...mockLogger.error.mock.calls,
        ];
        expect(logged.some((call) => JSON.stringify(call).includes(KEY_NAME))).toBe(false);
      });

      test('the control: the same run with the Secret name set does reach kubectl_apply', async () => {
        const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
        setVariables(CONFIGURED);
        vi.mocked(invokePluginTool).mockRejectedValueOnce(new Error('apply stopped by the test'));

        await expect(runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger)).rejects.toThrow('apply stopped by the test');

        expect(vi.mocked(invokePluginTool)).toHaveBeenCalledTimes(1);
      });
    });

    describe('the key name unset (authentication off, or an older chart)', () => {
      const LITERAL_FREE = { [SECRET_NAME_VARIABLE]: SECRET_NAME };

      test.each([
        ['unset', undefined],
        ['empty', ''],
        ['blank', '   '],
      ])('gives the manifest of earlier versions when the key name is %s: no token entry and no tokenEnvVar', async (_label, keyName) => {
        const { env, pluginsConfig, manifest } = await build({ ...LITERAL_FREE, [KEY_NAME_VARIABLE]: keyName });

        expect(pluginsConfig).toEqual([{ name: 'agentic-tools', url: PLUGIN_URL, required: true }]);
        expect(env.some((entry) => entry.name === TOKEN_VARIABLE)).toBe(false);
        expect(manifest.includes('tokenEnvVar')).toBe(false);
        expect(manifest.includes(TOKEN_VARIABLE)).toBe(false);
      });

      test('does not need the Secret name: the ingest builds with neither variable', async () => {
        const { env, pluginsConfig } = await build();

        expect(pluginsConfig).toEqual([{ name: 'agentic-tools', url: PLUGIN_URL, required: true }]);
        expect(env.some((entry) => entry.name === TOKEN_VARIABLE)).toBe(false);
      });

      test('is the manifest that a server with the key name unset and the Secret name set built before: the plugin configuration string is exactly the one of earlier versions', async () => {
        const { env } = await build(LITERAL_FREE);

        expect(env.find((entry) => entry.name === 'NLP_MS_PLUGINS_CONFIG')?.value).toBe(
          JSON.stringify([{ name: 'agentic-tools', url: PLUGIN_URL, required: true }])
        );
      });
    });
  });

  // GitHub #711: the chart names the Secret and key the server itself reads each provider key from, and the Job carries the
  // same reference. The server's value is copied only when the chart names none (a literal `extraEnv` value, or no chart).
  // The values are made at run time and every assertion about them is a comparison of booleans.
  describe('the provider keys of the Job (#711)', () => {
    const INPUT = { content: 'A provider key test document.', uri: 'docs/provider-key.md', requestId: 'req-provider-key-1234' };
    const KEYS = [
      {
        target: 'AI_PROVIDER_KEY',
        secretVariable: 'KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME',
        keyVariable: 'KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME',
      },
      {
        target: 'GENERATIVE_AI_PROVIDER_KEY',
        secretVariable: 'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_SECRET_NAME',
        keyVariable: 'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_KEY_NAME',
      },
    ];

    let literal: string;

    beforeEach(() => {
      literal = newToken();
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
      for (const { target, secretVariable, keyVariable } of KEYS) {
        for (const name of [target, secretVariable, keyVariable]) delete process.env[name];
      }
      delete process.env.KNOWLEDGE_INGESTION_SECRET_NAME;
      delete process.env.KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME;
    });

    async function build(values: Record<string, string>) {
      Object.assign(process.env, values);
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const { manifest } = buildKnowledgeIngestionJobManifest(INPUT);
      const env = (JSON.parse(manifest).spec.template.spec.containers[0].env ?? []) as Array<{
        name: string;
        value?: string;
        valueFrom?: unknown;
      }>;
      return { manifest, entries: (name: string) => env.filter((entry) => entry.name === name) };
    }

    const reference = (target: string, name: string, key: string) => ({
      name: target,
      valueFrom: { secretKeyRef: { name, key, optional: true } },
    });

    describe.each(KEYS)('$target', ({ target, secretVariable, keyVariable }) => {
      test('is a reference to the Secret and key the chart names, and the server value appears nowhere in the Job', async () => {
        const job = await build({
          [secretVariable]: 'server-secrets',
          [keyVariable]: 'server-key',
          KNOWLEDGE_INGESTION_SECRET_NAME: 'release-secrets',
          [target]: literal,
        });

        expect(job.entries(target)).toEqual([reference(target, 'server-secrets', 'server-key')]);
        expect(job.manifest.includes(literal)).toBe(false);
      });

      test('is that reference when the server holds no value (its Secret lacks the key), so the optional key may stay absent', async () => {
        const job = await build({ [secretVariable]: 'server-secrets', [keyVariable]: 'server-key' });

        expect(job.entries(target)).toEqual([reference(target, 'server-secrets', 'server-key')]);
      });

      test.each([
        ['no Secret name and no key name', {}],
        ['a Secret name without a key name', { [secretVariable]: 'server-secrets' }],
        ['a key name without a Secret name', { [keyVariable]: 'server-key' }],
        ['a blank key name', { [secretVariable]: 'server-secrets', [keyVariable]: '  ' }],
      ])('is the server value with %s, as for a literal extraEnv value', async (_title, variables: Record<string, string>) => {
        const job = await build({ ...variables, KNOWLEDGE_INGESTION_SECRET_NAME: 'release-secrets', [target]: literal });
        const [entry] = job.entries(target);

        expect(job.entries(target)).toHaveLength(1);
        expect(entry.value === literal).toBe(true);
        expect(entry.valueFrom).toBeUndefined();
      });
    });

    test('a reference for one key adds no entry for the other, which the server does not have', async () => {
      const job = await build({
        KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'server-secrets',
        KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'server-key',
      });

      expect(job.entries('GENERATIVE_AI_PROVIDER_KEY')).toEqual([]);
    });

    test('KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME, which the chart never sets, still wins for both when set by hand', async () => {
      const job = await build({
        KNOWLEDGE_INGESTION_SECRET_NAME: 'release-secrets',
        KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME: 'google-key',
        KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME: 'server-secrets',
        KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME: 'server-key',
      });

      for (const { target } of KEYS) {
        expect(job.entries(target)).toEqual([reference(target, 'release-secrets', 'google-key')]);
      }
    });
  });


  // GitHub issue #406 (OpenSpec change lift-single-replica-guard, design D1). A request id ends in a UUID now, and the Job
  // name takes its suffix from the id's last alphanumerics. Eight of them (32 bits) were too few: two different ids can share
  // their last 8, and two ingests of one URI would then be one Job, because Jobs are created by apply. Sixteen are taken now
  // (62 random bits of a version 4 UUID). `getJobName` is private, so each case reads the name from the manifest.
  describe('the Job name', () => {
    // The last two groups of a version 4 UUID are the last 16 alphanumerics of the id.
    const ID_A = 'mcp_1767225600000_6c1d9a52-7e3b-4f08-8a1c-0123456789ab';
    // Shares its last 8 alphanumerics (`456789ab`) with ID_A and differs in characters 9 to 16 from the end.
    const ID_SHARING_LAST_EIGHT = 'mcp_1767225600000_6c1d9a52-7e3b-4f08-9b2d-7f0e456789ab';
    // A different UUID minted in the same millisecond.
    const ID_SAME_MILLISECOND = 'mcp_1767225600000_f08e3b71-c4a2-4d95-a6e0-5b9c27d1e84f';
    const DNS_1123_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
    const LABEL_VALUE = /^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;

    async function manifestFor(uri: string, requestId: string) {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
      const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
      const built = buildKnowledgeIngestionJobManifest({ content: 'A job-name test document.', uri, requestId });
      return { jobName: built.jobName, parsed: JSON.parse(built.manifest) };
    }

    async function jobNameFor(uri: string, requestId: string): Promise<string> {
      return (await manifestFor(uri, requestId)).jobName;
    }

    test('differs for two ids minted in one millisecond, for one URI', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/one-doc.md';

      const first = await jobNameFor(uri, ID_A);
      const second = await jobNameFor(uri, ID_SAME_MILLISECOND);

      expect(first).not.toBe(second);
    });

    test('differs for two ids that share their last 8 alphanumerics and differ in characters 9 to 16 from the end', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/one-doc.md';

      const first = await jobNameFor(uri, ID_A);
      const second = await jobNameFor(uri, ID_SHARING_LAST_EIGHT);

      expect(first).not.toBe(second);
    });

    test('ends with the last 16 alphanumerics of the id, lower-cased', async () => {
      // Upper and lower case, hyphen, underscore and dot are mixed; the alphanumerics are `ReqABCDEF1234ghijklMNOP5678`.
      const jobName = await jobNameFor('docs/suffix.md', 'Req_ABCDEF-1234_ghijkl.MNOP-5678');

      expect(jobName).toBe('kb-ingest-docs-suffix-md-34ghijklmnop5678');
    });

    test('skips hyphens and underscores of the id when it takes the alphanumerics', async () => {
      const jobName = await jobNameFor('docs/skip.md', 'zz-a-b_c-d_e-f_g-h_i-j_k-l_m-n_o-p');

      expect(jobName).toBe('kb-ingest-docs-skip-md-abcdefghijklmnop');
    });

    test('takes the last 16 characters of a real mcp_ id: the last two groups of its UUID, without the hyphen', async () => {
      expect(await jobNameFor('docs/real.md', ID_A)).toBe('kb-ingest-docs-real-md-8a1c0123456789ab');
    });

    test('uses every alphanumeric of an id that has fewer than 16', async () => {
      expect(await jobNameFor('docs/short.md', 'req-12345678')).toBe('kb-ingest-docs-short-md-req12345678');
    });

    test('falls back to a time-based suffix for an id with no alphanumerics', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2031-01-02T03:04:05.678Z') });
      try {
        const jobName = await jobNameFor('docs/nothing.md', '-_-');

        expect(jobName).toBe(`kb-ingest-docs-nothing-md-${Date.now().toString(36)}`);
      } finally {
        vi.useRealTimers();
      }
    });

    test('with a long URI slug stays within 63 characters, ends with the 16-character suffix and has no trailing hyphen', async () => {
      const longUri = `https://example.org/${'a-very-long-path-segment/'.repeat(12)}document.md`;

      const jobName = await jobNameFor(longUri, ID_A);

      expect(jobName.length).toBeLessThanOrEqual(63);
      expect(jobName).toMatch(DNS_1123_LABEL);
      expect(jobName.endsWith('-')).toBe(false);
      expect(jobName).toMatch(/^kb-ingest-/);
      expect(jobName.endsWith('8a1c0123456789ab')).toBe(true);
      expect(jobName).toHaveLength('kb-ingest-'.length + 24 + '-'.length + 16);
    });

    test('keeps a hyphen at the end of the 24-character slug from ending the name', async () => {
      // The slug is cut after 24 characters; this one ends in a hyphen, so the name has `--` before the suffix, which a DNS label allows.
      const jobName = await jobNameFor('aaaaaaaaaaaaaaaaaaaaaaa/bbbb', ID_A);

      expect(jobName).toBe('kb-ingest-aaaaaaaaaaaaaaaaaaaaaaa--8a1c0123456789ab');
      expect(jobName).toMatch(DNS_1123_LABEL);
      expect(jobName.endsWith('-')).toBe(false);
    });

    test('names a Job for a URI that has no usable slug `doc`, still with the 16-character suffix', async () => {
      expect(await jobNameFor('///', ID_A)).toBe('kb-ingest-doc-8a1c0123456789ab');
    });

    test('labels the Job with the whole id, and the longest id, a rest_ one of 55 characters, is a legal label value', async () => {
      const longest = 'rest_1767225600000_6c1d9a52-7e3b-4f08-8a1c-0123456789ab';

      const { jobName, parsed } = await manifestFor('docs/label.md', longest);

      expect(longest).toHaveLength(55);
      expect(longest).toMatch(LABEL_VALUE);
      expect(parsed.metadata.labels.requestId).toBe(longest);
      expect(parsed.metadata.name).toBe(jobName);
      expect(jobName.length).toBeLessThanOrEqual(63);
    });
  });

  test('submits the job, polls its conditions until Complete, looks up the succeeded pod, and returns the parsed worker result', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '42';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'kb-ingest-job-mode-test-abc12345-retry2' },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: JSON.stringify({
            success: true,
            operation: 'ingest',
            chunksCreated: 2,
            chunkIds: ['chunk-1', 'chunk-2'],
            uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-mode-test.md',
            message: 'Successfully ingested document into 2 chunks',
          }),
        },
      } as any);

    const response = await runKnowledgeIngestionJob(
      {
        content: 'First paragraph.\n\nSecond paragraph.',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-mode-test.md',
        metadata: { source: 'unit-test' },
        requestId: 'req-abc12345',
      },
      mockLogger as any
    );

    expect(response).toEqual({
      success: true,
      operation: 'ingest',
      chunksCreated: 2,
      chunkIds: ['chunk-1', 'chunk-2'],
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-mode-test.md',
      message: 'Successfully ingested document into 2 chunks',
    });

    expect(invokePluginTool).toHaveBeenNthCalledWith(
      1,
      'agentic-tools',
      'kubectl_apply',
      expect.objectContaining({
        namespace: 'nlp-ms',
        manifest: expect.stringContaining('"kind": "Job"'),
      })
    );

    // The wait is one short status query per poll (a `kubectl get` with no
    // `--request-timeout`, see the polling describe block below), not a single
    // long `kubectl wait --timeout=<N>s` call.
    expect(invokePluginTool).toHaveBeenNthCalledWith(
      2,
      'agentic-tools',
      'kubectl_exec_command',
      expect.objectContaining({
        args: [
          'get',
          expect.stringMatching(/^job\/kb-ingest-/),
          '-n',
          'nlp-ms',
          '-o',
          'jsonpath={.status.conditions[?(@.status=="True")].type}',
        ],
      })
    );

    // No `kubectl wait` call and no `--timeout` flag anywhere, even though
    // KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS is set to 42 in this test.
    const allArgs = vi
      .mocked(invokePluginTool)
      .mock.calls.flatMap((call) => ((call[2] as { args?: string[] } | undefined)?.args ?? []) as string[]);
    expect(allArgs).not.toContain('wait');
    expect(allArgs.filter((arg) => arg.startsWith('--timeout'))).toEqual([]);

    expect(invokePluginTool).toHaveBeenNthCalledWith(
      3,
      'agentic-tools',
      'kubectl_exec_command',
      expect.objectContaining({
        args: expect.arrayContaining([
          'get',
          'pods',
          '-n',
          'nlp-ms',
          '--field-selector=status.phase=Succeeded',
          '-o',
          'jsonpath={.items[*].metadata.name}',
        ]),
      })
    );

    expect(invokePluginTool).toHaveBeenNthCalledWith(
      4,
      'agentic-tools',
      'kubectl_logs',
      expect.objectContaining({
        resource: 'pod/kb-ingest-job-mode-test-abc12345-retry2',
        namespace: 'nlp-ms',
        args: ['--tail=200'],
      })
    );
  });

  test('retries the succeeded-pod lookup when the Job condition and Pod phase have not converged yet (watch-cache lag)', async () => {
    // Reproduces a second, distinct real bug found in CI: even after
    // `kubectl wait --for=condition=complete` succeeds, a field-selector
    // query for the Succeeded pod can transiently return zero results under
    // real cluster load (eventual consistency between the Job controller's
    // condition and the Pod's phase reaching the API server's watch cache).
    // The lookup must retry briefly instead of failing on the first empty result.
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'kb-ingest-slow-convergence-abc12345' },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: JSON.stringify({
            success: true,
            operation: 'ingest',
            chunksCreated: 1,
            chunkIds: ['chunk-1'],
            uri: 'https://github.com/test-org/test-repo/blob/main/docs/slow-convergence.md',
            message: 'Successfully ingested document into 1 chunk',
          }),
        },
      } as any);

    const response = await runKnowledgeIngestionJob(
      {
        content: 'Slow convergence between Job condition and Pod phase.',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/slow-convergence.md',
        requestId: 'req-slowconv',
      },
      mockLogger as any
    );

    expect(response.success).toBe(true);
    expect(invokePluginTool).toHaveBeenNthCalledWith(
      6,
      'agentic-tools',
      'kubectl_logs',
      expect.objectContaining({ resource: 'pod/kb-ingest-slow-convergence-abc12345' })
    );
  });

  test('throws a distinct error when the pod-lookup kubectl command itself fails (not just an empty result)', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: false, error: 'error: unable to reach the API server', message: 'kubectl get pods failed' },
      } as any);

    await expect(
      runKnowledgeIngestionJob(
        {
          content: 'Pod lookup command itself fails',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/lookup-fails.md',
          requestId: 'req-lookupfails',
        },
        mockLogger as any
      )
    ).rejects.toThrow('unable to reach the API server');
  });

  test('fetches logs from the pod that actually Succeeded, not a crashed earlier retry attempt (regression)', async () => {
    // Reproduces the real bug: Job has backoffLimit >= 1, the first pod attempt
    // crashes (e.g. OOMKilled) before writing any output, and the job only
    // succeeds on a retry. `kubectl logs job/<name>` picks whichever pod the
    // API lists first -- often the crashed one -- silently returning an empty
    // log instead of the real result. The fix looks up the Succeeded pod by
    // name and fetches logs from it specifically.
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'kb-ingest-retry-doc-abc12345-2nd' },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: JSON.stringify({
            success: true,
            operation: 'ingest',
            chunksCreated: 1,
            chunkIds: ['chunk-1'],
            uri: 'https://github.com/test-org/test-repo/blob/main/docs/retry-doc.md',
            message: 'Successfully ingested document into 1 chunk',
          }),
        },
      } as any);

    const response = await runKnowledgeIngestionJob(
      {
        content: 'Retried after a crashed first attempt.',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/retry-doc.md',
        requestId: 'req-retrydoc',
      },
      mockLogger as any
    );

    expect(response.success).toBe(true);
    expect(invokePluginTool).toHaveBeenNthCalledWith(
      4,
      'agentic-tools',
      'kubectl_logs',
      expect.objectContaining({ resource: 'pod/kb-ingest-retry-doc-abc12345-2nd' })
    );
  });

  test('throws a clear error when the job completed but no Succeeded pod can be found after retries are exhausted, including pod diagnostics', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_MAX_ATTEMPTS = '3';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      // 3 retry attempts against the Succeeded-only field-selector, all empty
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      // Diagnostic call: all pods for the job, no phase filter
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'kb-ingest-no-pod-abc12345=Pending' },
      } as any);

    await expect(
      runKnowledgeIngestionJob(
        {
          content: 'No succeeded pod found',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/no-pod.md',
          requestId: 'req-nopod',
        },
        mockLogger as any
      )
    ).rejects.toThrow(
      'Knowledge ingestion job completed but no succeeded pod could be found (pods: kb-ingest-no-pod-abc12345=Pending)'
    );
  });

  test('still throws the base error if the diagnostic pod query itself fails', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_MAX_ATTEMPTS = '2';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '' } } as any)
      // Diagnostic call itself fails -- must not mask the original error
      .mockResolvedValueOnce({ success: false, error: { message: 'diagnostic query failed' } } as any);

    await expect(
      runKnowledgeIngestionJob(
        {
          content: 'No succeeded pod found, diagnostics also fail',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/no-pod-2.md',
          requestId: 'req-nopod-2',
        },
        mockLogger as any
      )
    ).rejects.toThrow('Knowledge ingestion job completed but no succeeded pod could be found');
  });

  test('throws the Failed-condition error with the pod summary, and none of the Failed pod\'s log, when the Job reports the Failed condition (e.g. BackoffLimitExceeded)', async () => {
    // Regression, now covered through the status poll: a Job where every pod
    // attempt crashed (BackoffLimitExceeded) must be reported as the Failed
    // Job, with the pod summary, not fall through to the pod lookup and report
    // a misleading "no succeeded pod could be found". Caught live in CI: both
    // pod attempts showed phase=Failed, proving this was never a timing race.
    // With the poll the Job's own `Failed` condition ends the wait instead of
    // kubectl's wait timing out. The worker crashed before it printed a result
    // (the log ends in a stack frame), so the log's text is not in the message
    // (GitHub issue #400): it is in the server log.
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      // The status query: the Job reports the Failed condition
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Failed' } } as any)
      // Diagnostic: list all pods for the job (no phase filter)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: 'kb-ingest-crash-abc12345-1st=Failed kb-ingest-crash-abc12345-2nd=Failed',
        },
      } as any)
      // Diagnostic: fetch the Failed pod's log tail. `mockResolvedValue`, not once: the longer read and the one beside it.
      .mockResolvedValue({
        success: true,
        result: { success: true, data: 'Error: EMBEDDINGS_API_KEY is not set\n    at main (worker.js:12)' },
      } as any);

    const run = runKnowledgeIngestionJob(
      {
        content: 'Both attempts crash',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/crash.md',
        requestId: 'req-crash',
      },
      mockLogger as any
    );

    await expect(run).rejects.toMatchObject({
      message:
        'Knowledge ingestion job did not complete (pods: kb-ingest-crash-abc12345-1st=Failed kb-ingest-crash-abc12345-2nd=Failed): the Job reported the Failed condition',
    });

    // apply, the status query and the diagnostics (the pods, two log reads). A Job that reported
    // Failed has stopped, so it is left in place (issue #242): no sixth call.
    expect(invokePluginTool).toHaveBeenCalledTimes(5);
  });

  test('still throws the base error if a status query fails and the diagnostic queries themselves fail', async () => {
    // The polling equivalent of the old "wait failed and diagnostics also
    // failed" case: a nested kubectl failure from the status query keeps the
    // `Knowledge ingestion job did not complete` prefix, and a diagnostics
    // failure must not mask it.
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: false, error: 'Error from server (NotFound): jobs.batch "kb-ingest-crash-2" not found' },
      } as any)
      .mockResolvedValueOnce({ success: false, error: { message: 'diagnostic query failed' } } as any)
      // The wait ended on a failed status query, so the runner now also deletes
      // the Job (issue #242): the fourth and last call, after the diagnostics.
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'job.batch deleted' },
      } as unknown as Awaited<ReturnType<typeof invokePluginTool>>);

    await expect(
      runKnowledgeIngestionJob(
        {
          content: 'Status query fails and diagnostics also fail',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/crash-2.md',
          requestId: 'req-crash-2',
        },
        mockLogger as any
      )
    ).rejects.toThrow(
      'Knowledge ingestion job did not complete: Error from server (NotFound): jobs.batch "kb-ingest-crash-2" not found'
    );

    // apply, one status query, one diagnostic query, then the delete.
    expect(invokePluginTool).toHaveBeenCalledTimes(4);
    expect(vi.mocked(invokePluginTool).mock.calls[3]).toEqual([
      'agentic-tools',
      'kubectl_exec_command',
      { args: ['delete', expect.stringMatching(/^job\/kb-ingest-/), '-n', 'nlp-ms', '--ignore-not-found=true', '--wait=false'] },
    ]);
  });

  test('throws a useful error when the job logs do not contain valid JSON', async () => {
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

    const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'applied' } } as any)
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'Complete' } } as any)
      .mockResolvedValueOnce({
        success: true,
        result: { success: true, data: 'kb-ingest-bad-log-badlog-pod' },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: 'not-json',
        },
      } as any);

    await expect(
      runKnowledgeIngestionJob(
        {
          content: 'Bad log payload',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/bad-log.md',
          requestId: 'req-badlog',
        },
        mockLogger as any
      )
    ).rejects.toThrow('Failed to parse knowledge ingestion job output');
  });

  // ---------------------------------------------------------------------------
  // A controlled conflict result (GitHub issue #246, OpenSpec change
  // guard-concurrent-kb-ingest-versions, design D4; capability
  // knowledge-ingestion-job-wait). The worker ends normally after printing a
  // failure result whose error carries INGEST_SUPERSEDED or INGEST_VERSION_CONFLICT,
  // so the Job is Complete and the runner reads the result line. It must rethrow it
  // as a typed error that keeps the code and the details, and must not wrap it as a
  // failure to parse the Job output. Any other failure result is reported as before.
  // ---------------------------------------------------------------------------
  describe('a failure result that carries a conflict code', () => {
    async function runWithResultLine(resultLine: string) {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';

      const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');

      const reply = (data: string) =>
        ({ success: true, result: { success: true, data } }) as unknown as Awaited<ReturnType<typeof invokePluginTool>>;
      vi.mocked(invokePluginTool)
        .mockResolvedValueOnce(reply('applied'))
        .mockResolvedValueOnce(reply('Complete'))
        .mockResolvedValueOnce(reply('kb-ingest-conflict-pod'))
        .mockResolvedValueOnce(reply(resultLine));

      return runKnowledgeIngestionJob(
        {
          content: 'A document',
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/conflict.md',
          requestId: 'req-conflict',
        },
        mockLogger as unknown as Parameters<typeof runKnowledgeIngestionJob>[1]
      );
    }

    test.each([
      ['INGEST_SUPERSEDED', { operation: 'ingest', uri: 'u', version: 2, currentVersion: 3, retired: true }],
      ['INGEST_VERSION_CONFLICT', { operation: 'ingest', uri: 'u', attempts: 5 }],
    ])('%s is rethrown as a KnowledgeIngestionConflictError with its code and its payload, not wrapped', async (code, details) => {
      const { KnowledgeIngestionConflictError } = await import('../../../src/core/knowledge-ingest-conflict.js');
      const message = 'A concurrent ingest of this uri won.';

      const failure = await runWithResultLine(JSON.stringify({ success: false, error: { message, code, ...details } })).catch(
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(KnowledgeIngestionConflictError);
      expect(failure).toMatchObject({ code, details: { code, operation: 'ingest' } });
      expect((failure as Error).message).not.toContain('Failed to parse');
      expect((failure as Error).message).not.toBe(message);
    });

    // GitHub issue #480, OpenSpec change bound-kb-ingest-conflict-409-payload: nothing of the worker's error object but
    // the listed, typed fields reaches the error the runner throws, so no layer above it can pass the rest on.
    test.each(CONFLICT_CODES)('%s: a hostile worker error is narrowed to the fixed message and the listed fields', async (code) => {
      const { KnowledgeIngestionConflictError, narrowIngestConflict } = await import('../../../src/core/knowledge-ingest-conflict.js');
      const error = hostileConflictError(code);

      const failure = (await runWithResultLine(JSON.stringify({ success: false, error })).catch(
        (caught: unknown) => caught
      )) as InstanceType<typeof KnowledgeIngestionConflictError>;

      expect(failure).toBeInstanceOf(KnowledgeIngestionConflictError);
      expect(failure.code).toBe(code);
      expect(failure.message).toBe(narrowIngestConflict(code, error).message);
      expect(failure.details).toEqual(narrowedOf(code, failure.message));
      expectNoHostileContent({ message: failure.message, details: failure.details });
    });

    test('beside them, an unchanged ingest (GitHub issue #264) is a success: its result line is returned as it is, with unchanged and activeVersion', async () => {
      const unchanged = {
        success: true,
        operation: 'ingest',
        chunksCreated: 0,
        chunkIds: [],
        uri: 'u',
        unchanged: true,
        activeVersion: 4,
        message: 'Document unchanged: version 4 is already active with the same content and metadata; nothing was written',
      };

      expect(await runWithResultLine(JSON.stringify(unchanged))).toEqual(unchanged);
    });

    test('an unchanged pre-retired ingest (GitHub issue #346) is a success too: its result line is returned as it is, with unchanged and retiredVersion', async () => {
      const unchanged = {
        success: true,
        operation: 'ingest',
        chunksCreated: 0,
        chunkIds: [],
        uri: 'u',
        unchanged: true,
        retiredVersion: 2,
        message: 'Document unchanged: version 2 already holds the same content and metadata, retired as the document declares; nothing was written',
      };

      expect(await runWithResultLine(JSON.stringify(unchanged))).toEqual(unchanged);
    });

    test('is read only after the Job completed, so no delete is issued and the Job is left to its TTL', async () => {
      await runWithResultLine(
        JSON.stringify({ success: false, error: { message: 'Superseded.', code: 'INGEST_SUPERSEDED' } })
      ).catch(() => undefined);

      const deleteCalls = vi.mocked(invokePluginTool).mock.calls.filter(
        ([, , args]) => Array.isArray((args as { args?: string[] }).args) && (args as { args: string[] }).args.includes('delete')
      );
      expect(deleteCalls).toEqual([]);
    });

    test.each([
      ['no code', { message: 'embedding failed' }],
      ['the generic code INGEST_ERROR', { message: 'embedding failed', code: 'INGEST_ERROR' }],
      ['a code that only looks like a conflict code', { message: 'embedding failed', code: 'ingest_superseded' }],
    ])('a failure result with %s is reported as the worker\'s own failure: typed, with its message, and not a conflict error', async (_label, error) => {
      const { KnowledgeIngestionConflictError } = await import('../../../src/core/knowledge-ingest-conflict.js');
      const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');

      const failure = await runWithResultLine(JSON.stringify({ success: false, error })).catch((caught: unknown) => caught);

      expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
      expect(failure).not.toBeInstanceOf(KnowledgeIngestionConflictError);
      expect((failure as Error).message).toBe('Knowledge ingestion job failed: embedding failed');
    });

    // GitHub issue #401: the output parsed, so the prefix must not send an operator looking for a malformed log line, and
    // the worker's message reaches the caller bounded and redacted like the one of a Failed Job (#400, #385).
    describe('the worker\'s own failure (GitHub issue #401)', () => {
      const PARSE_PREFIX = 'Failed to parse knowledge ingestion job output';
      const failureOf = (error: unknown) => runWithResultLine(JSON.stringify({ success: false, error })).catch((caught: unknown) => caught);

      test.each([
        ['an empty message', { message: '' }],
        ['a whitespace-only message', { message: '  \n ' }],
        ['a message that is not a string', { message: 42 }],
        ['no message', { code: 'INGEST_ERROR' }],
      ])('with %s says only that the job failed, without a trailing colon', async (_label, error) => {
        expect((await failureOf(error) as Error).message).toBe('Knowledge ingestion job failed');
      });

      test('a result with no error object at all says only that the job failed', async () => {
        const failure = await runWithResultLine(JSON.stringify({ success: false })).catch((caught: unknown) => caught);

        expect((failure as Error).message).toBe('Knowledge ingestion job failed');
      });

      test('a message over the bound is cut to one line of at most 500 characters, with the marker', async () => {
        const failure = (await failureOf({ message: `line one\nline two ${'x'.repeat(5000)}` })) as Error;

        expect(failure.message.startsWith('Knowledge ingestion job failed: line one line two x')).toBe(true);
        expect(failure.message.endsWith('...(truncated)')).toBe(true);
        expect(failure.message).not.toMatch(/[\r\n]/);
        expect(failure.message.length).toBe('Knowledge ingestion job failed: '.length + 500);
      });

      test.each([
        ['user info in a URL', (secret: string) => `could not reach https://user:${secret}@qdrant.internal:6333/path for the document`],
        ['a bearer token', (secret: string) => `request failed: Authorization: Bearer ${secret}`],
        ['a key=value credential', (secret: string) => `connection refused, password=${secret} rejected`],
      ])('redacts %s', async (_label, build) => {
        const secret = dummyValue('worker');

        const failure = (await failureOf({ message: build(secret) })) as Error;

        expect(failure.message).toMatch(/^Knowledge ingestion job failed: /);
        expect(failure.message).not.toContain(secret);
        expect(failure.message).toContain('***');
      });

      test('keeps the error class and never uses the parse-failure wording', async () => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');

        const failure = (await failureOf({ message: 'embedding failed' })) as Error;

        expect(failure).toBeInstanceOf(KnowledgeIngestionJobError);
        expect(failure.name).toBe('KnowledgeIngestionJobError');
        expect(failure.message).not.toContain(PARSE_PREFIX);
      });

      test.each([
        ['text that is not JSON', 'not-json'],
        ['a truncated JSON object', '{"success":false,"error":{"message":"embedd'],
        ['JSON null', 'null'],
        ['an empty object', '{}'],
        ['an array', '[]'],
        ['a JSON log line that is not a result', '{"level":"info","message":"connecting"}'],
        ['an object whose success is neither true nor false', '{"success":null,"error":{"message":"embedding failed"}}'],
      ])('a last line of %s is still a failure to parse the output', async (_label, line) => {
        const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');

        const failure = (await runWithResultLine(line).catch((caught: unknown) => caught)) as Error;

        expect(failure.message.startsWith(`${PARSE_PREFIX}: `)).toBe(true);
        expect(failure).not.toBeInstanceOf(KnowledgeIngestionJobError);
      });

      test.each([
        ['an empty message', { message: '' }],
        ['a message that is not a string', { message: 42 }],
        ['no message at all', {}],
      ])('a conflict failure with %s still has the fixed message of its code (GitHub issue #480)', async (_label, fields) => {
        const { KnowledgeIngestionConflictError, narrowIngestConflict } = await import('../../../src/core/knowledge-ingest-conflict.js');

        const failure = (await failureOf({ ...fields, code: 'INGEST_SUPERSEDED', version: 2 })) as InstanceType<typeof KnowledgeIngestionConflictError>;

        expect(failure).toBeInstanceOf(KnowledgeIngestionConflictError);
        expect(failure.message).toBe(narrowIngestConflict('INGEST_SUPERSEDED', {}).message);
        expect(failure.details).toMatchObject({ code: 'INGEST_SUPERSEDED', version: 2, message: failure.message });
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Polling for the ingestion Job (OpenSpec change poll-ingestion-job-until-complete,
  // capability knowledge-ingestion-job-wait).
  //
  // The runner no longer makes one long `kubectl wait`: it polls
  //   kubectl get job/<name> -n <ns> -o jsonpath={...conditions...}
  // every KNOWLEDGE_INGESTION_JOB_POLL_MS (default 5000) until the output has
  // `Complete`, has `Failed`, or KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS
  // (default 600) of wall-clock time has elapsed since the first poll. A status
  // query that fails ends the wait at once and is never retried.
  //
  // The query carries no `--request-timeout` and no `--timeout`: with kubectl
  // v1.36.0 in the plugin pod, any non-zero `--request-timeout` makes kubectl
  // ignore its in-cluster configuration (discovery goes to http://localhost:8080
  // and every query fails with NotFound). The bound on one query is the
  // plugin's own 30 s process limit, which kills a hung query and so ends the
  // wait as a failed query (design D2). These cases mock the plugin call, so
  // they cannot show the flag breaking kubectl; they pin that it is never sent.
  //
  // These cases use a small fake cluster (a dispatching mockImplementation) so
  // each assertion reads the polling behavior itself, not the call order.
  // ---------------------------------------------------------------------------
  describe('polling for the ingestion Job', () => {
    const INPUT = {
      content: 'Polling test document.',
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/poll.md',
      requestId: 'req-poll1234',
    };
    const STATUS_JSONPATH = 'jsonpath={.status.conditions[?(@.status=="True")].type}';
    const SUCCEEDED_POD = 'kb-ingest-poll-abc12345-pod';
    const RUNNING_PODS = 'kb-ingest-poll-abc12345-pod=Running';
    const FAILED_PODS = 'kb-ingest-poll-abc12345-1st=Failed kb-ingest-poll-abc12345-2nd=Failed';
    const FAILED_POD_LOG = 'Error: worker crashed';
    const PREFIX = 'Knowledge ingestion job did not complete';

    type PluginCall = [string, string, { args?: string[]; manifest?: string } | undefined];

    const okReply = (data: string) => ({ success: true, result: { success: true, data } }) as any;
    const nestedFailureReply = (error: string) => ({ success: true, result: { success: false, error } }) as any;
    const rpcFailureReply = (message: string) => ({ success: false, error: { message } }) as any;
    type PluginReply = ReturnType<typeof okReply>;

    // `kubectl logs --tail=N` answers the last N lines of the log (a log of fewer lines whole, as it is), so a fixture
    // that is longer than the request is cut the way the pod's log is (GitHub issue #452: the first of 51 lines read is
    // the context line, and it is only there when the request asks for it).
    function lastLinesAsKubectlTail(log: string, args: string[]): string {
      const requested = Number(/^--tail=(\d+)$/.exec(args.find((arg) => arg.startsWith('--tail=')) ?? '')?.[1]);
      if (!Number.isFinite(requested)) {
        return log;
      }
      const terminated = log.endsWith('\n');
      const lines = (terminated ? log.slice(0, -1) : log).split('\n');
      return lines.slice(-requested).join('\n') + (terminated ? '\n' : '');
    }

    // What one recorded invokePluginTool call is, by its tool and arguments.
    function classify(call: unknown[]): string {
      const [, tool, params] = call as PluginCall;
      const args = params?.args ?? [];
      if (tool === 'kubectl_apply') return 'apply';
      if (tool === 'kubectl_logs') return args.includes('--tail=200') ? 'result-log-read' : 'failed-pod-log-tail';
      if (tool !== 'kubectl_exec_command') return `other:${tool}`;
      if (args[0] === 'wait') return 'wait';
      if (args[0] === 'delete') return 'job-delete';
      if (args[0] === 'get' && /^job\//.test(args[1] ?? '')) return 'status-query';
      if (args.includes('--field-selector=status.phase=Succeeded')) return 'succeeded-pod-lookup';
      if (args[0] === 'get' && args[1] === 'pods') return 'pod-diagnostics';
      return `other:${args.join(' ')}`;
    }

    const allCalls = () => vi.mocked(invokePluginTool).mock.calls as unknown[][];
    const callKinds = () => allCalls().map(classify);
    const statusQueries = () => allCalls().filter((call) => classify(call) === 'status-query');

    // Status replies by query number: statuses(['', 'Complete']) answers the
    // first poll with no condition and the second with Complete. A poll beyond
    // the list is a test failure (the runner polled more than the case allows).
    const statuses =
      (replies: string[]) =>
      (queryNumber: number): any => {
        if (queryNumber > replies.length) {
          throw new Error(`unexpected status query #${queryNumber}`);
        }
        return okReply(replies[queryNumber - 1]);
      };

    // A fake cluster behind the mocked plugin: the apply succeeds, the status
    // query answers via onStatusQuery, and the pod lookup, diagnostics and log
    // reads answer like a healthy cluster. The `wait` branch exists only so a
    // runner that still calls `kubectl wait` fails on the polling assertions
    // instead of on a missing mock.
    //
    // Optional knobs (all default to a healthy cluster): `onJobDelete` answers
    // the cancellation `kubectl delete job/...` (issue #242), `succeededPodName`
    // is what the Succeeded-pod lookup finds ('' finds none), `resultLog` is
    // the worker's log tail, and `failedPodLog` is the Failed pod's log tail: a
    // string answers it, a function answers (or throws) as the plugin call with those args does
    // (default FAILED_POD_LOG, a log whose last line is not a result).
    function installFakeCluster(options: {
      onStatusQuery: (queryNumber: number) => any;
      podsSummary?: string;
      onJobDelete?: () => PluginReply;
      succeededPodName?: string;
      resultLog?: string;
      failedPodLog?: string | ((args: string[]) => PluginReply);
    }): { statusQueryStartOffsetsMs: number[] } {
      const podsSummary = options.podsSummary ?? RUNNING_PODS;
      const origin = Date.now();
      const statusQueryStartOffsetsMs: number[] = [];
      let queryNumber = 0;

      vi.mocked(invokePluginTool).mockImplementation((async (plugin: string, tool: string, params: unknown) => {
        const kind = classify([plugin, tool, params]);
        switch (kind) {
          case 'apply':
            return okReply('applied');
          case 'wait':
            return okReply('condition met');
          case 'status-query':
            queryNumber += 1;
            statusQueryStartOffsetsMs.push(Date.now() - origin);
            return options.onStatusQuery(queryNumber);
          case 'job-delete':
            return options.onJobDelete ? options.onJobDelete() : okReply('job.batch "kb-ingest-poll-abc12345" deleted');
          case 'succeeded-pod-lookup':
            return okReply(options.succeededPodName ?? SUCCEEDED_POD);
          case 'pod-diagnostics':
            return okReply(podsSummary);
          case 'failed-pod-log-tail': {
            const failedPodLog = options.failedPodLog ?? FAILED_POD_LOG;
            return typeof failedPodLog === 'function'
              ? failedPodLog((params as PluginCall[2])?.args ?? [])
              : okReply(lastLinesAsKubectlTail(failedPodLog, (params as PluginCall[2])?.args ?? []));
          }
          case 'result-log-read':
            return okReply(
              options.resultLog ??
                JSON.stringify({
                  success: true,
                  operation: 'ingest',
                  chunksCreated: 1,
                  chunkIds: ['chunk-1'],
                  uri: INPUT.uri,
                  message: 'Successfully ingested document into 1 chunk',
                })
            );
          default:
            throw new Error(`unexpected plugin call: ${kind}`);
        }
      }) as any);

      return { statusQueryStartOffsetsMs };
    }

    // Import before any fake timer is installed so the dynamic import never
    // runs under fake time; returns a function that starts one ingestion.
    async function loadRunner(): Promise<() => Promise<unknown>> {
      const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
      return () => runKnowledgeIngestionJob(INPUT, mockLogger as any);
    }

    // Records how a run settles so fake-timer tests can assert that it has NOT
    // settled yet at a given fake time, without awaiting a promise that might
    // never settle.
    function track(run: Promise<unknown>) {
      const state = { settled: false, rejected: false, value: undefined as unknown, error: undefined as unknown };
      run.then(
        (value) => {
          state.settled = true;
          state.value = value;
        },
        (error) => {
          state.settled = true;
          state.rejected = true;
          state.error = error;
        }
      );
      return state;
    }

    const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

    async function failureMessageOf(run: Promise<unknown>): Promise<string> {
      try {
        await run;
      } catch (error) {
        return messageOf(error);
      }
      throw new Error('expected the ingestion to fail, but it resolved');
    }

    // Lets promise callbacks queued by the last timer run before assertions.
    async function flushMicrotasks(): Promise<void> {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    }

    const fakeSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    beforeEach(() => {
      process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
      process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    describe('the poll loop', () => {
      test('queries the same Job it applied with one short kubectl get per poll, and never calls kubectl wait or passes --timeout', async () => {
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '42';
        installFakeCluster({ onStatusQuery: statuses(['', 'Complete']) });
        const run = await loadRunner();

        await expect(run()).resolves.toMatchObject({ success: true, chunksCreated: 1 });

        const appliedJobName = JSON.parse(
          ((allCalls()[0] as unknown[])[2] as { manifest: string }).manifest
        ).metadata.name as string;
        const queries = statusQueries();
        expect(queries).toHaveLength(2);
        for (const query of queries) {
          expect(query[0]).toBe('agentic-tools');
          expect(query[1]).toBe('kubectl_exec_command');
          expect(query[2]).toMatchObject({
            args: ['get', `job/${appliedJobName}`, '-n', 'nlp-ms', '-o', STATUS_JSONPATH],
          });
        }

        const allArgs = allCalls().flatMap((call) => ((call[2] as PluginCall[2])?.args ?? []) as string[]);
        expect(allArgs).not.toContain('wait');
        expect(allArgs.filter((arg) => arg.startsWith('--timeout'))).toEqual([]);
        expect(callKinds()).not.toContain('wait');
      });

      // Regression guard (design D2, amended 2026-11-24). A non-zero
      // `--request-timeout` makes kubectl v1.36.0 in the plugin pod ignore its
      // in-cluster configuration, so every poll failed with NotFound and every
      // Job-mode ingest failed about 0.3 s after submit. The mocked plugin call
      // cannot show that, so the arguments are pinned on every exit path of the
      // loop: no status query may carry a flag that starts with
      // `--request-timeout` or `--timeout`, and none may be a `kubectl wait`.
      describe.each([
        { path: 'Complete on the third poll', replies: statuses(['', '', 'Complete']), queries: 3 },
        { path: 'Failed on the second poll', replies: statuses(['', 'Failed']), queries: 2 },
        {
          path: 'a nested failure on the first poll',
          replies: () => nestedFailureReply('Error from server (NotFound): jobs.batch "kb-ingest-poll-abc12345" not found'),
          queries: 1,
        },
      ])('status query arguments when the wait ends with $path', ({ replies, queries: expectedQueries }) => {
        test('no status query carries --request-timeout or --timeout, and none is a kubectl wait', async () => {
          installFakeCluster({ onStatusQuery: replies, podsSummary: FAILED_PODS });
          const run = await loadRunner();

          await run().catch(() => undefined);

          const queries = statusQueries();
          expect(queries).toHaveLength(expectedQueries);
          for (const query of queries) {
            const args = (query[2] as PluginCall[2])?.args ?? [];
            expect(args[0]).toBe('get');
            expect(args).not.toContain('wait');
            expect(args.filter((arg) => arg.startsWith('--request-timeout') || arg.startsWith('--timeout'))).toEqual([]);
          }
          expect(callKinds()).not.toContain('wait');
        });
      });

      test('keeps polling while no terminal condition is reported and stops at Complete on the fifth poll, then looks up the pod and reads the log', async () => {
        installFakeCluster({ onStatusQuery: statuses(['', '', '', '', 'Complete']) });
        const run = await loadRunner();

        await expect(run()).resolves.toMatchObject({ success: true, chunksCreated: 1 });

        expect(callKinds()).toEqual([
          'apply',
          'status-query',
          'status-query',
          'status-query',
          'status-query',
          'status-query',
          'succeeded-pod-lookup',
          'result-log-read',
        ]);
        expect(vi.mocked(invokePluginTool)).toHaveBeenLastCalledWith(
          'agentic-tools',
          'kubectl_logs',
          expect.objectContaining({ resource: `pod/${SUCCEEDED_POD}`, namespace: 'nlp-ms', args: ['--tail=200'] })
        );
      });

      test('treats empty and whitespace-only status output as "no terminal condition yet"', async () => {
        installFakeCluster({ onStatusQuery: statuses(['', '\n', '   ', 'Complete']) });
        const run = await loadRunner();

        await expect(run()).resolves.toMatchObject({ success: true });

        expect(statusQueries()).toHaveLength(4);
      });

      test('counts Complete among extra condition types, and does not end the wait on extra types alone', async () => {
        // Newer Kubernetes versions add condition types such as SuccessCriteriaMet
        // and Suspended; only the words Complete and Failed are terminal.
        installFakeCluster({ onStatusQuery: statuses(['Suspended', 'SuccessCriteriaMet', 'SuccessCriteriaMet Complete']) });
        const run = await loadRunner();

        await expect(run()).resolves.toMatchObject({ success: true });

        expect(statusQueries()).toHaveLength(3);
        expect(callKinds().slice(-2)).toEqual(['succeeded-pod-lookup', 'result-log-read']);
      });

      test('ends the wait on the Failed condition on the third poll: three queries, the error prefix, the pod summary and the Failed condition named', async () => {
        installFakeCluster({ onStatusQuery: statuses(['', '', 'Failed']), podsSummary: FAILED_PODS });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        // The pod summary and the closing text, and no text of the Failed pod's
        // log (its last line is not a result, GitHub issue #400).
        expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}): the Job reported the Failed condition`);
        expect(message).not.toContain('worker crashed');
        expect(message).not.toContain('logs:');
        // The third poll ends the wait: no fourth query, and no pod lookup or
        // log read of a result that does not exist.
        expect(statusQueries()).toHaveLength(3);
        expect(callKinds()).not.toContain('succeeded-pod-lookup');
        expect(callKinds()).not.toContain('result-log-read');
      });

      test('ends the wait on Failed among extra condition types, and ignores FailureTarget until Failed is reported', async () => {
        installFakeCluster({
          onStatusQuery: statuses(['FailureTarget', 'FailureTarget Failed']),
          podsSummary: FAILED_PODS,
        });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain('the Job reported the Failed condition');
        expect(statusQueries()).toHaveLength(2);
      });

      test('fails with the timeout message, the pod summary and the configured seconds when the Job never reports a terminal condition (1 s timeout)', async () => {
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '1';
        process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '20';
        installFakeCluster({ onStatusQuery: () => okReply(''), podsSummary: RUNNING_PODS });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain(`pods: ${RUNNING_PODS}`);
        expect(message).toContain('timed out after 1s');
        // It polled repeatedly while waiting (more than once), then stopped.
        expect(statusQueries().length).toBeGreaterThan(1);
        expect(callKinds()).not.toContain('succeeded-pod-lookup');
        expect(callKinds()).not.toContain('wait');
      });

      test('checks the deadline before each poll: with a 42 s timeout and the default interval the last poll starts before 42 s and the failure says it timed out after 42s', async () => {
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '42';
        delete process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS;
        const run = await loadRunner();
        vi.useFakeTimers();
        const cluster = installFakeCluster({ onStatusQuery: () => okReply(''), podsSummary: RUNNING_PODS });

        const state = track(run());
        await vi.advanceTimersByTimeAsync(41_999);
        await flushMicrotasks();
        // Still inside the timeout: still polling, nothing has failed.
        expect(state.settled).toBe(false);

        await vi.advanceTimersByTimeAsync(5_001);
        await flushMicrotasks();

        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(true);
        const message = messageOf(state.error);
        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain(`pods: ${RUNNING_PODS}`);
        expect(message).toContain('timed out after 42s');
        // Polls start at 0, 5, ..., 40 s (nine), never after the deadline.
        expect(cluster.statusQueryStartOffsetsMs).toEqual([0, 5000, 10000, 15000, 20000, 25000, 30000, 35000, 40000]);
      });

      test('reports a Job that completes after 90 s as complete, however long it took (timeout 600)', async () => {
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '600';
        delete process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS;
        const run = await loadRunner();
        vi.useFakeTimers();
        const origin = Date.now();
        const cluster = installFakeCluster({
          onStatusQuery: () => okReply(Date.now() - origin >= 90_000 ? 'Complete' : ''),
        });

        const state = track(run());
        await vi.advanceTimersByTimeAsync(89_999);
        await flushMicrotasks();
        expect(state.settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();

        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(false);
        expect(state.value).toMatchObject({ success: true, chunksCreated: 1 });
        // 0, 5, ..., 90 s: nineteen status queries, the last one saw Complete.
        expect(cluster.statusQueryStartOffsetsMs).toHaveLength(19);
        expect(cluster.statusQueryStartOffsetsMs[18]).toBe(90_000);
        expect(callKinds().slice(-2)).toEqual(['succeeded-pod-lookup', 'result-log-read']);
        expect(callKinds()).not.toContain('wait');
      });

      test('reports a failure that appears during a slow in-flight status query at the next poll, 34 s of fake time in total with exactly two queries (design D2, review CR-007)', async () => {
        // Query 1 starts before the Job fails, takes 29 s (just under the
        // plugin's 30 s process limit, the only bound on one query) and returns
        // the pre-failure (empty) state; the loop sleeps one 5 s interval;
        // query 2 starts at 34 s and reports Failed at once. The failure is
        // reported at 34 s, not when the 600 s timeout elapses. (With every
        // query at the 30 s limit the same sequence takes 65 s, the bound the
        // spec states.)
        process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '5000';
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '600';
        const run = await loadRunner();
        vi.useFakeTimers();
        const origin = Date.now();
        const cluster = installFakeCluster({
          podsSummary: FAILED_PODS,
          onStatusQuery: async (queryNumber) => {
            if (queryNumber === 1) {
              await fakeSleep(29_000);
              return okReply('');
            }
            if (queryNumber === 2) return okReply('Failed');
            throw new Error(`unexpected status query #${queryNumber}`);
          },
        });

        const state = track(run());
        await vi.advanceTimersByTimeAsync(33_999);
        await flushMicrotasks();

        // At 33.999 s the loop is still in its 5 s sleep after query 1: the
        // second query has not started and nothing has failed.
        expect(state.settled).toBe(false);
        expect(cluster.statusQueryStartOffsetsMs).toEqual([0]);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();

        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(true);
        expect(cluster.statusQueryStartOffsetsMs).toEqual([0, 34_000]);
        expect(Date.now() - origin).toBe(34_000);
        const message = messageOf(state.error);
        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain(`pods: ${FAILED_PODS}`);
        expect(message).toContain('the Job reported the Failed condition');
        expect(statusQueries()).toHaveLength(2);
        expect(callKinds()).not.toContain('succeeded-pod-lookup');
      });
    });

    describe('a status query that fails', () => {
      test('ends the wait at once with the kubectl error text and the prefix when the first query returns a nested failure, with no second query', async () => {
        const notFound = 'Error from server (NotFound): jobs.batch "kb-ingest-poll-abc12345" not found';
        installFakeCluster({ onStatusQuery: () => nestedFailureReply(notFound) });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain(notFound);
        expect(statusQueries()).toHaveLength(1);
        expect(callKinds()).not.toContain('succeeded-pod-lookup');
      });

      test('does not retry a nested failure that appears after earlier empty polls', async () => {
        installFakeCluster({
          onStatusQuery: (queryNumber) =>
            queryNumber < 3 ? okReply('') : nestedFailureReply('Error from server (Forbidden): jobs.batch is forbidden'),
        });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        expect(message.startsWith(PREFIX)).toBe(true);
        expect(message).toContain('Error from server (Forbidden): jobs.batch is forbidden');
        expect(statusQueries()).toHaveLength(3);
      });

      // The plugin call ITSELF failing is not a kubectl error (design D7, review
      // CR-002). The plugin's own failure passes through unchanged, exactly as the
      // single `kubectl wait` did: no `Knowledge ingestion job did not complete`
      // prefix and no pod diagnostics (those belong to a Failed Job, a timeout and
      // a kubectl error). Asserting only that the text is CONTAINED in the thrown
      // message would pass for a wrapped message too, so these cases compare the
      // message for equality and pin the whole call list: the apply, then one
      // status query, then nothing (no second poll, no `get pods`, no log read).
      //
      // Issue #242 adds ONE call at the very end of that list: the best-effort
      // `kubectl delete job/...` of a Job whose wait ended without a result. The
      // list is still pinned in full, so everything before the delete is exactly
      // what it was; the delete itself is asserted in 'deleting the Job when the
      // wait ends without a result' below.
      const expectOneStatusQueryAndNoDiagnostics = () => {
        expect(statusQueries()).toHaveLength(1);
        expect(callKinds()).toEqual(['apply', 'status-query', 'job-delete']);
        // Independent of classify(): no pod listing and no log read of any kind.
        const diagnosticCalls = allCalls().filter((call) => {
          const [, tool, params] = call as PluginCall;
          return tool === 'kubectl_logs' || (params?.args ?? [])[1] === 'pods';
        });
        expect(diagnosticCalls).toEqual([]);
      };

      test('ends the wait at once with the plugin message unchanged when the plugin call itself fails (success:false): no prefix, no pod diagnostics, one status query', async () => {
        const pluginMessage = 'Plugin request timed out after 300000ms';
        installFakeCluster({ onStatusQuery: () => rpcFailureReply(pluginMessage) });
        const run = await loadRunner();

        const message = await failureMessageOf(run());

        expect(message).toBe(pluginMessage);
        expect(message).not.toMatch(/did not complete/);
        expectOneStatusQueryAndNoDiagnostics();
      });

      test('lets a rejected plugin call propagate as the same error without wrapping: no prefix, no pod diagnostics, one status query', async () => {
        const rejection = new Error('plugin transport exploded');
        installFakeCluster({
          onStatusQuery: () => {
            throw rejection;
          },
        });
        const run = await loadRunner();

        // `toBe` is identity: a wrapped or re-created error would fail it even
        // if it kept the original text.
        await expect(run()).rejects.toBe(rejection);

        expect(rejection.message).toBe('plugin transport exploded');
        expect(rejection.message).not.toMatch(/did not complete/);
        expectOneStatusQueryAndNoDiagnostics();
      });

      // The source's fallback when the plugin gives no message at all: the bare
      // base text, with no detail, no pod summary and no second poll. Pinned so
      // that a change to this text or to what is appended to it shows up here.
      test.each([
        { shape: 'an empty message', reply: () => rpcFailureReply('') },
        { shape: 'an error object without a message', reply: () => ({ success: false, error: {} }) },
        { shape: 'no error object at all', reply: () => ({ success: false }) },
      ])(
        'falls back to the bare "Knowledge ingestion job did not complete" text, with no diagnostics and one status query, when the plugin call fails with $shape',
        async ({ reply }) => {
          installFakeCluster({ onStatusQuery: reply });
          const run = await loadRunner();

          const message = await failureMessageOf(run());

          expect(message).toBe(PREFIX);
          expectOneStatusQueryAndNoDiagnostics();
        }
      );
    });

    // -------------------------------------------------------------------------
    // GitHub issue #400; OpenSpec change ingest-job-failure-without-raw-log-tail
    // (design D1-D4), requirement "The failed-pod diagnostics carry the worker's
    // result, never its log lines".
    //
    // The message of a Job that failed or timed out holds the pod summary and,
    // when the first Failed pod's last non-empty log line is a JSON failure
    // result with a usable `error.message`, that message (one line, redacted, at
    // most 500 characters) after `<pod> result:`. No other line of the log is in
    // the message: the 50 lines read go to the server log once, on one line,
    // redacted and at most 4000 characters (a longer tail keeps its END, behind
    // a leading `(truncated)...` marker). Building the diagnostics never
    // throws and never changes the error.
    // -------------------------------------------------------------------------
    describe("the failed pod's diagnostics carry the worker's result, never its log lines", () => {
      const FIRST_FAILED = 'kb-ingest-poll-abc12345-1st';
      const TAIL_WARNING = 'Knowledge ingestion job failed pod log tail';
      const FAILED_CLOSING = 'the Job reported the Failed condition';
      const PODS_ONLY = `${PREFIX} (pods: ${FAILED_PODS}): ${FAILED_CLOSING}`;
      const EMPTY_BODY = 'Document body is empty after stripping frontmatter — nothing to ingest';
      const RESULT_URI = 'https://docs.example.org/private/path/secret-name.md';
      const REQUEST_ID_IN_LOG = 'mcp_1796559000000_5c9d2f0e-6f3e-4b57-9a56-0c4f7d2a91ab';

      // What a worker pod prints before its result: timestamped ConsoleLogger lines with request details.
      const WORKER_LOG_LINES = [
        `[2026-12-06T12:10:58.975Z] INFO [KnowledgeIngestWorker] Starting plugin discovery {"plugins":1}`,
        `[2026-12-06T12:10:59.100Z] INFO [KnowledgeIngestWorker] Starting document ingestion {"requestId":"${REQUEST_ID_IN_LOG}","uri":"${RESULT_URI}","contentSize":228,"hasMetadata":true}`,
      ];
      const failureResult = (message: unknown) =>
        JSON.stringify({ success: false, error: { message, operation: 'ingest', uri: RESULT_URI } });
      const logOf = (...lines: string[]) => lines.join('\n');
      // Every fragment of the worker's log lines that must never reach the caller.
      const LOG_LINE_FRAGMENTS = [
        'KnowledgeIngestWorker',
        'Starting document ingestion',
        'Starting plugin discovery',
        'contentSize',
        'hasMetadata',
        REQUEST_ID_IN_LOG,
        '2026-12-06T',
        RESULT_URI,
        'docs.example.org',
        'logs:',
      ];
      const expectNoLogLineIn = (message: string) => {
        for (const fragment of LOG_LINE_FRAGMENTS) {
          expect(message).not.toContain(fragment);
        }
        expect(message).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      };

      const tailWarnings = () => mockLogger.warn.mock.calls.filter(([message]) => message === TAIL_WARNING);
      const failedPodLogReads = () => allCalls().filter((call) => classify(call) === 'failed-pod-log-tail');
      const appliedJobName = () =>
        JSON.parse(((allCalls()[0] as unknown[])[2] as { manifest: string }).manifest).metadata.name as string;

      // The Job reports Failed on the second poll; the first Failed pod's log is `failedPodLog`.
      async function failWith(
        failedPodLog: string | ((args: string[]) => PluginReply),
        podsSummary: string = FAILED_PODS
      ): Promise<string> {
        installFakeCluster({ onStatusQuery: statuses(['', 'Failed']), podsSummary, failedPodLog });
        const run = await loadRunner();
        return failureMessageOf(run());
      }

      // The text a message carries after `<pod> result:`, up to the closing paren of the wrapper.
      const resultTextOf = (message: string): string => {
        const match = / result: (.*)\): (?:the Job reported|timed out)/s.exec(message);
        if (!match) {
          throw new Error(`no result text in: ${message}`);
        }
        return match[1];
      };

      describe('a log whose last line is the worker\'s failure result', () => {
        test('puts only the result\'s message after "<pod> result:", with the prefix, the pod summary and the closing text unchanged', async () => {
          const message = await failWith(logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)));

          expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
        });

        test('carries none of the worker\'s log lines, and nothing of the result but its message (no uri, no operation)', async () => {
          const message = await failWith(logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)));

          expectNoLogLineIn(message);
          expect(message).not.toContain('"operation"');
          expect(message).not.toContain('"success"');
          expect(message).not.toContain('{');
        });

        test('takes the last NON-EMPTY line: blank lines and padding after the result do not hide it', async () => {
          const message = await failWith(`${logOf(...WORKER_LOG_LINES, `  ${failureResult(EMPTY_BODY)}  `)}\n\n   \n`);

          expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
        });

        // 250, not 50: the lines in front of the 50 that are logged are read as CONTEXT (issues #452 and #526), so the
        // redaction can tell whether the first logged line is the value of a credential whose key is on one of them.
        // Beside it, 50 lines plus one: what is used when the longer read fails (the plugin buffers 100 MiB at most).
        test('reads the last 50 lines of the first Failed pod plus 200 lines of context, and beside that plus one, in the Job\'s namespace, and no other log', async () => {
          await failWith(logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)));

          expect(failedPodLogReads()).toEqual(
            ['--tail=250', '--tail=51'].map((tail) => [
              'agentic-tools',
              'kubectl_logs',
              { resource: `pod/${FIRST_FAILED}`, namespace: 'nlp-ms', args: [tail] },
            ])
          );
        });

        test('uses the first Failed pod of the listing, whatever phase the pods before it are in', async () => {
          const message = await failWith(
            logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)),
            'kb-ingest-x-1=Running kb-ingest-x-2=Failed kb-ingest-x-3=Failed'
          );

          expect(failedPodLogReads().map((call) => (call[2] as { resource: string }).resource)).toEqual([
            'pod/kb-ingest-x-2',
            'pod/kb-ingest-x-2',
          ]);
          expect(message).toBe(
            `${PREFIX} (pods: kb-ingest-x-1=Running kb-ingest-x-2=Failed kb-ingest-x-3=Failed; kb-ingest-x-2 result: ${EMPTY_BODY}): ${FAILED_CLOSING}`
          );
        });

        test('puts a message of several lines on one line', async () => {
          const message = await failWith(failureResult('first line\nsecond line\n\tthird line'));

          expect(resultTextOf(message)).toBe('first line second line third line');
        });
      });

      describe('a long or credential-shaped result message', () => {
        test('is cut to at most 500 characters, truncation marker included, on one line', async () => {
          const message = await failWith(failureResult('Document chunking failed for a long reason. '.repeat(50)));

          const text = resultTextOf(message);
          expect(text.length).toBeLessThanOrEqual(500);
          expect(text.length).toBeGreaterThan(400);
          expect(text.endsWith('...(truncated)')).toBe(true);
          expect(text).not.toMatch(/[\r\n]/);
          expect(message.startsWith(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: Document chunking failed`)).toBe(true);
          expect(message.endsWith(`): ${FAILED_CLOSING}`)).toBe(true);
        });

        test('a 2000-character message is cut the same way', async () => {
          const message = await failWith(failureResult('y'.repeat(2000)));

          const text = resultTextOf(message);
          expect(text).toHaveLength(500);
          expect(text.endsWith('...(truncated)')).toBe(true);
        });

        test('a message that fits is not marked as cut', async () => {
          const message = await failWith(failureResult('z'.repeat(480)));

          expect(resultTextOf(message)).toBe('z'.repeat(480));
        });

        test.each([
          ['a key=value credential', 'upstream said token=abc123secret was rejected', ['abc123secret']],
          [
            'URL user info and query',
            'could not reach https://user:pass@host/path?key=value for the document',
            ['user:pass', 'key=value'],
          ],
          ['a bearer token', 'request failed: Authorization: Bearer abc123secret.def', ['abc123secret']],
        ])('redacts %s', async (_label, resultMessage, secrets) => {
          const message = await failWith(logOf(...WORKER_LOG_LINES, failureResult(resultMessage)));

          const text = resultTextOf(message);
          for (const secret of secrets) {
            expect(message).not.toContain(secret);
          }
          expect(text).not.toMatch(/[\r\n]/);
          expect(text.length).toBeLessThanOrEqual(500);
          // The rest of the message is still the worker's own words.
          expect(text).toMatch(/upstream said|could not reach|request failed/);
        });
      });

      describe('a log whose last line is not a failure result: the pod summary only, no text of the log', () => {
        test.each([
          ['a stack frame (a worker that crashed before it printed a result)', logOf('Error: EMBEDDINGS_API_KEY is not set', '    at main (worker.js:12)', '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)')],
          ['a worker log line', logOf(...WORKER_LOG_LINES)],
          ['a plain error line', 'Error: worker crashed'],
          ['the SIGTERM notice written after the result', logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY), 'knowledge-ingest-worker: received SIGTERM, exiting')],
          ['a JSON object with success:true', '{"success":true}'],
          ['a success result that carries an error message', '{"success":true,"error":{"message":"not a failure"}}'],
          ['a JSON object with success:false and no error', '{"success":false}'],
          ['an error that is a string, not an object', '{"success":false,"error":"Document body is empty"}'],
          ['a null error', '{"success":false,"error":null}'],
          ['an error with an empty message', '{"success":false,"error":{"message":""}}'],
          ['an error with a whitespace-only message', '{"success":false,"error":{"message":"   \\n "}}'],
          ['an error whose message is a number', '{"success":false,"error":{"message":42}}'],
          ['an error whose message is an object', '{"success":false,"error":{"message":{"text":"Document body is empty"}}}'],
          ['a success flag that is the string "false"', '{"success":"false","error":{"message":"Document body is empty"}}'],
          ['a JSON array holding a failure result', `[${failureResult(EMPTY_BODY)}]`],
          ['a JSON string', JSON.stringify('Document body is empty after stripping frontmatter')],
          ['JSON null', 'null'],
          ['a JSON number', '42'],
        ])('%s', async (_label, failedPodLog) => {
          const message = await failWith(failedPodLog);

          expect(message).toBe(PODS_ONLY);
          expectNoLogLineIn(message);
          expect(message).not.toContain('Document body is empty');
          expect(message).not.toContain('worker crashed');
          expect(message).not.toContain('EMBEDDINGS_API_KEY');
        });
      });

      describe('a log that cannot be read, or is empty: the pod summary only, and no tail warning', () => {
        test.each([
          ['the plugin call returns success:false', () => rpcFailureReply('kubectl_logs plugin unavailable')],
          [
            'the plugin call is rejected',
            () => {
              throw new Error('kubectl_logs transport exploded');
            },
          ],
          ['kubectl returns a nested failure', () => nestedFailureReply('Error from server (NotFound): pods "kb-ingest-poll-abc12345-1st" not found')],
          ['the log is empty', () => okReply('')],
          ['the log is whitespace only', () => okReply('  \n \n\t\n')],
        ] as Array<[string, () => PluginReply]>)('when %s', async (_label, reply) => {
          const message = await failWith(reply);

          expect(message).toBe(PODS_ONLY);
          expect(message).not.toContain('unavailable');
          expect(message).not.toContain('exploded');
          expect(message).not.toContain('NotFound');
          // The log was asked for, and nothing was written to the server log from it.
          expect(failedPodLogReads()).toHaveLength(2);
          expect(tailWarnings()).toEqual([]);
        });
      });

      describe('the longer read fails and the read of 50 lines plus one succeeds', () => {
        const log = logOf('db password:', 'S3cr3tQ9ZvalUe', ...Array(48).fill('routine'), failureResult(EMPTY_BODY));

        test.each([
          ['returns success:false', () => rpcFailureReply('kubectl_logs plugin unavailable')],
          [
            'is rejected',
            () => {
              throw new Error('kubectl_logs transport exploded');
            },
          ],
          ['is a nested failure', () => nestedFailureReply('stdout maxBuffer length exceeded')],
        ] as Array<[string, () => PluginReply]>)('when it %s: the result and the warning are as from the shorter read', async (_label, reply) => {
          const message = await failWith((args) =>
            args.includes('--tail=250') ? reply() : okReply(lastLinesAsKubectlTail(log, args))
          );

          expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
          expect(tailWarnings()).toHaveLength(1);
          const { tail } = tailWarnings()[0][1] as { tail: string };
          // The value's key is on the 51st line from the end, which the shorter read still has as context.
          expect(tail).not.toContain('S3cr3tQ9ZvalUe');
          expect(tail.startsWith('(truncated)...routine ')).toBe(true);
        });
      });

      describe('the tail goes to the server log, once, bounded and redacted', () => {
        test('writes one warning with the request id, the Job name, the namespace, the pod and the tail on one line', async () => {
          const message = await failWith(logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)));

          const warnings = tailWarnings();
          expect(warnings).toHaveLength(1);
          expect(warnings[0][1]).toMatchObject({
            requestId: INPUT.requestId,
            jobName: appliedJobName(),
            namespace: 'nlp-ms',
            pod: FIRST_FAILED,
            tail: expect.any(String),
          });
          const { tail } = warnings[0][1] as { tail: string };
          expect(tail).not.toMatch(/[\r\n]/);
          expect(tail.length).toBeLessThanOrEqual(4000);
          // The whole log is there, for the operator: the worker's lines and its result.
          expect(tail).toContain('Starting document ingestion');
          expect(tail).toContain(EMPTY_BODY);
          // And none of it is in what the caller gets, except the result's message.
          expectNoLogLineIn(message);
        });

        test('the same warning is written for a log whose last line is not a result, which the caller sees none of', async () => {
          const message = await failWith(logOf('Error: EMBEDDINGS_API_KEY is not set', '    at main (worker.js:12)'));

          expect(message).toBe(PODS_ONLY);
          const warnings = tailWarnings();
          expect(warnings).toHaveLength(1);
          expect((warnings[0][1] as { tail: string }).tail).toContain('EMBEDDINGS_API_KEY is not set');
        });

        // GitHub issue #400, OpenSpec design D2 and the scenario "A long tail keeps its end": a tail over 4000
        // characters is cut to its LAST 4000 characters behind a leading `(truncated)...` marker, because the end is
        // where the cause is (the worker's result is the last line, a crash's stack trace starts a few lines from
        // the end) and the first lines are routine. The whole tail is redacted BEFORE the end is taken.
        describe('a tail longer than 4000 characters keeps its END, where the cause is', () => {
          const MAX_TAIL = 4000;
          const TAIL_MARKER = '(truncated)...';
          const OLD_TAIL_MARKER = '...(truncated)';

          // The first line of a real failed pod: a plugin-discovery record that lists every tool, over 2 KB on its own.
          const DISCOVERY_RECORD =
            '[2026-12-06T12:10:58.000Z] INFO [KnowledgeIngestWorker] Plugin discovery complete {"tools":[' +
            Array.from(
              { length: 17 },
              (_, index) =>
                `{"name":"discovered_tool_${index}","description":"${'describes what the tool does '.repeat(4).trim()}"}`
            ).join(',') +
            ']}';
          const CONFIG_RECORD = `[2026-12-06T12:10:58.500Z] INFO [KnowledgeIngestWorker] Loaded configuration ${'config entry '.repeat(150).trim()}`;
          // 46 routine lines of about 140 characters each, so the last 4000 characters never reach the two records above.
          const ROUTINE_COUNT = 46;
          const routineLine = (index: number) =>
            `[2026-12-06T12:10:${String(index).padStart(2, '0')}.000Z] INFO [KnowledgeIngestWorker] routine step ${index} ${'detail '.repeat(10).trim()}`;
          const ROUTINE_LINES = Array.from({ length: ROUTINE_COUNT }, (_, index) => routineLine(index));
          const CRASH_STACK = [
            'Error: EMBEDDINGS_API_KEY is not set',
            '    at loadEmbeddingsConfig (/app/dist/worker/config.js:42:11)',
            '    at main (/app/dist/worker/index.js:12:5)',
            '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
          ];
          const CRASH_LAST_FRAME = 'at process.processTicksAndRejections (node:internal/process/task_queues:95:5)';

          // The one tail warning's `tail`, held to the bound and to one line wherever it is read.
          const loggedTail = (): string => {
            const warnings = tailWarnings();
            expect(warnings).toHaveLength(1);
            const { tail } = warnings[0][1] as { tail: string };
            expect(tail.length).toBeLessThanOrEqual(MAX_TAIL);
            expect(tail).not.toMatch(/[\r\n]/);
            return tail;
          };

          test('a log of 50 lines with long lines first and the worker\'s failure result last: the tail ends with the result line, begins with the marker and holds none of the long lines', async () => {
            const log = logOf(DISCOVERY_RECORD, CONFIG_RECORD, ...ROUTINE_LINES, failureResult(EMPTY_BODY));
            expect(log.split('\n')).toHaveLength(49);
            expect(log.length).toBeGreaterThan(2 * MAX_TAIL);

            const message = await failWith(log);

            const tail = loggedTail();
            expect(tail).toHaveLength(MAX_TAIL);
            expect(tail.startsWith(TAIL_MARKER)).toBe(true);
            expect(tail.endsWith(OLD_TAIL_MARKER)).toBe(false);
            expect(tail.endsWith(failureResult(EMPTY_BODY))).toBe(true);
            expect(tail).toContain(`"message":"${EMPTY_BODY}"`);
            // It is the END that is kept: the last routine line is there, the first one and both long records are not.
            expect(tail).toContain(routineLine(ROUTINE_COUNT - 1));
            expect(tail).not.toContain(routineLine(0));
            expect(tail).not.toContain('discovered_tool_');
            expect(tail).not.toContain('Loaded configuration');
            // The cut changes nothing for the caller: the same message a short log gives.
            expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
          });

          test('a worker that crashed: long routine lines first and a stack trace last, the tail ends with the stack\'s last frame and still holds the error line', async () => {
            const log = logOf(DISCOVERY_RECORD, CONFIG_RECORD, ...ROUTINE_LINES, ...CRASH_STACK);
            expect(log.length).toBeGreaterThan(2 * MAX_TAIL);

            const message = await failWith(log);

            const tail = loggedTail();
            expect(tail).toHaveLength(MAX_TAIL);
            expect(tail.startsWith(TAIL_MARKER)).toBe(true);
            expect(tail.endsWith(CRASH_LAST_FRAME)).toBe(true);
            expect(tail).toContain('Error: EMBEDDINGS_API_KEY is not set');
            expect(tail).toContain('at main (/app/dist/worker/index.js:12:5)');
            expect(tail).not.toContain('discovered_tool_');
            expect(tail).not.toContain('Loaded configuration');
            // The caller still sees the pod summary only: a crash has no worker result.
            expect(message).toBe(PODS_ONLY);
            expect(message).not.toContain('EMBEDDINGS_API_KEY');
          });

          test('a log that fits in 4000 characters is neither cut nor marked', async () => {
            const lines = [...WORKER_LOG_LINES, failureResult(EMPTY_BODY)];

            await failWith(logOf(...lines));

            const tail = loggedTail();
            expect(tail).toBe(lines.join(' '));
            expect(tail.startsWith(TAIL_MARKER)).toBe(false);
            expect(tail.endsWith(OLD_TAIL_MARKER)).toBe(false);
          });

          // 14 characters of marker, then the last 3986 characters of the text: 4000 in all.
          test.each([
            ['4000 characters are kept whole', 'a'.repeat(MAX_TAIL), 'a'.repeat(MAX_TAIL)],
            ['4001 characters are cut to the last 3986 behind the marker', 'a'.repeat(MAX_TAIL + 1), `${TAIL_MARKER}${'a'.repeat(MAX_TAIL - TAIL_MARKER.length)}`],
          ])('the bound is on the whole tail: %s', async (_label, log, expectedTail) => {
            await failWith(log);

            expect(loggedTail()).toBe(expectedTail);
          });

          test('a credential in the cut-off start of the log never reaches the tail', async () => {
            const log = logOf(
              `[2026-12-06T12:10:58.000Z] INFO [KnowledgeIngestWorker] connecting with token=abc123secret ${'padding '.repeat(80).trim()}`,
              CONFIG_RECORD,
              ...ROUTINE_LINES,
              failureResult(EMPTY_BODY)
            );

            await failWith(log);

            const tail = loggedTail();
            expect(tail.startsWith(TAIL_MARKER)).toBe(true);
            expect(tail).not.toContain('abc123secret');
            expect(tail).not.toContain('token=');
            expect(tail.endsWith(failureResult(EMPTY_BODY))).toBe(true);
          });

          // The order matters: the whole tail is redacted first and the end is taken after. Taking the end of the RAW
          // text first would start the tail in the middle of a secret, and a suffix of a secret has no key in front
          // of it, so the redaction could not recognise it. The raw text below is 10022 characters (one space between
          // words, so cutting before or after the whitespace collapse takes the same text): the 48-character secret
          // value spans raw characters 6006-6053, and a cut that keeps the last 4000 (6022) or the last 3986 (6036)
          // characters of the raw text lands inside it.
          test('a credential that the 4000-character boundary would split leaves no part of its value in the tail', async () => {
            const secret = 'abc123secret'.repeat(4);
            const raw = `${'x '.repeat(3000)}token=${secret}${' y'.repeat(1984)}`;
            expect(raw).toHaveLength(10022);
            expect(raw.length - MAX_TAIL).toBeGreaterThan(raw.indexOf(secret));
            expect(raw.length - MAX_TAIL).toBeLessThan(raw.indexOf(secret) + secret.length);
            expect(raw.length - (MAX_TAIL - TAIL_MARKER.length)).toBeLessThan(raw.indexOf(secret) + secret.length);

            await failWith(raw);

            const tail = loggedTail();
            expect(tail).toHaveLength(MAX_TAIL);
            expect(tail.startsWith(TAIL_MARKER)).toBe(true);
            // The redacted secret is kept whole, key and `***` included, and none of its value is.
            expect(tail).toContain('token=***');
            for (let offset = 0; offset < secret.length - 3; offset += 1) {
              expect(tail).not.toContain(secret.slice(offset, offset + 4));
            }
          });

          // Reviews CR-001 and CR-101 of GitHub issue #400, OpenSpec design D2 ("That order has two gaps for a large
          // tail"). `safeErrorText` cuts text over 1 MiB to its FIRST MiB before it does anything else, so a raw tail
          // over 1 MiB would keep the end of the first MiB, not its real end (the worker's result or the crash stack,
          // the cause), and a credential that the 1 MiB cut splits would have no `@` or key left to be recognised. So a
          // raw tail over 1 MiB (1,048,576 characters, the redaction's own window) is first reduced to its last WHOLE
          // lines that fit in 1 MiB: a cut at a line boundary splits no `key=value` pair and no URL written on one
          // line. A final line over 1 MiB contributes no text, so the logged tail is then the marker alone. A tail that
          // lost lines this way keeps the marker. A tail of at most 1 MiB reaches the redaction whole, so a credential
          // whose key and value are on different lines is redacted in context (CR-101), and the redaction's output is
          // never cut by a bound of its own, even when it makes the text longer (a short `?a` becomes `?***`).
          describe('a raw tail over 1 MiB is first reduced to its last whole lines, so the end is the real end and no credential is cut in half', () => {
            const ONE_MIB = 1_048_576;

            // One record of about 1.2 MiB whose URL with user info has its `@` at offset 1 MiB: a cut of the raw text
            // to its first MiB ends in `https://alice:secret` and leaves the redaction no `@` to recognise.
            const URL_BEFORE_AT = 'https://alice:secret';
            const hugeFirstLine = (): string => {
              const line = `${'x '.repeat((ONE_MIB - URL_BEFORE_AT.length) / 2)}${URL_BEFORE_AT}@host/x${' y'.repeat(75_000)}`;
              expect(line.indexOf('@')).toBe(ONE_MIB);
              expect(line.length).toBeGreaterThan(ONE_MIB + 100_000);
              return line;
            };
            // No part of the very long record, and none of its credential, may reach the tail.
            const expectNoHugeRecordIn = (tail: string) => {
              expect(tail).not.toContain('alice');
              expect(tail).not.toContain('alice:secret');
              expect(tail).not.toContain('https://alice');
              expect(tail).not.toContain('host/x');
              expect(tail).not.toContain('x x x');
              expect(tail).not.toContain('y y y');
            };

            test('a log over 1 MiB with a very long record first and the worker\'s failure result last: the tail ends with the result line, begins with the marker and holds no part of the record or of its credential', async () => {
              const log = logOf(hugeFirstLine(), ...ROUTINE_LINES, failureResult(EMPTY_BODY));
              expect(log.length).toBeGreaterThan(ONE_MIB);

              const message = await failWith(log);

              const tail = loggedTail();
              expect(tail.startsWith(TAIL_MARKER)).toBe(true);
              expect(tail.endsWith(OLD_TAIL_MARKER)).toBe(false);
              expect(tail.endsWith(failureResult(EMPTY_BODY))).toBe(true);
              expect(tail).toContain(`"message":"${EMPTY_BODY}"`);
              expect(tail).toContain(routineLine(ROUTINE_COUNT - 1));
              expectNoHugeRecordIn(tail);
              // The reduction changes nothing for the caller: the same message a short log gives.
              expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
            });

            test('a log over 1 MiB with a very long record first and a worker crash last: the tail ends with the stack\'s last frame and still holds the error line', async () => {
              const log = logOf(hugeFirstLine(), ...ROUTINE_LINES, ...CRASH_STACK);
              expect(log.length).toBeGreaterThan(ONE_MIB);

              const message = await failWith(log);

              const tail = loggedTail();
              expect(tail.startsWith(TAIL_MARKER)).toBe(true);
              expect(tail.endsWith(OLD_TAIL_MARKER)).toBe(false);
              expect(tail.endsWith(CRASH_LAST_FRAME)).toBe(true);
              expect(tail).toContain('Error: EMBEDDINGS_API_KEY is not set');
              expect(tail).toContain('at main (/app/dist/worker/index.js:12:5)');
              expectNoHugeRecordIn(tail);
              // A crash has no worker result: the caller sees the pod summary only, as for a short log.
              expect(message).toBe(PODS_ONLY);
              expect(message).not.toContain('EMBEDDINGS_API_KEY');
            });

            // The whole-line cut is what keeps a credential whole. The text below is about 1.1 MiB: its first line holds
            // a 48-character secret value, and a cut of the raw text to its last 1,048,576 characters would start 24
            // characters INSIDE that value (a suffix of a secret has no key in front of it, so it is not redacted).
            // The first line is whitespace after the value, which the redaction collapses to one space.
            test('a credential that a cut of the raw text at 1 MiB would split is dropped whole with its line, and none of its value reaches the tail', async () => {
              const secret = 'q7Zk29xRm4Wd'.repeat(4);
              const prefix = `${'x '.repeat(30_000)}token=`;
              const lastLine = failureResult(EMPTY_BODY);
              const firstLine = `${prefix}${secret}${' '.repeat(ONE_MIB + 24 - secret.length - 1 - lastLine.length)}`;
              const log = logOf(firstLine, lastLine);
              expect(log.length - ONE_MIB).toBe(prefix.length + 24);
              expect(log.length - ONE_MIB).toBeGreaterThan(log.indexOf(secret));
              expect(log.length - ONE_MIB).toBeLessThan(log.indexOf(secret) + secret.length);

              const message = await failWith(log);

              // Only the last line fits in 1 MiB: the first line, with its secret, is dropped whole, and the marker says so.
              expect(loggedTail()).toBe(`${TAIL_MARKER}${lastLine}`);
              for (let offset = 0; offset <= secret.length - 6; offset += 1) {
                expect(loggedTail()).not.toContain(secret.slice(offset, offset + 6));
              }
              expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
            });

            describe('a final line longer than 1 MiB contributes no text: the tail is the marker alone', () => {
              test.each([
                ['a plain line', 'Q'.repeat(ONE_MIB + 1), 'Q'],
                ['a line that is one credential value', `token=${'S'.repeat(ONE_MIB + 1)}`, 'S'],
                ['a line that is one very long record (over 1 MiB)', `${'z '.repeat(600_000)}z`, 'z'],
              ])('%s: no character of it is logged, the warning is still written and the caller\'s message is the same as for a short log', async (_label, finalLine, character) => {
                const message = await failWith(logOf(...WORKER_LOG_LINES, ...ROUTINE_LINES, finalLine));

                expect(loggedTail()).toBe(TAIL_MARKER);
                expect(loggedTail()).not.toContain(character);
                expect(tailWarnings()[0][1]).toMatchObject({
                  requestId: INPUT.requestId,
                  jobName: appliedJobName(),
                  namespace: 'nlp-ms',
                  pod: FIRST_FAILED,
                });
                // The last line is not a failure result, so the caller sees the pod summary only, as before.
                expect(message).toBe(PODS_ONLY);
              });

              test('a final line of exactly 1 MiB still fits: it is the only line kept and the 4000-character cut applies to it as before', async () => {
                await failWith(logOf(...WORKER_LOG_LINES, ...ROUTINE_LINES, 'Q'.repeat(ONE_MIB)));

                expect(loggedTail()).toBe(`${TAIL_MARKER}${'Q'.repeat(MAX_TAIL - TAIL_MARKER.length)}`);
              });
            });

            // Two lines with whitespace between their first and last words: whitespace collapses to one space, so the
            // redacted text is short (under 4000 characters) whichever lines are kept, and the marker is there only
            // when lines were dropped.
            describe('the 1 MiB bound is on the raw text, line separator included', () => {
              const SECOND_LINE_LENGTH = 25_000;
              const lineOf = (name: string, length: number): string => {
                const start = `${name}-START`;
                const end = `${name}-END`;
                return `${start}${' '.repeat(length - start.length - end.length)}${end}`;
              };
              const twoLinesOf = (totalLength: number) => {
                const log = logOf(lineOf('LINE-A', totalLength - 1 - SECOND_LINE_LENGTH), lineOf('LINE-B', SECOND_LINE_LENGTH));
                expect(log).toHaveLength(totalLength);
                return log;
              };

              test('a raw tail of exactly 1,048,576 characters is not reduced: both lines are kept and no marker is added', async () => {
                await failWith(twoLinesOf(ONE_MIB));

                const tail = loggedTail();
                expect(tail).toBe('LINE-A-START LINE-A-END LINE-B-START LINE-B-END');
                expect(tail.startsWith(TAIL_MARKER)).toBe(false);
              });

              test('a raw tail of 1,048,577 characters of two lines is reduced to the last line only, and the marker says a line was dropped', async () => {
                await failWith(twoLinesOf(ONE_MIB + 1));

                const tail = loggedTail();
                expect(tail).toBe(`${TAIL_MARKER}LINE-B-START LINE-B-END`);
                expect(tail).not.toContain('LINE-A');
              });
            });

            test('lines dropped by the reduction leave the marker even when the rest, redacted, fits in 4000 characters, and the bound still holds', async () => {
              // The kept lines redact to 3992 characters (3 x 1330 and 2 separators): with the marker that is 4006, so
              // the marker is followed by the last 3986 of them, not by all of them.
              const keptLines = Array.from({ length: 3 }, (_, index) => `${String.fromCharCode(97 + index)}${'w'.repeat(1329)}`);
              const log = logOf('d'.repeat(ONE_MIB), ...keptLines);
              expect(log.length).toBeGreaterThan(ONE_MIB);

              await failWith(log);

              const tail = loggedTail();
              expect(tail).toBe(`${TAIL_MARKER}${keptLines.join(' ').slice(-(MAX_TAIL - TAIL_MARKER.length))}`);
              expect(tail).toHaveLength(MAX_TAIL);
              expect(tail).not.toContain('ddd');
            });

            // Review CR-101. A tail of at most 1 MiB reaches the redaction whole, and `safeErrorText` turns every run of
            // whitespace into one space before it redacts, so a credential whose key and value are on different lines
            // is one credential to it. The first line is over 64 KiB (65,536 characters): a window of 64 KiB would drop
            // it, keep the line with the value and log that value bare, with no key in front of it to recognise.
            // The values are made-up and unique, so a substring check is exact. Each log below is about 70 KB.
            describe('a credential whose key and value are on different lines, in a tail of up to 1 MiB, is redacted whole', () => {
              const FILLER = 'word '.repeat(14_000);
              const RESULT_LINE = failureResult(EMPTY_BODY);
              const REDACTED_TAIL_LENGTH = MAX_TAIL - TAIL_MARKER.length;

              test('a quoted value with a real line break: `token="` ends a first line over 64 KiB and the value\'s end opens the next line', async () => {
                const PREFIX_VALUE = 'QX7qPrefixVal';
                const SUFFIX_VALUE = 'ZR3sSuffixVal';
                const firstLine = `${FILLER}token="${PREFIX_VALUE}`;
                const log = logOf(firstLine, `${SUFFIX_VALUE}"`, RESULT_LINE);
                expect(firstLine.length).toBeGreaterThan(65_536);
                expect(log.length).toBeLessThan(ONE_MIB);

                const message = await failWith(log);

                const tail = loggedTail();
                expect(tail).not.toContain(PREFIX_VALUE);
                expect(tail).not.toContain(SUFFIX_VALUE);
                expect(tail).toContain('token="***"');
                expect(tail.endsWith(RESULT_LINE)).toBe(true);
                // The tail is the end of the whole redacted text: the redaction saw both lines and the lines around them.
                expect(tail).toBe(`${TAIL_MARKER}${`${FILLER}token="***" ${RESULT_LINE}`.slice(-REDACTED_TAIL_LENGTH)}`);
                expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
              });

              test('an unquoted value alone on the next line: `password:` ends a first line over 64 KiB and the value is the whole next line', async () => {
                const VALUE = 'NK4vNextLineVal';
                const firstLine = `${FILLER}password:`;
                const log = logOf(firstLine, VALUE, RESULT_LINE);
                expect(firstLine.length).toBeGreaterThan(65_536);
                expect(log.length).toBeLessThan(ONE_MIB);

                const message = await failWith(log);

                const tail = loggedTail();
                expect(tail).not.toContain(VALUE);
                expect(tail).toContain('password: ***');
                expect(tail.endsWith(RESULT_LINE)).toBe(true);
                expect(tail).toBe(`${TAIL_MARKER}${`${FILLER}password: *** ${RESULT_LINE}`.slice(-REDACTED_TAIL_LENGTH)}`);
                expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
              });
            });

            // Review CR-201 and the round-four audit, OpenSpec design D2 ("CR-201 and the round-four audit: what a cut at a
            // line boundary cannot do"). A tail over 1 MiB is cut once, at a line boundary, and a cut at a line boundary
            // cannot see across itself. So for a credential written on more than one line, in a tail over 1 MiB, what
            // happens depends on where the cut falls, and both sides are pinned here. A tail of at most 1 MiB is not cut
            // at all (the block above). Dropping the line after the cut was tried and taken back: it only moves the
            // boundary one line, so the cut can then fall in front of the key's line and the trim drops the key.
            //
            // Every log below is the same shape: a first line that the cut drops and, right after it, the lines of the
            // credential, then whitespace-heavy filler lines of 23,000 characters each (a word and spaces) and the
            // worker's failure result last. The raw tail is 5 characters over 1 MiB, and removing the first line brings
            // it to at most 1 MiB, so the cut drops exactly the first line. The redaction turns every whitespace run into
            // one space, so the kept text, redacted, is a few hundred characters: the credential's lines are inside the
            // last 3986 characters the warning keeps, which is what makes the value reach the log in the second block.
            describe('a credential written on more than one line, in a tail over 1 MiB', () => {
              const FILLER_LINE_LENGTH = 23_000;
              const TOTAL_LENGTH = ONE_MIB + 5;
              const RESULT_LINE = failureResult(EMPTY_BODY);
              const FIRST_LINE = 'first line, dropped by the cut';
              const UNCHANGED_MESSAGE = `${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`;
              const QUOTED_PREFIX_VALUE = 'QX7qPrefixVal';
              const QUOTED_SUFFIX_VALUE = 'ZR3sSuffixVal';
              const PASSWORD_VALUE = 'S3cr3tQ9ZvalUe';

              // `leadingLines`, then filler lines of 23,000 characters each (the last one is shorter), then the result line,
              // joined by `separator`: `totalLength` characters in all. `fillerText` is what the redaction leaves of the
              // fillers: their words, one space apart. Every filler line holds a non-space character.
              const buildLog = (leadingLines: string[], separator: string) => {
                const fillerBudget = TOTAL_LENGTH - leadingLines.join(separator).length - 2 * separator.length - RESULT_LINE.length;
                const fillerCount = Math.ceil((fillerBudget + separator.length) / (FILLER_LINE_LENGTH + separator.length));
                const lastLength = fillerBudget - (fillerCount - 1) * (FILLER_LINE_LENGTH + separator.length);
                const words = Array.from({ length: fillerCount }, (_, index) => `filler-${index}`);
                const fillers = words.map((word, index) =>
                  word.padEnd(index === fillerCount - 1 ? lastLength : FILLER_LINE_LENGTH, ' ')
                );
                const log = [...leadingLines, ...fillers, RESULT_LINE].join(separator);
                expect(log).toHaveLength(TOTAL_LENGTH);
                return { log, fillerText: words.join(' ') };
              };

              // The raw tail is over 1 MiB, and without its first line and that line's break it fits in 1 MiB: the cut
              // drops the first line and only that, so the second line is the first one kept.
              const expectCutDropsOnlyTheFirstLine = (log: string, firstLineWithBreak: string) => {
                expect(log.length).toBeGreaterThan(ONE_MIB);
                expect(log.length - firstLineWithBreak.length).toBeLessThanOrEqual(ONE_MIB);
              };

              // The cut falls BEFORE the key's line: the key and the value are both kept, in order, so the redaction
              // reads them as one credential, exactly as it does for a tail of at most 1 MiB.
              describe('the cut falls before the key\'s line: the credential is kept whole and is redacted whole', () => {
                test.each([
                  ['an unquoted value alone on the next line', ['db password:', PASSWORD_VALUE], '\n', 'db password: ***', [PASSWORD_VALUE]],
                  [
                    'a quoted value with a real line break',
                    [`token="${QUOTED_PREFIX_VALUE}`, `${QUOTED_SUFFIX_VALUE}"`],
                    '\n',
                    'token="***"',
                    [QUOTED_PREFIX_VALUE, QUOTED_SUFFIX_VALUE],
                  ],
                  ['an unquoted value alone on the next line, CRLF line breaks', ['db password:', PASSWORD_VALUE], '\r\n', 'db password: ***', [PASSWORD_VALUE]],
                ])('%s: no part of the value reaches the tail, which begins with the marker and ends with the result line', async (_label, credentialLines, separator, redacted, values) => {
                  const { log, fillerText } = buildLog([FIRST_LINE, ...credentialLines], separator);
                  expectCutDropsOnlyTheFirstLine(log, `${FIRST_LINE}${separator}`);

                  const message = await failWith(log);

                  const tail = loggedTail();
                  for (const value of values) {
                    expect(tail).not.toContain(value);
                  }
                  expect(tail).toContain(redacted);
                  expect(tail.startsWith(TAIL_MARKER)).toBe(true);
                  expect(tail.endsWith(RESULT_LINE)).toBe(true);
                  expect(tail).toBe(`${TAIL_MARKER}${redacted} ${fillerText} ${RESULT_LINE}`);
                  expect(message).toBe(UNCHANGED_MESSAGE);
                });
              });

              // Issue #452. The cut falls BETWEEN the key's line and the value's line: the key's line is dropped by the cut
              // and the value's line opens the kept text, where the redaction has no key in front of it. The runner keeps
              // the line the cut dropped as CONTEXT and drops the lines at the front of the kept text for as long as that
              // context (with the lines dropped after it) leaves a credential open, so the value is never logged. The
              // logged tail then begins with the marker, as for any tail that lost lines.
              describe('the cut falls between a key and its value on the next line: the value is dropped with its line, never logged', () => {
                test.each([
                  ['an unquoted value alone on the next line', ['db password:', PASSWORD_VALUE], '\n', [PASSWORD_VALUE, 'password']],
                  ['an unquoted value alone on the next line, CRLF line breaks', ['db password:', PASSWORD_VALUE], '\r\n', [PASSWORD_VALUE, 'password']],
                  [
                    'a quoted value with a real line break',
                    [`token="${QUOTED_PREFIX_VALUE}`, `${QUOTED_SUFFIX_VALUE}"`],
                    '\n',
                    [QUOTED_PREFIX_VALUE, QUOTED_SUFFIX_VALUE, 'token'],
                  ],
                  [
                    'a quoted value with a real line break, CRLF line breaks',
                    [`token="${QUOTED_PREFIX_VALUE}`, `${QUOTED_SUFFIX_VALUE}"`],
                    '\r\n',
                    [QUOTED_PREFIX_VALUE, QUOTED_SUFFIX_VALUE, 'token'],
                  ],
                  ['Authorization: Bearer, then the token', ['Authorization: Bearer', PASSWORD_VALUE], '\n', [PASSWORD_VALUE, 'Bearer']],
                  ['Authorization: Bearer, then the token, CRLF line breaks', ['Authorization: Bearer', PASSWORD_VALUE], '\r\n', [PASSWORD_VALUE, 'Bearer']],
                  // CR-001 of PR #477: the key is the whole line and its separator starts the next one.
                  ['a key alone, its `:` and the value on the next line', ['db password', `: ${PASSWORD_VALUE}`], '\n', [PASSWORD_VALUE]],
                  ['a key alone, its `:` and the value on the next line, CRLF line breaks', ['db password', `: ${PASSWORD_VALUE}`], '\r\n', [PASSWORD_VALUE]],
                  ['a quoted key alone, its `:` and a quoted value on the next line', ['"password"', `: "${PASSWORD_VALUE}"`], '\n', [PASSWORD_VALUE]],
                  ['a quoted key alone, its `:` and a quoted value on the next line, CRLF line breaks', ['"password"', `: "${PASSWORD_VALUE}"`], '\r\n', [PASSWORD_VALUE]],
                  ['a key alone, its `=` and the value on the next line', ['token', `= ${PASSWORD_VALUE}`], '\n', [PASSWORD_VALUE]],
                  ['a key alone, its `=` and the value on the next line, CRLF line breaks', ['token', `= ${PASSWORD_VALUE}`], '\r\n', [PASSWORD_VALUE]],
                ])('%s: neither line is logged, the tail begins with the marker and ends with the result line', async (_label, credentialLines, separator, absent) => {
                  const { log, fillerText } = buildLog(credentialLines, separator);
                  expectCutDropsOnlyTheFirstLine(log, `${credentialLines[0]}${separator}`);

                  const message = await failWith(log);

                  const tail = loggedTail();
                  for (const text of absent) {
                    expect(tail).not.toContain(text);
                  }
                  expect(tail).toBe(`${TAIL_MARKER}${fillerText} ${RESULT_LINE}`);
                  expect(message).toBe(UNCHANGED_MESSAGE);
                });

                // The negative side: the line the cut drops is a harmless complete line, so the first kept line is not
                // the value of anything and stays in the tail.
                // A line that ends in an ordinary word, with a line that starts with a colon after it: nothing is open.
                test('the line the cut drops ends in an ordinary word that is not a credential key: the first kept line is still logged', async () => {
                  const { log, fillerText } = buildLog(['the worker is retrying the request', ': a harmless line that starts with a colon'], '\n');
                  expectCutDropsOnlyTheFirstLine(log, 'the worker is retrying the request\n');

                  await failWith(log);

                  expect(loggedTail()).toBe(`${TAIL_MARKER}: a harmless line that starts with a colon ${fillerText} ${RESULT_LINE}`);
                });

                test('the line the cut drops is harmless: the first kept line is still logged', async () => {
                  const { log, fillerText } = buildLog([FIRST_LINE, 'a harmless complete line'], '\n');
                  expectCutDropsOnlyTheFirstLine(log, `${FIRST_LINE}\n`);

                  await failWith(log);

                  expect(loggedTail()).toBe(`${TAIL_MARKER}a harmless complete line ${fillerText} ${RESULT_LINE}`);
                });
              });
            });

            // Review CR-101. The redaction can make text longer: `?a ` (3 characters) becomes `?*** ` (5), so 900,000
            // characters of it redact to about 1.5 million. `safeErrorText` cuts an output over its bound to the START
            // of the text behind a trailing `...(truncated)`, which would drop the end again, the very thing the
            // reduction to whole lines exists to keep. So the redaction is given an output bound that no text it is
            // given can reach, and the only cut left is the one `loggedFailedPodTail` makes itself, at the end.
            test('a tail that the redaction makes longer keeps its end: 900,000 characters of `?a ` shapes and the result line last', async () => {
              const queryLine = '?a '.repeat(75_000);
              const resultLine = failureResult(EMPTY_BODY);
              const log = logOf(queryLine, queryLine, queryLine, queryLine, resultLine);
              expect(queryLine).toHaveLength(225_000);
              expect(log.length).toBeLessThan(ONE_MIB);
              expect(log.length).toBeGreaterThan(900_000);

              const message = await failWith(log);

              const tail = loggedTail();
              expect(tail.startsWith(TAIL_MARKER)).toBe(true);
              expect(tail.endsWith(OLD_TAIL_MARKER)).toBe(false);
              expect(tail.endsWith(resultLine)).toBe(true);
              // It is the redacted text whose end is kept: `?a ` became `?*** `.
              expect(tail).toContain('?*** ?*** ?*** ?***');
              expect(tail).not.toContain('?a');
              expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`);
            });
          });

          // Shared by the groups below: short routine lines and the worker's failure result last, so every tail here is far
          // under 4000 characters (nothing for the runner to cut by length) and the message is the usual one.
          const WINDOW_RESULT_LINE = failureResult(EMPTY_BODY);
          const UNCHANGED_WINDOW_MESSAGE = `${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${FAILED_CLOSING}`;

          // Issue #452 (found in review of #400, OpenSpec design D2). The pod's log is read with more than 50 lines: the 50
          // that are logged and the lines before them as CONTEXT. A log of up to 50 lines is the whole log, and every
          // credential in it has its key and its value in the redacted text. For a log of 51 lines the first one is
          // context: it is never logged, but when it leaves a credential open (a key and separator, an authorization
          // scheme, an unterminated quote at its end) the lines at the front of the logged ones are dropped until the
          // credential is closed, so a value whose key is out of the window is never logged. The tail then begins with the
          // marker. The values are made-up and unique, so a substring check is exact.
          const WINDOW_LINE_COUNT = 51;
          const WINDOW_VALUE = 'S3cr3tQ9ZvalUe';
          const routineLines = (count: number) => Array.from({ length: count }, (_, index) => `routine step ${index + 1}`);
          // `leadingLines`, routine lines up to `lineCount` lines in all, and the worker's failure result last.
          const windowLog = (separator: string, leadingLines: string[], lineCount = WINDOW_LINE_COUNT) => {
            const fillerLines = [...routineLines(lineCount - leadingLines.length - 1), WINDOW_RESULT_LINE];
            const log = [...leadingLines, ...fillerLines].join(separator);
            expect(log.split('\n')).toHaveLength(lineCount);
            return { log, fillerText: fillerLines.join(' ') };
          };

          describe('the first of 51 lines is context only: a value whose key is on it is never logged', () => {
            test.each(
              [
                ['an unquoted value alone on the next line', ['db password:', `${WINDOW_VALUE} end`], [WINDOW_VALUE, 'password']],
                [
                  'a quoted value with a real line break',
                  ['token="QX7qPrefixVal', 'ZR3sSuffixVal" end'],
                  ['QX7qPrefixVal', 'ZR3sSuffixVal', 'token'],
                ],
                ['Authorization: Bearer, then the token', ['Authorization: Bearer', `${WINDOW_VALUE} end`], [WINDOW_VALUE, 'Bearer']],
                // CR-001 of PR #477: the key is the whole line and its separator starts the next one.
                ['a key alone, its `:` and the value on the next line', ['db password', `: ${WINDOW_VALUE} end`], [WINDOW_VALUE]],
                ['a quoted key alone, its `:` and a quoted value on the next line', ['"password"', `: "${WINDOW_VALUE}" end`], [WINDOW_VALUE]],
                ['a key alone, its `=` and the value on the next line', ['token', `= ${WINDOW_VALUE} end`], [WINDOW_VALUE]],
              ].flatMap(([label, leadingLines, absent]) =>
                [
                  ['LF', '\n'],
                  ['CRLF', '\r\n'],
                ].map(([name, separator]) => [`${label}, ${name} line breaks`, separator, leadingLines, absent])
              ) as Array<[string, string, string[], string[]]>
            )('%s: the tail begins with the marker, holds neither line and ends with the result line', async (_label, separator, leadingLines, absent) => {
              const { log, fillerText } = windowLog(separator, leadingLines);

              const message = await failWith(log);

              const tail = loggedTail();
              for (const text of absent) {
                expect(tail).not.toContain(text);
              }
              expect(tail).toBe(`${TAIL_MARKER}${fillerText}`);
              expect(message).toBe(UNCHANGED_WINDOW_MESSAGE);
            });

            // The negative side: the context line is harmless, so the first of the 50 lines is not the value of anything.
            test('a harmless context line: the 50 lines are logged whole, with no marker, and the context line is not', async () => {
              const { log, fillerText } = windowLog('\n', ['harmless context line', 'a harmless first logged line']);

              await failWith(log);

              expect(loggedTail()).toBe(`a harmless first logged line ${fillerText}`);
            });

            test('a context line that closes its own credential is harmless: `token=abc` then a value-looking line', async () => {
              const { log, fillerText } = windowLog('\n', ['retry with token=abc123secret', `${WINDOW_VALUE} is a plain word`]);

              await failWith(log);

              expect(loggedTail()).toBe(`${WINDOW_VALUE} is a plain word ${fillerText}`);
            });

            test('lines are dropped for as long as the credential stays open: a quoted value with two real line breaks', async () => {
              const { log, fillerText } = windowLog('\n', ['password="aaa', 'bbbMIDDLE', 'cccTAIL" end']);

              await failWith(log);

              const tail = loggedTail();
              for (const text of ['aaa', 'bbbMIDDLE', 'cccTAIL']) {
                expect(tail).not.toContain(text);
              }
              expect(tail).toBe(`${TAIL_MARKER}${fillerText}`);
            });

            // A context line that ends in an ordinary word (not a credential key) is harmless, whatever follows it.
            test('a context line that ends in an ordinary word, then a line that starts with a colon: both stay as they are', async () => {
              const { log, fillerText } = windowLog('\n', ['the worker is retrying the request', ': a harmless line that starts with a colon']);

              await failWith(log);

              expect(loggedTail()).toBe(`: a harmless line that starts with a colon ${fillerText}`);
            });

            // CR-002 of PR #477. The drop is bounded by the lines there are and never takes the LAST line, the worker's
            // result line: it is the cause, and it is what the caller's message is read from. (a) Every line ends in a key,
            // so each line leaves a credential open for the next; (b) an unterminated credential quote in the context line
            // and 49 lines of stack frames with no quote in them.
            describe('the result line, the last line, is never dropped', () => {
              test('(a) every line ends in a key: the tail is the marker and the result line', async () => {
                const lines = Array.from({ length: WINDOW_LINE_COUNT - 1 }, (_, index) => `step ${index} password:`);

                await failWith([...lines, WINDOW_RESULT_LINE].join('\n'));

                expect(loggedTail()).toBe(`${TAIL_MARKER}${WINDOW_RESULT_LINE}`);
              });

              test('(b) an unterminated credential quote in the context line, then 49 stack frames: the tail is the marker and the result line', async () => {
                const frames = Array.from({ length: WINDOW_LINE_COUNT - 2 }, (_, index) => `    at frame${index} (/app/worker.js:${index}:1)`);

                await failWith(['password: "abc', ...frames, WINDOW_RESULT_LINE].join('\n'));

                expect(loggedTail()).toBe(`${TAIL_MARKER}${WINDOW_RESULT_LINE}`);
              });
            });

            // CR-003 of PR #477. The 51st line is read for the logged warning only. What the caller's message is built
            // from, and whether a warning is written at all, are decided on the last 50 lines, as with `--tail=50`.
            describe('the context line never reaches the caller', () => {
              test.each([
                ['50 blank lines', '\n'.repeat(50)],
                ['50 whitespace-only lines', '  \n'.repeat(50)],
              ])('the result is the 51st line from the end and %s follow it: the pod summary only, and no tail warning', async (_label, blankLines) => {
                const message = await failWith(`${WINDOW_RESULT_LINE}\n${blankLines}`);

                expect(message).toBe(PODS_ONLY);
                expect(message).not.toContain(EMPTY_BODY);
                expect(tailWarnings()).toEqual([]);
              });

              test('the result is the 50th line from the end: it is the last non-empty line and reaches the caller', async () => {
                const message = await failWith(`${WINDOW_RESULT_LINE}\n${'\n'.repeat(49)}`);

                expect(message).toBe(UNCHANGED_WINDOW_MESSAGE);
                expect(loggedTail()).toBe(WINDOW_RESULT_LINE);
              });
            });

            // GitHub issue #526: the context is up to 200 lines, all that is read before the logged ones. `leadingLines` are
            // the key's line, the lines of its value and, last, the first of the 50 logged lines.
            const contextLog = (separator: string, leadingLines: string[]) =>
              windowLog(separator, leadingLines, leadingLines.length + 49);
            // A quoted value over real line breaks: its key is `linesBack` lines before the first logged line.
            const keyLinesBack = (linesBack: number) => [
              'password="aaaHEAD',
              ...Array.from({ length: linesBack - 1 }, (_, index) => `bodyMIDDLE-${index}`),
              'cccTAIL" end',
            ];

            test.each(
              [
                ['a blank line between a key and its value', ['db password:', '', `${WINDOW_VALUE} end`], WINDOW_VALUE],
                ['two blank lines between a key and its value', ['db password:', '', '', `${WINDOW_VALUE} end`], WINDOW_VALUE],
                ['Authorization: Bearer, a blank line, the token', ['Authorization: Bearer', '', `${WINDOW_VALUE} end`], WINDOW_VALUE],
                ['a key alone, a blank line, then `: value`', ['db password', '', `: ${WINDOW_VALUE} end`], WINDOW_VALUE],
                ['a quoted value with two real line breaks', keyLinesBack(2), 'cccTAIL'],
                ['a key 200 lines before the first logged line, the farthest one read', keyLinesBack(200), 'cccTAIL'],
              ].flatMap(([label, leadingLines, absent]) =>
                [
                  ['LF', '\n'],
                  ['CRLF', '\r\n'],
                ].map(([name, separator]) => [`${label}, ${name} line breaks`, separator, leadingLines, absent])
              ) as Array<[string, string, string[], string]>
            )('%s: the value is dropped with its line, never logged', async (_label, separator, leadingLines, absent) => {
              const { log, fillerText } = contextLog(separator, leadingLines);

              const message = await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain(absent);
              expect(tail).toBe(`${TAIL_MARKER}${fillerText}`);
              expect(message).toBe(UNCHANGED_WINDOW_MESSAGE);
            });

            // The one-line judgement is kept next to the longer one: here the longer text reads `Bearer password:` as a
            // bearer token and sees nothing open, while the context line alone leaves `password:` open.
            test('a value the one context line hides stays hidden, though the whole context reads as closed', async () => {
              const { log, fillerText } = contextLog('\n', ['Authorization: Bearer', 'password:', `${WINDOW_VALUE} end`]);

              await failWith(log);

              expect(loggedTail()).toBe(`${TAIL_MARKER}${fillerText}`);
            });

            test.each([
              ['a long ordinary log', ['harmless context line']],
              ['a key far back that has its value', ['db password=abc123secret', 'a harmless line']],
              ['a quoted value far back that is closed', ['token="aaa', 'bbb" done']],
            ])('%s drops nothing: the 50 lines are logged whole, with no marker', async (_label, earlierLines) => {
              const logged = [...routineLines(49), WINDOW_RESULT_LINE];

              await failWith([...earlierLines, ...routineLines(100), ...logged].join('\n'));

              expect(loggedTail()).toBe(logged.join(' '));
            });

            // The cut at 1 MiB takes its context from all the lines before it too.
            test('a log over 1 MiB cut two lines after a key: the value\'s last line is dropped', async () => {
              const ONE_MIB = 1_048_576;
              const fillers = Array.from({ length: 46 }, (_, index) => `filler-${index}`.padEnd(22_500, ' '));
              const kept = ['cccTAIL" end', ...fillers, WINDOW_RESULT_LINE];
              const padding = ' '.repeat(ONE_MIB - kept.join('\n').length);
              const log = ['password="aaaHEAD', 'bodyMIDDLE', `${kept[0]}${padding}`, ...kept.slice(1)].join('\n');
              expect(log.length).toBeGreaterThan(ONE_MIB);

              await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain('cccTAIL');
              expect(tail.startsWith(`${TAIL_MARKER}filler-0 `)).toBe(true);
              expect(tail.endsWith(WINDOW_RESULT_LINE)).toBe(true);
            });

            // KNOWN LIMIT THAT REMAINS, NOT A WANTED BEHAVIOUR (issue #526): only the last 250 lines are read. In a log
            // of 251 lines the key is the first one, so no line that is read holds it.
            test('a key more than 200 lines before the first logged line: the value\'s last line is logged as written', async () => {
              const { log } = contextLog('\n', keyLinesBack(201));

              await failWith(log);

              expect(loggedTail().startsWith('cccTAIL" end routine step 1 ')).toBe(true);
            });

            test('a log of 60 lines is cut to its last 50, and the line before them is only context', async () => {
              const log = [...routineLines(59), WINDOW_RESULT_LINE].join('\n');

              await failWith(log);

              const tail = loggedTail();
              expect(tail.startsWith('routine step 11 ')).toBe(true);
              expect(tail).not.toContain('routine step 10 ');
              expect(tail.endsWith(WINDOW_RESULT_LINE)).toBe(true);
              expect(tail.startsWith(TAIL_MARKER)).toBe(false);
            });
          });

          // For contrast, and for the case no line is cut: a log of up to 50 lines is the whole log.
          describe('a log of 50 lines is whole: its key and its value are both in the redacted text', () => {
            test('`db password:` as the first line, the value as the second: the value is redacted, nothing is dropped', async () => {
              const { log, fillerText } = windowLog('\n', ['db password:', `${WINDOW_VALUE} end`], 50);

              await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain(WINDOW_VALUE);
              expect(tail).toBe(`db password: *** end ${fillerText}`);
            });
          });

          // The redaction's quote pairing (`safeErrorText` paired a quote with the NEXT one) is fixed (issue #452): a quoted
          // value ends where another credential begins. Lines A, B and C are `api_key="aaa`, `token="zzz` and
          // `password="<value>"`. A and B each open a quote that the text does not close. With A as the context line, the
          // text so far (A, then A and B) leaves a credential open, so B and C are both dropped: C might be the line on
          // which B's value ends, and the drop is the safe direction. Before the fix, A's quote was paired with B's, the
          // text looked closed after B, and the tail began with C. Where a window holds the lines whole, every value is
          // redacted, `zzz` (the start of B's value) included.
          describe('a window that starts inside a multi-line quoted value: no later credential, and no start of a value, is logged', () => {
            const LINE_A = 'api_key="aaa';
            const LINE_B = 'token="zzz';
            const ONE_LINE_VALUE = 'P2ONELINESECRET7';
            const LINE_C = `password="${ONE_LINE_VALUE}"`;

            test.each([
              ['LF line breaks', '\n'],
              ['CRLF line breaks', '\r\n'],
            ])('%s: line A is the context, B and C are dropped, and neither the start of B\'s value nor the value of line C is logged', async (_label, separator) => {
              const { log, fillerText } = windowLog(separator, [LINE_A, LINE_B, LINE_C]);

              const message = await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain(ONE_LINE_VALUE);
              expect(tail).not.toContain('zzz');
              expect(tail).toBe(`${TAIL_MARKER}${fillerText}`);
              expect(message).toBe(UNCHANGED_WINDOW_MESSAGE);
            });

            // The same three lines inside the 50 lines that are logged (a log of 50 lines): the whole log is the text, and
            // each of the three credentials is redacted whole, `zzz` included (before the fix it was logged as written:
            // `api_key="***"zzz password="***"`).
            test('the same lines inside the logged 50: every value is redacted, `zzz` included', async () => {
              const { log, fillerText } = windowLog('\n', [LINE_A, LINE_B, LINE_C], 50);

              await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain(ONE_LINE_VALUE);
              expect(tail).not.toContain('zzz');
              expect(tail).toBe(`api_key="***" token="***" password="***" ${fillerText}`);
            });

            // The issue's smallest shape: a quote left open by line B, then a one-line credential, with no cut at all.
            test('`token="zzz` then `password="S"` in a log of 50 lines: the later value is redacted', async () => {
              const { log, fillerText } = windowLog('\n', [LINE_B, 'password="S9ONELINE"'], 50);

              await failWith(log);

              const tail = loggedTail();
              expect(tail).not.toContain('S9ONELINE');
              expect(tail).toBe(`token="***" password="***" ${fillerText}`);
            });
          });
        });

        test('redacts credential-shaped values of the tail', async () => {
          await failWith(
            logOf(
              '[2026-12-06T12:10:58.975Z] INFO [KnowledgeIngestWorker] connecting to https://user:pass@qdrant.internal:6333/path?key=value',
              '[2026-12-06T12:10:59.000Z] WARN [KnowledgeIngestWorker] retry with token=abc123secret and Authorization: Bearer def456secret',
              failureResult(EMPTY_BODY)
            )
          );

          const { tail } = tailWarnings()[0][1] as { tail: string };
          for (const secret of ['user:pass', 'key=value', 'abc123secret', 'def456secret']) {
            expect(tail).not.toContain(secret);
          }
          expect(tail).toContain('qdrant.internal');
        });

        test('no Failed pod: no log read and no tail warning', async () => {
          installFakeCluster({ onStatusQuery: statuses(['', 'Failed']), podsSummary: RUNNING_PODS });
          const run = await loadRunner();

          const message = await failureMessageOf(run());

          expect(message).toBe(`${PREFIX} (pods: ${RUNNING_PODS}): ${FAILED_CLOSING}`);
          expect(failedPodLogReads()).toEqual([]);
          expect(tailWarnings()).toEqual([]);
        });
      });

      describe('a logger that throws while the tail is written', () => {
        const throwingLogger = () => ({
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn((message: string) => {
            if (message === TAIL_WARNING) {
              throw new Error('logger exploded');
            }
          }),
          error: vi.fn(),
        });

        test('the Failed-condition error is still thrown, a KnowledgeIngestionJobError with the same prefix, pod summary and closing text', async () => {
          installFakeCluster({
            onStatusQuery: statuses(['', 'Failed']),
            podsSummary: FAILED_PODS,
            failedPodLog: logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)),
          });
          const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
          const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
          const logger = throwingLogger();

          const error = await runKnowledgeIngestionJob(INPUT, logger as unknown as Logger).then(
            () => {
              throw new Error('expected the ingestion to fail, but it resolved');
            },
            (thrown: unknown) => thrown
          );

          expect(error).toBeInstanceOf(KnowledgeIngestionJobError);
          const message = messageOf(error);
          expect(message.startsWith(`${PREFIX} (pods: ${FAILED_PODS}`)).toBe(true);
          expect(message.endsWith(`): ${FAILED_CLOSING}`)).toBe(true);
          expect(message).not.toContain('logger exploded');
          expectNoLogLineIn(message);
          // The write was attempted (and threw), and no delete follows a Failed Job.
          expect(logger.warn).toHaveBeenCalledWith(TAIL_WARNING, expect.objectContaining({ pod: FIRST_FAILED }));
          expect(callKinds()).not.toContain('job-delete');
        });

        test('the timeout error is still thrown with the same prefix, pod summary and closing text, and the Job is still deleted', async () => {
          process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '0.05';
          installFakeCluster({
            onStatusQuery: () => okReply(''),
            podsSummary: FAILED_PODS,
            failedPodLog: logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)),
          });
          const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
          const logger = throwingLogger();

          const error = await runKnowledgeIngestionJob(INPUT, logger as unknown as Logger).then(
            () => {
              throw new Error('expected the ingestion to fail, but it resolved');
            },
            (thrown: unknown) => thrown
          );

          const message = messageOf(error);
          expect(message.startsWith(`${PREFIX} (pods: ${FAILED_PODS}`)).toBe(true);
          expect(message.endsWith('): timed out after 0.05s')).toBe(true);
          expect(message).not.toContain('logger exploded');
          expect(callKinds().slice(-4)).toEqual(['pod-diagnostics', 'failed-pod-log-tail', 'failed-pod-log-tail', 'job-delete']);
        });
      });

      describe('the three places the diagnostics are built', () => {
        test('the timeout, with one Failed pod and one Running pod: the first one\'s result, the timeout text, and the Job deleted afterwards', async () => {
          process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '0.05';
          const pods = 'kb-ingest-poll-abc12345-1st=Failed kb-ingest-poll-abc12345-2nd=Running';
          installFakeCluster({
            onStatusQuery: () => okReply(''),
            podsSummary: pods,
            failedPodLog: logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)),
          });
          const run = await loadRunner();

          const message = await failureMessageOf(run());

          expect(message).toBe(`${PREFIX} (pods: ${pods}; ${FIRST_FAILED} result: ${EMPTY_BODY}): timed out after 0.05s`);
          expectNoLogLineIn(message);
          expect(failedPodLogReads()).toHaveLength(2);
          expect(tailWarnings()).toHaveLength(1);
          // The Job may still be running: it is deleted after the diagnostics, as before.
          expect(callKinds().slice(-4)).toEqual(['pod-diagnostics', 'failed-pod-log-tail', 'failed-pod-log-tail', 'job-delete']);
        });

        test('a status query that returns a nested kubectl failure: the plain Error carries the same diagnostics, then the kubectl text', async () => {
          const notFound = 'Error from server (NotFound): jobs.batch "kb-ingest-poll-abc12345" not found';
          installFakeCluster({
            onStatusQuery: () => nestedFailureReply(notFound),
            podsSummary: FAILED_PODS,
            failedPodLog: logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)),
          });
          const { runKnowledgeIngestionJob } = await import('../../../src/core/knowledge-ingestion-job.js');
          const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');

          const error = await runKnowledgeIngestionJob(INPUT, mockLogger as unknown as Logger).then(
            () => {
              throw new Error('expected the ingestion to fail, but it resolved');
            },
            (thrown: unknown) => thrown
          );

          // Still a plain Error: manageKnowledge answers it a fixed text naming the request id (GitHub issue #385).
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(KnowledgeIngestionJobError);
          const message = messageOf(error);
          expect(message).toBe(`${PREFIX} (pods: ${FAILED_PODS}; ${FIRST_FAILED} result: ${EMPTY_BODY}): ${notFound}`);
          expectNoLogLineIn(message);
          expect(tailWarnings()).toHaveLength(1);
          expect(callKinds().slice(-4)).toEqual(['pod-diagnostics', 'failed-pod-log-tail', 'failed-pod-log-tail', 'job-delete']);
        });

        test('the Failed condition: one warning, written after "reported Failed" and before the error is thrown', async () => {
          await failWith(logOf(...WORKER_LOG_LINES, failureResult(EMPTY_BODY)));

          const order = mockLogger.warn.mock.calls.map(([message]) => message);
          expect(order).toEqual(['Knowledge ingestion job reported Failed', TAIL_WARNING]);
        });
      });
    });

    // -------------------------------------------------------------------------
    // GitHub issue #242 item 1; OpenSpec change
    // cancel-kb-work-when-caller-moves-on (design D1-D3), requirements "A Job
    // whose wait ended without a result is deleted" and "A failed cancellation
    // never replaces the original error".
    //
    // A wait that ends in a timeout or a failed status query leaves the Job in
    // an unknown state: it may still be running and writing to the knowledge
    // base after the caller has an error. The runner deletes it, best-effort,
    // AFTER the pod diagnostics, and throws the error it always threw. A Job
    // that reported `Failed` has stopped and is left in place; a Job that
    // completed is never deleted.
    //
    // One scenario table drives the positive cases and the failed-delete cases,
    // so the five ways a wait can end without a result cannot drift apart.
    // Every scenario runs under fake timers with a 3 s timeout and a 1 s poll.
    // -------------------------------------------------------------------------
    describe('deleting the Job when the wait ends without a result', () => {
      const NAMESPACE = 'nlp-ms';
      const TIMEOUT_SECONDS = 3;
      const NOT_FOUND = 'Error from server (NotFound): jobs.batch "kb-ingest-poll-abc12345" not found';
      const PLUGIN_MESSAGE = 'Plugin request timed out after 300000ms';
      const REJECTION = new Error('plugin transport exploded');
      // Warnings the runner logs on the timeout and Failed paths other than the
      // cancellation warning: the two it has always logged, and the failed pod's
      // log tail (GitHub issue #400), written when a Failed pod's log is read.
      // The cancellation warning is every other warning.
      const EXISTING_WARNINGS = [
        'Knowledge ingestion job did not reach a terminal condition before the timeout',
        'Knowledge ingestion job reported Failed',
        'Knowledge ingestion job failed pod log tail',
      ];

      type WaitFailure = {
        path: string;
        podsSummary?: string;
        onStatusQuery: (queryNumber: number) => PluginReply;
        // What the runner calls between its last status query and the delete.
        diagnostics: string[];
        // What the caller must get, whatever happens to the delete.
        expected: { message: string } | { rejection: Error };
      };

      const scenarios: WaitFailure[] = [
        {
          path: 'the timeout elapses with the pods listed and none Failed',
          podsSummary: RUNNING_PODS,
          onStatusQuery: () => okReply(''),
          diagnostics: ['pod-diagnostics'],
          expected: { message: `${PREFIX} (pods: ${RUNNING_PODS}): timed out after ${TIMEOUT_SECONDS}s` },
        },
        {
          path: 'the timeout elapses with a Failed pod whose log tail is read (its last line is not a result)',
          podsSummary: FAILED_PODS,
          onStatusQuery: () => okReply(''),
          diagnostics: ['pod-diagnostics', 'failed-pod-log-tail', 'failed-pod-log-tail'],
          expected: { message: `${PREFIX} (pods: ${FAILED_PODS}): timed out after ${TIMEOUT_SECONDS}s` },
        },
        {
          path: 'a status query returns a nested kubectl failure',
          podsSummary: RUNNING_PODS,
          onStatusQuery: () => nestedFailureReply(NOT_FOUND),
          diagnostics: ['pod-diagnostics'],
          expected: { message: `${PREFIX} (pods: ${RUNNING_PODS}): ${NOT_FOUND}` },
        },
        {
          path: 'the status call itself fails (success:false)',
          onStatusQuery: () => rpcFailureReply(PLUGIN_MESSAGE),
          diagnostics: [],
          expected: { message: PLUGIN_MESSAGE },
        },
        {
          path: 'the status call is rejected',
          onStatusQuery: () => {
            throw REJECTION;
          },
          diagnostics: [],
          expected: { rejection: REJECTION },
        },
      ];

      const appliedJobName = () =>
        JSON.parse(((allCalls()[0] as unknown[])[2] as { manifest: string }).manifest).metadata.name as string;
      const jobDeleteCalls = () => allCalls().filter((call) => classify(call) === 'job-delete');
      // Independent of classify(): any call whose first kubectl argument is `delete`.
      const anyDeleteCalls = () =>
        allCalls().filter((call) => ((call[2] as PluginCall[2])?.args ?? [])[0] === 'delete');
      const expectedDeleteArgs = () => [
        'delete',
        `job/${appliedJobName()}`,
        '-n',
        NAMESPACE,
        '--ignore-not-found=true',
        '--wait=false',
      ];
      const cancellationWarnings = () =>
        mockLogger.warn.mock.calls.filter(([message]) => !EXISTING_WARNINGS.includes(message as string));

      async function runUntilItFails(scenario: WaitFailure, options: { onJobDelete?: () => PluginReply } = {}): Promise<unknown> {
        process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = String(TIMEOUT_SECONDS);
        process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '1000';
        const run = await loadRunner();
        vi.useFakeTimers();
        installFakeCluster({
          onStatusQuery: scenario.onStatusQuery,
          podsSummary: scenario.podsSummary,
          onJobDelete: options.onJobDelete,
        });

        const state = track(run());
        await vi.advanceTimersByTimeAsync((TIMEOUT_SECONDS + 1) * 1000);
        await flushMicrotasks();

        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(true);
        return state.error;
      }

      // The error is the one the runner threw before this change, byte for byte:
      // equality on the message (not `toContain`), identity for a rejection.
      function expectTheOriginalError(error: unknown, scenario: WaitFailure): void {
        if ('rejection' in scenario.expected) {
          expect(error).toBe(scenario.expected.rejection);
          expect(scenario.expected.rejection.message).toBe('plugin transport exploded');
        } else {
          expect(messageOf(error)).toBe(scenario.expected.message);
        }
      }

      describe.each(scenarios)('when $path', (scenario) => {
        test('deletes the Job exactly once, as the last call and after the diagnostics, with exactly these arguments, and throws the unchanged error', async () => {
          const error = await runUntilItFails(scenario);

          // One delete, through the same plugin tool as the status queries.
          expect(anyDeleteCalls()).toHaveLength(1);
          expect(jobDeleteCalls()).toEqual([['agentic-tools', 'kubectl_exec_command', { args: expectedDeleteArgs() }]]);
          const deleteArgs = ((jobDeleteCalls()[0] as unknown[])[2] as { args: string[] }).args;
          expect(deleteArgs.filter((arg) => arg.startsWith('--request-timeout') || arg.startsWith('--timeout'))).toEqual([]);

          // After the last status query and the pod diagnostics, as the last call.
          const kinds = callKinds();
          expect(kinds.at(-1)).toBe('job-delete');
          expect(kinds.slice(-(scenario.diagnostics.length + 2))).toEqual(['status-query', ...scenario.diagnostics, 'job-delete']);

          expectTheOriginalError(error, scenario);
        });
      });

      describe.each([
        { shape: 'returns success:false', onJobDelete: () => rpcFailureReply('delete rpc failed: plugin unavailable') },
        {
          shape: 'returns a nested kubectl failure',
          onJobDelete: () =>
            nestedFailureReply('Error from server (Forbidden): jobs.batch "kb-ingest-poll-abc12345" is forbidden: cannot delete'),
        },
        {
          shape: 'is rejected',
          onJobDelete: () => {
            throw new Error('delete transport exploded');
          },
        },
      ])('when the delete $shape', ({ onJobDelete }) => {
        test.each(scenarios)(
          'attempts the delete once, still throws the original error unchanged, and logs one warning naming the request id, the Job and the namespace, when $path',
          async (scenario) => {
            const error = await runUntilItFails(scenario, { onJobDelete });

            expect(jobDeleteCalls()).toHaveLength(1);
            expectTheOriginalError(error, scenario);

            const warnings = cancellationWarnings();
            expect(warnings).toHaveLength(1);
            expect(warnings[0][1]).toMatchObject({
              requestId: INPUT.requestId,
              jobName: appliedJobName(),
              namespace: NAMESPACE,
            });
          }
        );
      });

      describe('a Job that is not left without a result is not deleted', () => {
        test('the Failed condition makes no delete call, and the error is still the Failed-Job error', async () => {
          installFakeCluster({ onStatusQuery: statuses(['', 'Failed']), podsSummary: FAILED_PODS });
          const run = await loadRunner();

          const message = await failureMessageOf(run());

          expect(message.startsWith(PREFIX)).toBe(true);
          expect(message).toContain('the Job reported the Failed condition');
          expect(anyDeleteCalls()).toEqual([]);
          expect(callKinds()).not.toContain('job-delete');
        });

        test('a successful ingest makes no delete call', async () => {
          installFakeCluster({ onStatusQuery: statuses(['', '', 'Complete']) });
          const run = await loadRunner();

          await expect(run()).resolves.toMatchObject({ success: true, chunksCreated: 1 });

          expect(anyDeleteCalls()).toEqual([]);
          expect(callKinds()).toEqual([
            'apply',
            'status-query',
            'status-query',
            'status-query',
            'succeeded-pod-lookup',
            'result-log-read',
          ]);
        });

        // A completed Job has finished and cannot write; a failure in a later
        // step is not a reason to delete it (the TTL removes it).
        test.each([
          { step: 'the Succeeded-pod lookup finds no pod', cluster: { succeededPodName: '' }, error: 'no succeeded pod could be found' },
          { step: 'the worker emits no result line', cluster: { resultLog: '' }, error: 'did not emit a result' },
          { step: 'the result line is not valid JSON', cluster: { resultLog: 'not-json' }, error: 'Failed to parse knowledge ingestion job output' },
          {
            step: 'the worker reports a failure',
            cluster: { resultLog: JSON.stringify({ success: false, error: { message: 'embedding failed' } }) },
            error: 'embedding failed',
          },
        ])('a Job that completed makes no delete call when $step', async ({ cluster, error }) => {
          process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_MAX_ATTEMPTS = '2';
          installFakeCluster({ onStatusQuery: statuses(['Complete']), ...cluster });
          const run = await loadRunner();

          const message = await failureMessageOf(run());

          expect(message).toContain(error);
          expect(anyDeleteCalls()).toEqual([]);
          expect(callKinds()).not.toContain('job-delete');
        });
      });
    });

    describe('configuration', () => {
      test.each(['abc', '0', '-5', 'Infinity'])(
        'falls back to 600 s when KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS is %s: still polling just before 600 s, timing out after 600s',
        async (badValue) => {
          process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = badValue;
          delete process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS;
          const run = await loadRunner();
          vi.useFakeTimers();
          const cluster = installFakeCluster({ onStatusQuery: () => okReply(''), podsSummary: RUNNING_PODS });

          const state = track(run());
          await vi.advanceTimersByTimeAsync(599_999);
          await flushMicrotasks();

          // A tiny deadline ('0', '-5') would have failed long ago; the 600 s
          // default is still polling every 5 s (polls at 0, 5, ..., 595 s).
          expect(state.settled).toBe(false);
          expect(cluster.statusQueryStartOffsetsMs).toHaveLength(120);

          // Past 600 s plus one interval it must have timed out: an unusable
          // value that becomes NaN or Infinity would poll forever instead.
          await vi.advanceTimersByTimeAsync(5_001);
          await flushMicrotasks();

          expect(state.settled).toBe(true);
          expect(state.rejected).toBe(true);
          const message = messageOf(state.error);
          expect(message.startsWith(PREFIX)).toBe(true);
          expect(message).toContain('timed out after 600s');
          expect(message).not.toContain('NaN');
          expect(cluster.statusQueryStartOffsetsMs.length).toBeLessThanOrEqual(121);
          expect(Math.max(...cluster.statusQueryStartOffsetsMs)).toBeLessThanOrEqual(600_000);
        }
      );

      test.each(['abc', '0', '-5', 'Infinity'])(
        'falls back to a 5000 ms poll interval when KNOWLEDGE_INGESTION_JOB_POLL_MS is %s',
        async (badValue) => {
          process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = badValue;
          const run = await loadRunner();
          vi.useFakeTimers();
          const cluster = installFakeCluster({ onStatusQuery: statuses(['', 'Complete']) });

          const state = track(run());
          await vi.advanceTimersByTimeAsync(4_999);
          await flushMicrotasks();

          // Not the bad value: no second poll before 5 s (a 0 or NaN interval
          // would have polled again at once).
          expect(cluster.statusQueryStartOffsetsMs).toEqual([0]);
          expect(state.settled).toBe(false);

          await vi.advanceTimersByTimeAsync(1);
          await flushMicrotasks();

          expect(cluster.statusQueryStartOffsetsMs).toEqual([0, 5_000]);
          expect(state.settled).toBe(true);
          expect(state.rejected).toBe(false);
        }
      );

      test('polls every 5000 ms when KNOWLEDGE_INGESTION_JOB_POLL_MS is unset', async () => {
        delete process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS;
        const run = await loadRunner();
        vi.useFakeTimers();
        const cluster = installFakeCluster({ onStatusQuery: statuses(['', '', 'Complete']) });

        const state = track(run());
        await vi.advanceTimersByTimeAsync(4_999);
        await flushMicrotasks();
        expect(cluster.statusQueryStartOffsetsMs).toEqual([0]);

        await vi.advanceTimersByTimeAsync(5_001);
        await flushMicrotasks();

        expect(cluster.statusQueryStartOffsetsMs).toEqual([0, 5_000, 10_000]);
        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(false);
      });

      test('honors a configured KNOWLEDGE_INGESTION_JOB_POLL_MS', async () => {
        process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '250';
        const run = await loadRunner();
        vi.useFakeTimers();
        const cluster = installFakeCluster({ onStatusQuery: statuses(['', '', 'Complete']) });

        const state = track(run());
        await vi.advanceTimersByTimeAsync(249);
        await flushMicrotasks();
        expect(cluster.statusQueryStartOffsetsMs).toEqual([0]);

        await vi.advanceTimersByTimeAsync(251);
        await flushMicrotasks();

        expect(cluster.statusQueryStartOffsetsMs).toEqual([0, 250, 500]);
        expect(state.settled).toBe(true);
        expect(state.rejected).toBe(false);
      });
    });

    // GitHub issue #620: the pod summary carries the reason the worker's container ended with, so that an out-of-memory
    // kill can be told from any other failure. The reason is a dependency's text: only a word Kubernetes or containerd
    // sets may reach the caller, and nothing else of what kubectl printed.
    describe("the pod summary carries the worker's termination reason (#620)", () => {
      const POD = 'kb-ingest-poll-abc12345-1st';
      const OTHER = 'kb-ingest-poll-abc12345-2nd';
      const CLOSING = 'the Job reported the Failed condition';

      async function failedMessage(podsSummary: string, failedPodLog?: string): Promise<string> {
        installFakeCluster({ onStatusQuery: statuses(['Failed']), podsSummary, failedPodLog });
        const run = await loadRunner();
        return failureMessageOf(run());
      }

      // Each row: what kubectl prints (`<name>=<phase> ... |<reason>;...`, the reasons in the pods' order), and the
      // summary the caller is told.
      const PODS = `${POD}=Failed ${OTHER}=Failed `;
      const NEITHER = `${POD}=Failed ${OTHER}=Failed`;
      const SECOND_ONLY = `${POD}=Failed ${OTHER}=Failed/Error`;
      test.each([
        ['OOMKilled', `${POD}=Failed |OOMKilled;`, `${POD}=Failed/OOMKilled`],
        ['two pods, two reasons', `${PODS}|OOMKilled;Error;`, `${POD}=Failed/OOMKilled ${OTHER}=Failed/Error`],
        ['StartError', `${POD}=Failed |StartError;`, `${POD}=Failed/StartError`],
        ['Completed', `${POD}=Failed |Completed;`, `${POD}=Failed/Completed`],
        ['ContainerCannotRun', `${POD}=Failed |ContainerCannotRun;`, `${POD}=Failed/ContainerCannotRun`],
        ['DeadlineExceeded', `${POD}=Failed |DeadlineExceeded;`, `${POD}=Failed/DeadlineExceeded`],
        ['no terminated state yet', `${POD}=Pending ${OTHER}=Failed |;;`, `${POD}=Pending ${OTHER}=Failed`],
        ['a made-up word', `${POD}=Failed |Exploded;`, `${POD}=Failed`],
        ['words with spaces', `${PODS}|ran out, token=abc;Error;`, SECOND_ONLY],
        ['a very long one', `${POD}=Failed |${'OOMKilled'.repeat(1000)};`, `${POD}=Failed`],
        ['one with a newline', `${PODS}|OOMKilled\nsecret-text;Error;`, SECOND_ONLY],
        // A reason with the listing's own separators leaves the reasons untellable apart, so none is used.
        ['one that holds a `;`', `${PODS}|OOMKilled;secret-text;Error;`, NEITHER],
        ['one that holds a `|`', `${PODS}|x|secret-name=Failed;Error;`, SECOND_ONLY],
      ])('%s', async (_label, kubectlPrints, summary) => {
        expect(await failedMessage(kubectlPrints)).toBe(`${PREFIX} (pods: ${summary}): ${CLOSING}`);
      });

      test('takes no pod from a reason: no extra entry, and no log read under its name', async () => {
        const message = await failedMessage(`${POD}=Running |runtime-text secret-name=Failed;`);

        expect(message).toBe(`${PREFIX} (pods: ${POD}=Running): ${CLOSING}`);
        expect(callKinds()).not.toContain('failed-pod-log-tail');
      });

      test('still reads the log of a Failed pod whose entry carries a reason', async () => {
        const result = JSON.stringify({ success: false, error: { message: 'boom' } });

        const message = await failedMessage(`${POD}=Failed |OOMKilled;`, result);

        expect(message).toBe(`${PREFIX} (pods: ${POD}=Failed/OOMKilled; ${POD} result: boom): ${CLOSING}`);
      });

      // By name, not by position: containerStatuses is ordered by name, so an injected sidecar can come first.
      test("asks kubectl for the reason of the worker's container, by the name the Job gives it", async () => {
        await failedMessage(`${POD}=Failed |OOMKilled;`);

        const applied = (allCalls()[0][2] as { manifest: string }).manifest;
        const container = JSON.parse(applied).spec.template.spec.containers[0].name as string;
        const diagnostics = allCalls().find((call) => classify(call) === 'pod-diagnostics') as unknown[];
        expect((diagnostics[2] as { args: string[] }).args.at(-1)).toBe(
          'jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}{"|"}{range .items[*]}' +
            `{.status.containerStatuses[?(@.name=="${container}")].state.terminated.reason}{";"}{end}`
        );
      });

      test.each([
        ['kubectl fails', () => Promise.resolve(nestedFailureReply('Error from server (Forbidden)'))],
        ['the plugin call fails', () => Promise.resolve(rpcFailureReply('plugin down'))],
        ['the plugin call is rejected', () => Promise.reject(new Error('plugin timeout'))],
        ['the Job has no pod', () => Promise.resolve(okReply('|'))],
      ])('leaves the pods out of the message, and does not throw of its own, when %s', async (_label, diagnostics) => {
        vi.mocked(invokePluginTool)
          .mockResolvedValueOnce(okReply('applied'))
          .mockResolvedValueOnce(okReply('Failed'))
          .mockImplementationOnce(diagnostics);
        const run = await loadRunner();

        expect(await failureMessageOf(run())).toBe(`${PREFIX}: ${CLOSING}`);
      });
    });
  });
});

/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit, design D2, D3): the Job the runner is about to submit
 * is checked, and a request the cluster cannot take is refused before anything is submitted. Three request-sized values
 * (uri, content, metadata JSON) are each one environment value of the Job's container, which holds at most 131,072 bytes
 * less its variable's name, the "=" and the NUL; and the apply's copy of the whole Job, JSON-escaped, goes into one
 * annotation, which the cluster refuses over 262,144 bytes.
 *
 * The numbers are written out, not computed from the module, so a change to a rule or to a variable's name fails here.
 */
describe('the request size limits of a Job-mode ingest (#617)', () => {
  const originalEnv = process.env;
  const URI = 'https://github.com/test-org/test-repo/blob/main/docs/limits.md';
  const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  /** What the apply adds to the Job's compact JSON, and what the bound adds on top: key, empty annotations, newline, margin. */
  const ANNOTATION_KEY_BYTES = 48;
  const EMPTY_ANNOTATIONS_BYTES = 17;
  const NEWLINE_BYTES = 1;
  const MARGIN_BYTES = 1024;
  const BOUND_OVERHEAD = ANNOTATION_KEY_BYTES + EMPTY_ANNOTATIONS_BYTES + NEWLINE_BYTES + MARGIN_BYTES;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invokePluginTool).mockReset();
    process.env = { ...originalEnv };
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
    delete process.env.KNOWLEDGE_INGESTION_NAMESPACE;
    vi.mocked(isPluginInitialized).mockReturnValue(true);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const loadRunner = () => import('../../../src/core/knowledge-ingestion-job.js');
  const loadErrors = () => import('../../../src/core/knowledge-ingestion-job-error.js');

  type Request = { content: string; uri: string; metadata?: Record<string, unknown>; requestId: string };
  const request = (overrides: Partial<Request> = {}): Request => ({
    content: 'A document of ordinary prose, long enough to be ingested.',
    uri: URI,
    requestId: 'req-limits',
    ...overrides,
  });

  /** The error a function throws, or undefined when it returns. */
  const thrownBy = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  /** Ordinary markdown of exactly `bytes` ASCII bytes: prose lines with a quoted phrase, blank lines, no `<`, `>` or `&`. */
  const markdownOfBytes = (bytes: number): string =>
    `# Limits\n\n${'Ordinary markdown prose with words, commas, and "a quoted phrase" in a long line of text that wraps here.\n\n'.repeat(Math.ceil(bytes / 100))}`.slice(0, bytes);
  const metadataOfJsonBytes = (bytes: number) => ({ padding: 'p'.repeat(bytes - Buffer.byteLength(JSON.stringify({ padding: '' }))) });
  const uriOfBytes = (bytes: number) => `https://example.test/${'u'.repeat(bytes - 'https://example.test/'.length)}`;
  /** An object whose compact JSON text is exactly `bytes` bytes: `{"padding":""}` is 14 bytes. */
  const objectOfJsonBytes = (bytes: number) => ({ padding: 'p'.repeat(bytes - 14) });
  const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  describe('the content: at most 131,043 UTF-8 bytes, KNOWLEDGE_INGESTION_CONTENT', () => {
    test.each([
      ['ASCII', 'a'.repeat(131_043), 'a'.repeat(131_044), 131_044, 131_044],
      ['U+20AC (3 bytes each)', '€'.repeat(43_681), '€'.repeat(43_682), 43_682, 131_046],
      ['U+1F600 (4 bytes, 2 UTF-16 units, each)', '😀'.repeat(32_760), '😀'.repeat(32_761), 65_522, 131_044],
    ])('%s: the edge passes and one character more is refused', async (_label, atTheLimit, overTheLimit, overLength, overBytes) => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionRequestTooLargeError } = await loadErrors();

      expect(() => buildKnowledgeIngestionJobManifest(request({ content: atTheLimit }))).not.toThrow();

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: overTheLimit })));
      expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);
      expect((refusal as { code: string }).code).toBe('INVALID_CONTENT');
      expect((refusal as { details: unknown }).details).toEqual({ contentLength: overLength, contentBytes: overBytes, maxBytes: 131_043 });
      expect((refusal as Error).message).toContain('131,043 bytes');
    });

    test('the name the limit is derived from is the name the Job carries the content under', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KNOWLEDGE_INGESTION_CONTENT_ENV } = await import('../../../src/core/knowledge-ingestion-limits.js');
      const content = 'A document with a recognisable body.';

      const container = JSON.parse(buildKnowledgeIngestionJobManifest(request({ content })).manifest).spec.template.spec.containers[0];

      expect(KNOWLEDGE_INGESTION_CONTENT_ENV).toBe('KNOWLEDGE_INGESTION_CONTENT');
      expect(container.env).toContainEqual({ name: KNOWLEDGE_INGESTION_CONTENT_ENV, value: content });
    });
  });

  describe('the metadata: at most 131,042 bytes of JSON text, KNOWLEDGE_INGESTION_METADATA', () => {
    test('131,042 bytes pass and 131,043 are refused, naming the metadata and 131,042 bytes', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionRequestTooLargeError } = await loadErrors();

      expect(() => buildKnowledgeIngestionJobManifest(request({ metadata: metadataOfJsonBytes(131_042) }))).not.toThrow();

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ metadata: metadataOfJsonBytes(131_043) })));
      expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);
      expect((refusal as Error).message).toMatch(/metadata/i);
      expect((refusal as Error).message).toContain('131,042 bytes');
      // The details describe the metadata alone: its size and its own limit, and no contentBytes beside a maxBytes that is not
      // the content's (toEqual, so a stray field fails).
      expect((refusal as { code: string }).code).toBe('INVALID_CONTENT');
      expect((refusal as { details: unknown }).details).toEqual({
        contentLength: request().content.length,
        metadataBytes: 131_043,
        maxBytes: 131_042,
      });
    });

    test('the text counted is the JSON the Job carries: multi-byte characters count their bytes', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const fits = { padding: '€'.repeat(43_676) }; // {"padding":""} is 14 bytes: 14 + 3 x 43,676 = 131,042

      expect(jsonBytes(fits)).toBe(131_042);
      expect(() => buildKnowledgeIngestionJobManifest(request({ metadata: fits }))).not.toThrow();
      expect(() => buildKnowledgeIngestionJobManifest(request({ metadata: { padding: `${fits.padding}€` } }))).toThrow(/131,042 bytes/);
    });

    test('metadataBytes is the JSON text in bytes, not characters, and contentLength stays the content\'s characters', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const metadata = { padding: '€'.repeat(43_677) }; // 14 + 3 x 43,677 = 131,045 bytes, 43,691 characters of JSON text
      const content = '€'.repeat(60); // 60 characters, 180 bytes: contentBytes would differ from contentLength

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content, metadata }))) as { details: unknown };

      expect(refusal.details).toEqual({ contentLength: 60, metadataBytes: 131_045, maxBytes: 131_042 });
    });
  });

  describe('the uri: at most 131,047 bytes, KNOWLEDGE_INGESTION_URI', () => {
    test('131,047 bytes pass and 131,048 are refused, naming the uri and 131,047 bytes', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionRequestTooLargeError } = await loadErrors();

      expect(() => buildKnowledgeIngestionJobManifest(request({ uri: uriOfBytes(131_047) }))).not.toThrow();

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ uri: uriOfBytes(131_048) })));
      expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);
      expect((refusal as Error).message).toMatch(/uri/i);
      expect((refusal as Error).message).toContain('131,047 bytes');
      // The details describe the uri alone: its size and its own limit, and no contentBytes beside a maxBytes that is not the
      // content's (toEqual, so a stray field fails).
      expect((refusal as { code: string }).code).toBe('INVALID_CONTENT');
      expect((refusal as { details: unknown }).details).toEqual({
        contentLength: request().content.length,
        uriBytes: 131_048,
        maxBytes: 131_047,
      });
    });

    test('uriBytes is the uri in bytes, not characters, and contentLength stays the content\'s characters', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const uri = `https://example.test/${'€'.repeat(43_676)}`; // 21 + 3 x 43,676 = 131,049 bytes, 43,697 characters
      const content = '€'.repeat(60);

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content, uri }))) as { details: unknown };

      expect(refusal.details).toEqual({ contentLength: 60, uriBytes: 131_049, maxBytes: 131_047 });
    });
  });

  describe('the annotation bound: the apply copies the whole Job into one annotation of at most 262,144 bytes', () => {
    test('131,000 bytes of < > & are inside the byte limit and refused by the bound, naming 262,144 bytes', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionRequestTooLargeError } = await loadErrors();
      const content = `HOSTILECONTENT ${'<>&'.repeat(43_662)}`.slice(0, 131_000);
      expect(Buffer.byteLength(content)).toBe(131_000);

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content })));

      expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);
      expect(refusal).toMatchObject({
        code: 'INVALID_CONTENT',
        details: { contentLength: 131_000, contentBytes: 131_000, maxAnnotationBytes: 262_144 },
      });
      const { annotationBytes } = (refusal as { details: { annotationBytes: number } }).details;
      // About 131,000 + 5 x 130,985 of escapes + the rest of the Job.
      expect(annotationBytes).toBeGreaterThan(780_000);
      expect((refusal as Error).message).toContain('262,144 bytes');
      expect(Object.keys((refusal as { details: object }).details).sort()).toEqual(
        ['annotationBytes', 'contentBytes', 'contentLength', 'maxAnnotationBytes']
      );
    });

    test('ordinary markdown of exactly 131,043 bytes is accepted, with a bound far below 262,144', async () => {
      const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();

      const { manifest } = buildKnowledgeIngestionJobManifest(request({ content: markdownOfBytes(131_043) }));

      const bound = jobAnnotationBoundBytes(JSON.parse(manifest));
      // The markdown has no character that the apply writes longer than JSON.stringify does, so the bound is the compact
      // JSON (the quotes and line breaks escaped, a few per cent), the apply's additions and the margin.
      expect(bound).toBe(jsonBytes(JSON.parse(manifest)) + BOUND_OVERHEAD);
      expect(bound).toBeGreaterThan(131_043);
      expect(bound).toBeLessThan(150_000);
    });

    test('the bound counts the real manifest as it is submitted, #618\'s automountServiceAccountToken included: a field added to it can never leave the bound behind', async () => {
      const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();
      const content = markdownOfBytes(131_043);
      const build = (metadataJsonBytes: number) => buildKnowledgeIngestionJobManifest(request({ content, metadata: metadataOfJsonBytes(metadataJsonBytes) }));
      /** The compact JSON of the Job as it is submitted: what the apply copies into its annotation. */
      const compactBytes = (built: { manifest: string }) => jsonBytes(JSON.parse(built.manifest));

      // The real manifest, with the field #618 added to the pod spec.
      const built = build(1_000);
      const submitted = JSON.parse(built.manifest);
      expect(submitted.spec.template.spec.automountServiceAccountToken).toBe(false);

      // At least the real manifest's compact JSON, the 48-byte key, 17 bytes of empty annotations, a newline, and one more byte.
      expect(jobAnnotationBoundBytes(submitted)).toBeGreaterThanOrEqual(compactBytes(built) + 48 + 17 + 1 + 1);

      // And the bound the guard itself computes for the real manifest is exactly its compact JSON + 66 + the 1,024-byte margin (the
      // content has no `<`, `>` or `&`, and each `p` of the metadata is one byte in the compact JSON): the Job whose bound is
      // 262,144 is accepted and the one a byte larger is refused with 262,145. A field added to the submitted manifest outside
      // the object the guard measures would make the guard's bound lower than this, and the larger Job would not be refused.
      const fitsAt = 1_000 + (262_144 - BOUND_OVERHEAD - compactBytes(built));
      expect(fitsAt).toBeGreaterThan(100_000);
      expect(fitsAt).toBeLessThan(131_042);
      expect(compactBytes(build(fitsAt)) + BOUND_OVERHEAD).toBe(262_144);
      expect(() => build(fitsAt)).not.toThrow();
      expect(thrownBy(() => build(fitsAt + 1))).toMatchObject({
        code: 'INVALID_CONTENT',
        details: { contentBytes: 131_043, annotationBytes: 262_145, maxAnnotationBytes: 262_144 },
      });
    });

    test('a refusal by the bound counts the characters of the metadata too, not only the content', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const metadata = { escapes: '<>&'.repeat(40_000) }; // 120,000 bytes of JSON text, under its own limit; each character takes six bytes in the apply

      expect(() => buildKnowledgeIngestionJobManifest(request({ metadata }))).toThrow(/262,144 bytes/);
    });

    describe('jobAnnotationBoundBytes', () => {
      test('a Job with nothing to escape: its compact JSON, the 48-byte key, 17 bytes of empty annotations, a newline, a 1,024-byte margin', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const manifest = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'kb-ingest-x' }, spec: { content: 'plain text' } };

        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + 48 + 17 + 1 + 1024);
        expect(Buffer.byteLength('kubectl.kubernetes.io/last-applied-configuration')).toBe(48);
        expect(Buffer.byteLength(',"annotations":{}')).toBe(17);
      });

      test.each([
        ['<', 5],
        ['>', 5],
        ['&', 5],
        ['\u0008', 0], // CR-001: Go 1.22 and later write `\b` and `\f`, two bytes like JSON.stringify
        ['\u000c', 0],
        [' ', 3],
        [' ', 3],
      ])('%j adds %i bytes each beyond its JSON text', async (character, extraBytes) => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const manifest = { spec: { content: `x${character.repeat(100)}` } };

        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + 100 * extraBytes + BOUND_OVERHEAD);
      });

      test('a backslash before b or f is a backslash, not the escape of U+0008 or U+000C, and adds nothing', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();

        for (const text of ['\\b'.repeat(50), '\\f'.repeat(50), '\\\\b'.repeat(50), '\u0001'.repeat(50), 'line\nbreak\ttab "quote"']) {
          const manifest = { spec: { content: text } };
          expect(jobAnnotationBoundBytes(manifest), JSON.stringify(text)).toBe(jsonBytes(manifest) + BOUND_OVERHEAD);
        }
      });

      test('a backslash before < is a backslash and a <, which adds five bytes', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const manifest = { spec: { content: '\\<'.repeat(50) } };

        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + 50 * 5 + BOUND_OVERHEAD);
      });

      test('the terms are counted over the whole Job, keys and every value, not only the content', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const manifest = {
          metadata: { name: '<', labels: { a: '>' } },
          spec: { 'k&ey': ' ', args: ['&', '\u000c'], uri: 'https://x/?a=1&b=2' },
        };

        // < in a value, > in a value, & in a key, U+2028, & and U+000C in the array (the U+000C adds nothing), & in the uri: 5 x 5 + 3
        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + 5 * 5 + 3 + BOUND_OVERHEAD);
      });

      // The research of this change, on the real cluster: a probe Job whose content is N ASCII bytes has an annotation of N + 2,191
      // bytes (key included): the cluster took N = 259,953 (exactly 262,144) and refused 259,954. The probe's compact JSON is
      // N + 2,125 bytes: 2,125 + 17 + 1 + 48 = 2,191.
      test.each([259_953, 259_954])('at the research edge, N = %i bytes of content: the bound is not below the real annotation', async (n) => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const probe = objectOfJsonBytes(n + 2_125);
        const realAnnotation = jsonBytes(probe) + 17 + 1 + 48;

        expect(realAnnotation).toBe(n + 2_191);
        expect(jobAnnotationBoundBytes(probe)).toBeGreaterThanOrEqual(realAnnotation);
        expect(jobAnnotationBoundBytes(probe)).toBeGreaterThan(262_144);
      });

      test('the bound for a 131,043-byte ASCII Job is far below the limit, with the real manifest outside the content about 2.1 KB', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const probe = objectOfJsonBytes(131_043 + 2_125);

        expect(jobAnnotationBoundBytes(probe)).toBe(131_043 + 2_125 + 1_090);
        expect(jobAnnotationBoundBytes(probe)).toBeLessThan(140_000);
      });
    });

    // Review finding CR-001 (PR #636, design D2): Go 1.22 and later write U+0008 and U+000C as the two-byte `\b` and `\f`, the same as
    // JSON.stringify, and the images pin kubectl v1.36.0, so the bound adds nothing per character for them. Counting them at +5 each
    // was an unbounded over-count: 40,000 form feeds are about 80 KB in the annotation and were counted at about 280 KB, and the
    // Job was refused although it is far inside the 1 KiB margin the spec allows for a false refusal.
    describe('U+0008 and U+000C are written by the apply as the same two bytes as JSON.stringify: the bound adds nothing for them', () => {
      const FORM_FEED = '\u000c';
      const BACKSPACE = '\u0008';
      /** The documents of the finding: about 60,000 bytes of ordinary markdown, then 40,000 control characters (20,000 of each in the third). */
      const documents: Array<[string, string]> = [
        ['40,000 U+000C', FORM_FEED.repeat(40_000)],
        ['40,000 U+0008', BACKSPACE.repeat(40_000)],
        ['20,000 U+000C and 20,000 U+0008', `${FORM_FEED}${BACKSPACE}`.repeat(20_000)],
      ];
      /** The characters of `<`, `>`, `&`, U+2028 and U+2029 mixed in among the control characters (1,000 times 3 and 2 of them). */
      const mixedIn = '<\u000c>\u0008&\u2028\u2029'.repeat(1_000);
      const MIXED_HTML_CHARACTERS = 3_000;
      const MIXED_SEPARATOR_CHARACTERS = 2_000;
      const CONTROL_CHARACTERS = 40_000;
      const OLD_EXTRA_PER_CONTROL_CHARACTER = 5;

      /** The model of the bound, written here and not taken from the code: the compact JSON, the fixed terms, 5 for each `<` `>` `&` and 3 for each U+2028 U+2029 of that JSON, and nothing for any control character. */
      const modelBound = (manifest: unknown): number => {
        const json = JSON.stringify(manifest);
        const htmlCharacters = (json.match(/[<>&]/g) ?? []).length;
        const separatorCharacters = (json.match(/[\u2028\u2029]/g) ?? []).length;
        return Buffer.byteLength(json) + BOUND_OVERHEAD + 5 * htmlCharacters + 3 * separatorCharacters;
      };
      const contentOf = (manifestJson: string): string => {
        const container = JSON.parse(manifestJson).spec.template.spec.containers[0];
        return container.env.find((entry: { name: string }) => entry.name === 'KNOWLEDGE_INGESTION_CONTENT').value;
      };
      const countOf = (text: string, character: string): number => text.split(character).length - 1;

      test.each(documents)('%s in about 60,000 bytes of markdown: the Job is accepted and its bound is the compact JSON and the fixed terms', async (_label, controls) => {
        const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();
        const content = markdownOfBytes(60_000) + controls;
        expect(Buffer.byteLength(content)).toBe(100_000); // inside the 131,043-byte limit of the content

        const { manifest } = buildKnowledgeIngestionJobManifest(request({ content })); // not refused
        const submitted = JSON.parse(manifest);

        // The control characters are in the submitted Job, and the document has none of the characters that the apply writes longer.
        const submittedContent = contentOf(manifest);
        expect(countOf(submittedContent, FORM_FEED) + countOf(submittedContent, BACKSPACE)).toBe(CONTROL_CHARACTERS);
        expect(JSON.stringify(submitted)).not.toMatch(/[<>&\u2028\u2029]/);

        const expected = jsonBytes(submitted) + BOUND_OVERHEAD;
        expect(modelBound(submitted)).toBe(expected);
        expect(jobAnnotationBoundBytes(submitted)).toBe(expected);
        // The point of the finding: counted at +5 each, the same Job was over 262,144 and refused.
        expect(expected + OLD_EXTRA_PER_CONTROL_CHARACTER * CONTROL_CHARACTERS).toBeGreaterThan(262_144);
        expect(expected).toBeLessThan(262_144);
      });

      test.each(documents)('%s with < > & U+2028 and U+2029 mixed in: accepted, and the 5 and 3 bytes of those characters are still counted', async (_label, controls) => {
        const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();
        const content = markdownOfBytes(60_000) + controls + mixedIn;

        const { manifest } = buildKnowledgeIngestionJobManifest(request({ content })); // not refused
        const submitted = JSON.parse(manifest);

        // The characters that the apply writes longer are all in the submitted Job (the U+000C and U+0008 of the mix are control characters too).
        const submittedContent = contentOf(manifest);
        expect(countOf(submittedContent, '<') + countOf(submittedContent, '>') + countOf(submittedContent, '&')).toBe(MIXED_HTML_CHARACTERS);
        expect(countOf(submittedContent, '\u2028') + countOf(submittedContent, '\u2029')).toBe(MIXED_SEPARATOR_CHARACTERS);

        const expected = jsonBytes(submitted) + BOUND_OVERHEAD + 5 * MIXED_HTML_CHARACTERS + 3 * MIXED_SEPARATOR_CHARACTERS;
        expect(modelBound(submitted)).toBe(expected);
        expect(jobAnnotationBoundBytes(submitted)).toBe(expected);
      });

      test('a pair `\\b` or `\\f` of the JSON, next to a backslash in the text before b or f, adds nothing: the pair is matched whole, the text is not an escape', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        // Per unit: U+0008, a text `\b`, U+000C, a text `\f`, a backslash then U+0008, a text `\\b` (two backslashes then b).
        const unit = `${BACKSPACE}\\b${FORM_FEED}\\f\\${BACKSPACE}\\\\b`;
        const manifest = { spec: { content: unit.repeat(50) } };

        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + BOUND_OVERHEAD);
      });

      test('a backslash right before a < or a > in the text does not hide it, and a pair `\\b` before it is not taken for it', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const manifest = { spec: { content: `${BACKSPACE}<${FORM_FEED}>\\<\\>`.repeat(50) } };

        // Per unit, four of the characters are `<` or `>` (two of them behind a backslash of the text): five bytes each; the U+0008 and the U+000C add nothing.
        expect(jobAnnotationBoundBytes(manifest)).toBe(jsonBytes(manifest) + 50 * 4 * 5 + BOUND_OVERHEAD);
      });

      test('control characters in the metadata reach the Job as the text `\\f` and `\\b` of the metadata JSON, escaped once more, and add nothing', async () => {
        const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();
        const metadata = { note: `${FORM_FEED}${BACKSPACE}`.repeat(20_000) }; // 80,000 bytes of metadata JSON, under its own limit

        const { manifest } = buildKnowledgeIngestionJobManifest(request({ metadata })); // not refused
        const submitted = JSON.parse(manifest);

        expect(jobAnnotationBoundBytes(submitted)).toBe(jsonBytes(submitted) + BOUND_OVERHEAD);
        expect(jobAnnotationBoundBytes(submitted)).toBeLessThan(262_144);
      });

      test.each(documents)('the edge of the bound with %s in the markdown: the Job whose bound is exactly 262,144 is accepted and one byte more is refused', async (_label, controls) => {
        const { buildKnowledgeIngestionJobManifest } = await loadRunner();
        const content = markdownOfBytes(60_000) + controls;
        const build = (metadataJsonBytes: number) => buildKnowledgeIngestionJobManifest(request({ content, metadata: metadataOfJsonBytes(metadataJsonBytes) }));
        const compactBytes = (built: { manifest: string }) => jsonBytes(JSON.parse(built.manifest));

        // The compact JSON of the real Job at a metadata of 1,000 bytes, and the metadata that brings the bound to exactly 262,144
        // (each `p` of the metadata is one byte in the compact JSON; the document has no `<`, `>` or `&`).
        const fitsAt = 1_000 + (262_144 - BOUND_OVERHEAD - compactBytes(build(1_000)));
        expect(fitsAt).toBeGreaterThan(100_000);
        expect(fitsAt).toBeLessThan(131_042);
        expect(compactBytes(build(fitsAt)) + BOUND_OVERHEAD).toBe(262_144);
        expect(() => build(fitsAt)).not.toThrow();
        expect(thrownBy(() => build(fitsAt + 1))).toMatchObject({
          code: 'INVALID_CONTENT',
          details: { contentBytes: 100_000, annotationBytes: 262_145, maxAnnotationBytes: 262_144 },
        });
      });
    });

    describe('assertJobRequestWithinLimits at the edge of the bound', () => {
      const small = { uri: URI, content: 'A small document.', metadataJson: '{}' };

      /** An object whose compact JSON text is exactly `bytes` bytes and is made of control characters: `{"padding":""}` is 14 bytes, U+000C and U+0008 two each; an odd byte left over is one `p`. */
      const controlObjectOfJsonBytes = (bytes: number) => {
        const free = bytes - 14;
        const controls = Math.floor(free / 2);
        return { padding: `${'\u000c\u0008'.repeat(Math.floor(controls / 2))}${'\u000c'.repeat(controls % 2)}${'p'.repeat(free % 2)}` };
      };

      test('a Job of U+000C and U+0008 whose compact JSON puts the bound at exactly 262,144 bytes is accepted and one byte more is refused', async () => {
        const { assertJobRequestWithinLimits, jobAnnotationBoundBytes } = await loadRunner();
        const fits = controlObjectOfJsonBytes(262_144 - BOUND_OVERHEAD); // 130,520 control characters
        const over = controlObjectOfJsonBytes(262_144 - BOUND_OVERHEAD + 1); // the same and one `p`
        expect(jsonBytes(fits)).toBe(262_144 - BOUND_OVERHEAD);
        expect(jsonBytes(over)).toBe(262_144 - BOUND_OVERHEAD + 1);

        expect(jobAnnotationBoundBytes(fits)).toBe(262_144);
        expect(() => assertJobRequestWithinLimits(fits, small)).not.toThrow();
        expect(jobAnnotationBoundBytes(over)).toBe(262_145);
        expect(thrownBy(() => assertJobRequestWithinLimits(over, small))).toMatchObject({
          code: 'INVALID_CONTENT',
          details: { contentLength: 17, contentBytes: 17, annotationBytes: 262_145, maxAnnotationBytes: 262_144 },
        });
      });

      test('a Job whose bound is exactly 262,144 bytes is accepted and one byte more is refused', async () => {
        const { assertJobRequestWithinLimits, jobAnnotationBoundBytes } = await loadRunner();
        const fits = objectOfJsonBytes(262_144 - BOUND_OVERHEAD);
        const over = objectOfJsonBytes(262_144 - BOUND_OVERHEAD + 1);

        expect(jobAnnotationBoundBytes(fits)).toBe(262_144);
        expect(() => assertJobRequestWithinLimits(fits, small)).not.toThrow();
        expect(jobAnnotationBoundBytes(over)).toBe(262_145);
        expect(thrownBy(() => assertJobRequestWithinLimits(over, small))).toMatchObject({
          code: 'INVALID_CONTENT',
          details: { contentLength: 17, contentBytes: 17, annotationBytes: 262_145, maxAnnotationBytes: 262_144 },
        });
      });

      test('the bound at the accepted edge is not below the real annotation there', async () => {
        const { jobAnnotationBoundBytes } = await loadRunner();
        const fits = objectOfJsonBytes(262_144 - BOUND_OVERHEAD);

        expect(jobAnnotationBoundBytes(fits)).toBeGreaterThanOrEqual(jsonBytes(fits) + 17 + 1 + 48);
      });
    });
  });

  describe('the refusal', () => {
    test('is a KnowledgeIngestionJobError with code INVALID_CONTENT and details that are whole numbers only', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionJobError, KnowledgeIngestionRequestTooLargeError } = await loadErrors();

      const refusals = [
        thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: 'a'.repeat(131_044) }))),
        thrownBy(() => buildKnowledgeIngestionJobManifest(request({ metadata: metadataOfJsonBytes(131_043) }))),
        thrownBy(() => buildKnowledgeIngestionJobManifest(request({ uri: uriOfBytes(131_048) }))),
        thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: '<'.repeat(100_000) }))),
      ];

      for (const refusal of refusals) {
        expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);
        expect(refusal).toBeInstanceOf(KnowledgeIngestionJobError);
        expect(refusal).toBeInstanceOf(Error);
        const { code, details } = refusal as { code: string; details: Record<string, unknown> };
        expect(code).toBe('INVALID_CONTENT');
        expect(Object.keys(details).length).toBeGreaterThanOrEqual(3);
        for (const value of Object.values(details)) expect(Number.isSafeInteger(value)).toBe(true);
      }
    });

    test('each refusal names the size of the one input that is too large and the limit that input exceeded, and no other input\'s size', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const keysOf = (input: Request) =>
        Object.keys((thrownBy(() => buildKnowledgeIngestionJobManifest(input)) as { details: object }).details).sort();

      expect(keysOf(request({ content: 'a'.repeat(131_044) }))).toEqual(['contentBytes', 'contentLength', 'maxBytes']);
      expect(keysOf(request({ metadata: metadataOfJsonBytes(131_043) }))).toEqual(['contentLength', 'maxBytes', 'metadataBytes']);
      expect(keysOf(request({ uri: uriOfBytes(131_048) }))).toEqual(['contentLength', 'maxBytes', 'uriBytes']);
      expect(keysOf(request({ content: '<'.repeat(100_000) }))).toEqual(['annotationBytes', 'contentBytes', 'contentLength', 'maxAnnotationBytes']);
    });

    test('holds no part of the content, the metadata or the uri, in its message or its details', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const hostile = [
        request({ content: `HOSTILECONTENT ${'a'.repeat(131_100)}` }),
        request({ metadata: { secret: 'HOSTILEMETADATA', ...metadataOfJsonBytes(131_100) } }),
        request({ uri: `https://example.test/HOSTILEURI${'u'.repeat(131_100)}` }),
        request({ content: `HOSTILECONTENT ${'<>&'.repeat(43_000)}`, metadata: { secret: 'HOSTILEMETADATA' } }),
      ];

      for (const input of hostile) {
        const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(input)) as { message: string; details: object };
        expect(refusal, JSON.stringify(input).slice(0, 80)).toBeInstanceOf(Error);
        const everything = JSON.stringify({ message: refusal.message, details: refusal.details });
        for (const canary of ['HOSTILECONTENT', 'HOSTILEMETADATA', 'HOSTILEURI']) expect(everything).not.toContain(canary);
      }
    });

    test('REST and MCP say the same words: the REST classification builds, from a refusal\'s own details, the refusal\'s own message, byte for byte (audit AU-002)', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { classifyIngestFailure } = await import('../../../src/core/knowledge-ingest-conflict.js');
      const { checkKnowledgeContentLength } = await import('../../../src/interfaces/request-limits.js');
      type Refusal = { code: string; message: string; details: Record<string, number> };

      const refusals: Array<[string, Refusal]> = [
        ['the guard: the content', thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: 'a'.repeat(131_044) }))) as Refusal],
        ['the guard: the metadata', thrownBy(() => buildKnowledgeIngestionJobManifest(request({ metadata: metadataOfJsonBytes(131_043) }))) as Refusal],
        ['the guard: the uri', thrownBy(() => buildKnowledgeIngestionJobManifest(request({ uri: uriOfBytes(131_048) }))) as Refusal],
        ['the guard: the annotation', thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: '<'.repeat(100_000) }))) as Refusal],
        ['the shared content check', checkKnowledgeContentLength('a'.repeat(131_044), { KNOWLEDGE_INGESTION_MODE: 'job' }) as Refusal],
        ['the shared content check, in euros', checkKnowledgeContentLength('€'.repeat(43_682), { KNOWLEDGE_INGESTION_MODE: 'job' }) as Refusal],
      ];

      for (const [label, refusal] of refusals) {
        expect(refusal, label).toBeTruthy();
        // What the handler returns for the refusal, with a message that is not the refusal's own: only the numbers can give the words back.
        const answer = classifyIngestFailure({
          success: false,
          error: { message: 'HOSTILE text that a forwarded error could carry', code: refusal.code, operation: 'ingest', ...refusal.details },
        });

        expect(answer.status, label).toBe(400);
        expect(answer.code, label).toBe('INVALID_CONTENT');
        expect(answer.message, label).toBe(refusal.message);
        expect(answer.details, label).toEqual(refusal.details);
      }
    });

    test('the content is checked before the metadata, the metadata before the uri, and all before the bound', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const everythingTooLarge = request({
        content: '<'.repeat(131_100),
        metadata: metadataOfJsonBytes(131_100),
        uri: uriOfBytes(131_100),
      });

      expect(() => buildKnowledgeIngestionJobManifest(everythingTooLarge)).toThrow(/content/i);
      expect(() => buildKnowledgeIngestionJobManifest({ ...everythingTooLarge, content: 'fine' })).toThrow(/metadata/i);
      expect(() => buildKnowledgeIngestionJobManifest({ ...everythingTooLarge, content: 'fine', metadata: undefined })).toThrow(/uri/i);
    });
  });

  // GitHub issue #712: Kubernetes expands `$$` and `$(NAME)` in an env `value`, so the builder writes each `$` of the caller's
  // three values as `$$`, and the byte limits count the value as the Job writes it.
  describe('caller text and Kubernetes env expansion (#712)', () => {
    const TEXT = 'run `echo $$`, read $(EMBEDDINGS_PROVIDER) and $(SOME_SERVICE_HOST), pay $5 or $€';
    const envOf = (manifest: string): Record<string, string> =>
      Object.fromEntries(
        JSON.parse(manifest).spec.template.spec.containers[0].env.map((entry: { name: string; value?: string }) => [entry.name, entry.value])
      );

    test('the uri, the content and the metadata are written with each $ doubled, so the worker reads exactly what was sent', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const uri = 'docs:$$/$(EMBEDDINGS_PROVIDER)/a$b';
      const metadata = { snippet: TEXT, '$(EMBEDDINGS_PROVIDER)': '$$' };

      const env = envOf(buildKnowledgeIngestionJobManifest(request({ uri, content: TEXT, metadata })).manifest);

      expect(env.KNOWLEDGE_INGESTION_URI).toBe('docs:$$$$/$$(EMBEDDINGS_PROVIDER)/a$$b');
      expect(env.KNOWLEDGE_INGESTION_CONTENT).toBe(TEXT.split('$').join('$$'));
      const variables = { EMBEDDINGS_PROVIDER: env.EMBEDDINGS_PROVIDER, SOME_SERVICE_HOST: '10.0.0.7' };
      expect(kubeletExpand(env.KNOWLEDGE_INGESTION_URI, variables)).toBe(uri);
      expect(kubeletExpand(env.KNOWLEDGE_INGESTION_CONTENT, variables)).toBe(TEXT);
      expect(kubeletExpand(env.KNOWLEDGE_INGESTION_METADATA, variables)).toBe(JSON.stringify(metadata));
    });

    test.each([
      ['content', { content: 'a$'.repeat(2) + 'b'.repeat(131_043 - 6) }, { content: 'a$'.repeat(2) + 'b'.repeat(131_043 - 5) }],
      ['content of only $', { content: `${'$'.repeat(65_521)}a` }, { content: '$'.repeat(65_522) }],
    ])('%s: 131,043 bytes as written pass and 131,044 are refused', async (_label, fits, over) => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();

      expect(() => buildKnowledgeIngestionJobManifest(request(fits))).not.toThrow();
      expect(thrownBy(() => buildKnowledgeIngestionJobManifest(request(over)))).toMatchObject({
        code: 'INVALID_CONTENT',
        details: { contentLength: over.content.length, contentBytes: 131_044, maxBytes: 131_043 },
      });
    });

    test('metadata: 131,042 bytes as written pass and 131,043 are refused, naming the bytes as written', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      // {"padding":""} is 14 bytes; 65,514 x `$` are 131,028 bytes as written: 131,042 in all.
      const fits = { padding: '$'.repeat(65_514) };

      expect(() => buildKnowledgeIngestionJobManifest(request({ metadata: fits }))).not.toThrow();
      expect(thrownBy(() => buildKnowledgeIngestionJobManifest(request({ metadata: { padding: `${fits.padding}p` } })))).toMatchObject({
        details: { metadataBytes: 131_043, maxBytes: 131_042 },
      });
    });

    test('uri: 131,047 bytes as written pass and 131,048 are refused', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const fits = `docs:a${'$'.repeat(65_520)}b`; // 7 bytes of text and 131,040 of dollars as written

      expect(() => buildKnowledgeIngestionJobManifest(request({ uri: fits }))).not.toThrow();
      expect(thrownBy(() => buildKnowledgeIngestionJobManifest(request({ uri: `${fits}c` })))).toMatchObject({
        details: { uriBytes: 131_048, maxBytes: 131_047 },
      });
    });

    test('the annotation bound counts the value as written: the same document fits without $ and is refused with them', async () => {
      const { buildKnowledgeIngestionJobManifest, jobAnnotationBoundBytes } = await loadRunner();
      // 65,521 x `$` are 131,042 bytes as written, inside the content's own limit; with 130,000 bytes of metadata that is
      // over the 262,144 of the annotation, which the same number of letters stays well under.
      const metadata = metadataOfJsonBytes(130_000);
      const plain = buildKnowledgeIngestionJobManifest(request({ content: 'a'.repeat(65_521), metadata }));
      const plainBound = jobAnnotationBoundBytes(JSON.parse(plain.manifest));

      expect(plainBound).toBeLessThan(262_144);
      expect(thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content: '$'.repeat(65_521), metadata })))).toMatchObject({
        code: 'INVALID_CONTENT',
        details: { contentBytes: 131_042, annotationBytes: plainBound + 65_521, maxAnnotationBytes: 262_144 },
      });
    });
  });

  // GitHub issue #629: a container's environment cannot hold U+0000, so a Job that carries one has pods that never start.
  describe('caller text with U+0000 (#629)', () => {
    const PROSE = 'A document of ordinary prose.';

    test.each([
      ['at the start', `\u0000${PROSE}`, 0],
      ['in the middle', `A doc\u0000ument of ordinary prose.`, 5],
      ['at the end', `${PROSE}\u0000`, PROSE.length],
    ])('content with U+0000 %s is refused, naming the cause and its position', async (_label, content, contentNulIndex) => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();
      const { KnowledgeIngestionRequestRefusedError } = await loadErrors();

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ content })));

      expect(refusal).toBeInstanceOf(KnowledgeIngestionRequestRefusedError);
      expect((refusal as { code: string }).code).toBe('INVALID_CONTENT');
      expect((refusal as { details: unknown }).details).toEqual({ contentLength: content.length, contentNulIndex });
      expect((refusal as Error).message).toMatch(/^Content must not contain the character U\+0000 \(NUL\)/);
      expect((refusal as Error).message).not.toContain('ordinary prose');
    });

    test('a uri with U+0000 is refused, naming the uri', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();

      const refusal = thrownBy(() => buildKnowledgeIngestionJobManifest(request({ uri: 'docs:a\u0000b' })));

      expect(refusal).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: request().content.length, uriNulIndex: 6 } });
      expect((refusal as Error).message).toMatch(/^The uri must not contain the character U\+0000 \(NUL\)/);
    });

    test('metadata with U+0000 is not refused: its JSON text holds the six characters of the escape, no NUL', async () => {
      const { buildKnowledgeIngestionJobManifest } = await loadRunner();

      const { manifest } = buildKnowledgeIngestionJobManifest(request({ metadata: { note: 'a\u0000b' } }));

      const env = JSON.parse(manifest).spec.template.spec.containers[0].env as Array<{ name: string; value?: string }>;
      expect(env.find((entry) => entry.name === 'KNOWLEDGE_INGESTION_METADATA')?.value).toBe('{"note":"a\\u0000b"}');
    });

    test('the runner submits nothing for content with U+0000', async () => {
      const { runKnowledgeIngestionJob } = await loadRunner();

      await expect(runKnowledgeIngestionJob(request({ content: `${PROSE}\u0000` }), mockLogger as never)).rejects.toMatchObject({
        code: 'INVALID_CONTENT',
      });

      expect(invokePluginTool).not.toHaveBeenCalled();
    });
  });

  describe('runKnowledgeIngestionJob submits nothing for a refused request', () => {
    test.each([
      ['content of 131,044 bytes', () => request({ content: 'a'.repeat(131_044) })],
      ['content of 43,682 x U+20AC', () => request({ content: '€'.repeat(43_682) })],
      ['metadata of 131,043 bytes of JSON', () => request({ metadata: metadataOfJsonBytes(131_043) })],
      ['a uri of 131,048 bytes', () => request({ uri: uriOfBytes(131_048) })],
      ['131,000 bytes of < > &', () => request({ content: '<>&'.repeat(43_666) })],
    ])('%s: the error is thrown and the plugin is never called', async (_label, makeRequest) => {
      const { runKnowledgeIngestionJob } = await loadRunner();
      const { KnowledgeIngestionRequestTooLargeError } = await loadErrors();

      await expect(runKnowledgeIngestionJob(makeRequest(), mockLogger as never)).rejects.toBeInstanceOf(KnowledgeIngestionRequestTooLargeError);

      expect(invokePluginTool).not.toHaveBeenCalled();
    });

    test('ordinary markdown of exactly 131,043 bytes is submitted: kubectl_apply is the first call, with the unchanged manifest', async () => {
      const { runKnowledgeIngestionJob, buildKnowledgeIngestionJobManifest } = await loadRunner();
      const content = markdownOfBytes(131_043);
      vi.mocked(invokePluginTool).mockResolvedValueOnce({ success: false, error: { message: 'stopped by the test' } } as never);

      await expect(runKnowledgeIngestionJob(request({ content }), mockLogger as never)).rejects.toThrow('stopped by the test');

      expect(invokePluginTool).toHaveBeenCalledTimes(1);
      expect(invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'kubectl_apply', {
        manifest: buildKnowledgeIngestionJobManifest(request({ content })).manifest,
        namespace: 'nlp-ms',
      });
    });
  });
});
