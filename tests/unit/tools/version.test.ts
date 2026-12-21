/**
 * Unit Tests: version tool — pure logic (CR-009 group 6.1)
 *
 * Deliberately NOT a second copy of the `version` integration batch. That batch
 * already exercises handleVersionTool end-to-end against a live cluster, Qdrant
 * and an AI provider, and CR-009 records this module as partially mitigated by
 * it. What the integration test cannot reach is covered here instead:
 *
 *  - getVersionInfo's package.json read, including the unreadable fallback
 *  - getTracingStatus's mapping of config + tracer state
 *  - getKyvernoStatusViaPlugin's branch matrix — a live cluster can only ever
 *    be in ONE Kyverno state per run, so "installed but webhook not ready",
 *    "CRD missing", "malformed deployment JSON" etc. are unreachable there.
 *
 * The Qdrant/AI/Kubernetes probes (getVectorDBStatus, getEmbeddingStatus,
 * getAIProviderStatus, getCapabilityStatus) are intentionally left to the
 * integration batch — unit-testing them would mean asserting on mock wiring.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  invokePluginTool: vi.fn(),
  loadTracingConfig: vi.fn(),
  getTracer: vi.fn(),
  /** When set, overrides fs.readFileSync; otherwise the real one is used. */
  readFileSyncOverride: null as null | ((...args: unknown[]) => unknown),
}));

// A spy can't be installed on an ESM namespace export, so fs is replaced by a
// pass-through that defers to the real implementation unless a test opts in.
// Everything else in the graph keeps reading real files.
vi.mock('fs', async (importActual) => {
  const actual = await importActual<typeof import('fs')>();
  const readFileSync = (...args: unknown[]) =>
    mocks.readFileSyncOverride
      ? mocks.readFileSyncOverride(...args)
      : (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

vi.mock('../../../src/core/plugin-registry', async (importActual) => ({
  ...(await importActual<object>()),
  invokePluginTool: mocks.invokePluginTool,
}));

vi.mock('../../../src/core/tracing/config', async (importActual) => ({
  ...(await importActual<object>()),
  loadTracingConfig: mocks.loadTracingConfig,
}));

vi.mock('../../../src/core/tracing', async (importActual) => ({
  ...(await importActual<object>()),
  getTracer: mocks.getTracer,
}));

import {
  VERSION_TOOL_NAME,
  VERSION_TOOL_DESCRIPTION,
  VERSION_TOOL_INPUT_SCHEMA,
  getVersionInfo,
  getTracingStatus,
  getKyvernoStatusViaPlugin,
} from '../../../src/tools/version';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const packageJson = require('../../../package.json') as { version: string };

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  mocks.readFileSyncOverride = null;
  vi.restoreAllMocks();
});

describe('version tool registration constants', () => {
  test('exposes the stable tool name and description', () => {
    expect(VERSION_TOOL_NAME).toBe('version');
    expect(VERSION_TOOL_DESCRIPTION).toBe('Get comprehensive system health and diagnostics');
  });

  test('interaction_id is an optional string in the input schema', () => {
    const schema = VERSION_TOOL_INPUT_SCHEMA.interaction_id;

    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse('eval-run-42')).toBe('eval-run-42');
  });

  test('interaction_id rejects a non-string', () => {
    expect(() => VERSION_TOOL_INPUT_SCHEMA.interaction_id.parse(42)).toThrow();
    expect(() => VERSION_TOOL_INPUT_SCHEMA.interaction_id.parse({})).toThrow();
  });
});

describe('getVersionInfo', () => {
  test('reports the package.json version alongside the live runtime identity', () => {
    expect(getVersionInfo()).toEqual({
      version: packageJson.version,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    });
  });

  test('the reported version is a real semver-looking string, not a placeholder', () => {
    expect(getVersionInfo().version).toMatch(/^\d+\.\d+\.\d+/);
    expect(getVersionInfo().version).not.toBe('unknown');
  });

  test('falls back to "unknown" when package.json cannot be read', () => {
    mocks.readFileSyncOverride = () => {
      throw new Error('ENOENT: no such file or directory');
    };

    const info = getVersionInfo();

    expect(info.version).toBe('unknown');
    // Runtime fields still come from process, not from the failed read.
    expect(info.nodeVersion).toBe(process.version);
  });

  test('falls back to "unknown" when package.json is not valid JSON', () => {
    mocks.readFileSyncOverride = () => '{ not json';

    expect(getVersionInfo().version).toBe('unknown');
  });

  test('falls back to "unknown" when package.json has no version field', () => {
    // Parses fine, but there is no version to report — the `|| 'unknown'`
    // fallback, not the catch block.
    mocks.readFileSyncOverride = () => JSON.stringify({ name: 'nlp-ms' });

    expect(getVersionInfo().version).toBe('unknown');
  });
});

describe('getTracingStatus', () => {
  test('maps an enabled OTLP config plus a live tracer', () => {
    mocks.loadTracingConfig.mockReturnValue({
      enabled: true,
      exporterType: 'otlp',
      otlpEndpoint: 'http://jaeger-collector:4318',
      serviceName: 'nlp-ms',
    });
    mocks.getTracer.mockReturnValue({ isEnabled: () => true });

    expect(getTracingStatus()).toEqual({
      enabled: true,
      exporterType: 'otlp',
      endpoint: 'http://jaeger-collector:4318',
      serviceName: 'nlp-ms',
      initialized: true,
    });
  });

  test('reports enabled-but-not-initialized separately from disabled', () => {
    // Configured on, tracer not yet initialized — these are distinct states and
    // the status must not collapse them into one.
    mocks.loadTracingConfig.mockReturnValue({
      enabled: true,
      exporterType: 'console',
      otlpEndpoint: undefined,
      serviceName: 'nlp-ms',
    });
    mocks.getTracer.mockReturnValue({ isEnabled: () => false });

    const status = getTracingStatus();

    expect(status.enabled).toBe(true);
    expect(status.initialized).toBe(false);
  });

  test('omits the endpoint when none is configured', () => {
    mocks.loadTracingConfig.mockReturnValue({
      enabled: false,
      exporterType: 'none',
      otlpEndpoint: undefined,
      serviceName: 'nlp-ms',
    });
    mocks.getTracer.mockReturnValue({ isEnabled: () => false });

    expect(getTracingStatus()).toEqual({
      enabled: false,
      exporterType: 'none',
      endpoint: undefined,
      serviceName: 'nlp-ms',
      initialized: false,
    });
  });
});

/**
 * A failed read of the Kyverno CRD, in the shapes the plugin really answers (GitHub #661, OpenSpec change
 * report-kyverno-unknown-on-failed-crd-read). kubectl's failure reaches the server as text only: an outer success that
 * holds `{ success: false, error, message }`, `message` being 'Failed to get <resource> as JSON: ' plus the text
 * (`errorResult` in the plugin's kubectl_get_resource_json). A failure before kubectl runs is an outer
 * `{ success: false, error: { code, message } }`.
 */
const COMMAND_FAILED = 'Command failed: kubectl get crd/clusterpolicies.kyverno.io -o json\n';
const NOT_FOUND_FRAME =
  'Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not found\n';
const FORBIDDEN_FRAME =
  'Error from server (Forbidden): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" is forbidden: ' +
  'User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource "customresourcedefinitions" in API group "apiextensions.k8s.io" at the cluster scope\n';
const NOT_FOUND_TEXT = COMMAND_FAILED + NOT_FOUND_FRAME;
const FORBIDDEN_TEXT = COMMAND_FAILED + FORBIDDEN_FRAME;
/** In the message of every outer failure below, which the result must never carry: a copied `error.message` fails the exact shape. */
const CREDENTIAL_URL = 'https://user:secret@api.example:6443';

const failedRead = (text: string) => `Failed to get crd/clusterpolicies.kyverno.io as JSON: ${text}`;
const nestedFailure = (text: string) => ({
  success: true,
  result: { success: false, error: text, message: failedRead(text) },
});
const pluginFailure = (code: unknown, message = `refused ${CREDENTIAL_URL}`) => ({
  success: false,
  error: { code, message },
});

const NOT_INSTALLED = {
  installed: false,
  policyGenerationReady: false,
  reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed',
};
/** The sentence of the spec, with the kind of the failure in parentheses, and no `reason`. `read` names what was read. */
const unknownBecause = (kind: string, read = 'CRD') => ({
  installed: false,
  policyGenerationReady: false,
  error: `Kyverno status unknown: the read of the Kyverno ${read} failed (${kind})`,
});

const KYVERNO_KEYS = ['installed', 'version', 'webhookReady', 'policyGenerationReady', 'error', 'reason'];

/** The result has no key beyond the six of the tool's `kyverno` object (`toEqual` would let a key set to undefined pass). */
function expectKnownKeys(result: object) {
  expect(Object.keys(result).filter((key) => !KYVERNO_KEYS.includes(key))).toEqual([]);
}

/** Run the check on one plugin answer and pin the exact result: no key beyond the six, and the CRD the only read. */
async function expectAnswer(response: unknown, expected: object) {
  mocks.invokePluginTool.mockResolvedValue(response);

  const result = await getKyvernoStatusViaPlugin();

  expect(result).toEqual(expected);
  expectKnownKeys(result);
  // Short-circuits: no deployment or webhook lookups are attempted.
  expect(mocks.invokePluginTool).toHaveBeenCalledTimes(1);
  return result;
}

describe('getKyvernoStatusViaPlugin — not installed', () => {
  // Only kubectl's NotFound line for this CRD, at the start of a line of the failure's text, means the CRD does not exist.
  const NOT_FOUND_CASES: Array<[when: string, response: unknown]> = [
    ['the text has the NotFound frame on a line of its own', nestedFailure(NOT_FOUND_TEXT)],
    ['the text is the NotFound frame alone', nestedFailure(NOT_FOUND_FRAME)],
    [
      'the frame is only in result.message',
      { success: true, result: { success: false, message: failedRead(NOT_FOUND_TEXT) } },
    ],
    [
      'result.error is not a string, so result.message is read',
      { success: true, result: { success: false, error: { code: 1 }, message: failedRead(NOT_FOUND_TEXT) } },
    ],
  ];

  test.each(NOT_FOUND_CASES)('reports not-installed when %s', async (_when, response) => {
    await expectAnswer(response, NOT_INSTALLED);
  });

  // Asking twice on the same text also pins that the frame match holds no state (a `g` flag would make the second ask miss).
  test('answers NotFound the same way every time, with a fresh object and not a shared constant', async () => {
    mocks.invokePluginTool.mockResolvedValue(nestedFailure(NOT_FOUND_TEXT));

    const first = await getKyvernoStatusViaPlugin();
    const second = await getKyvernoStatusViaPlugin();

    expect(first).toEqual(NOT_INSTALLED);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  test('queries the clusterpolicies CRD by name, and the NotFound line that it recognises names that same CRD', async () => {
    mocks.invokePluginTool.mockResolvedValue(nestedFailure(NOT_FOUND_TEXT));

    await getKyvernoStatusViaPlugin();

    expect(mocks.invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'kubectl_get_resource_json', {
      resource: 'crd/clusterpolicies.kyverno.io',
    });
    // The recognised line is the one for the CRD that is read: the fixture it recognises names the resource that was asked for.
    const { resource } = mocks.invokePluginTool.mock.calls[0][2] as { resource: string };
    expect(NOT_FOUND_FRAME).toContain(`"${resource.replace('crd/', '')}" not found`);
  });
});

describe("getKyvernoStatusViaPlugin — unknown when the CRD read fails without kubectl's NotFound line for this CRD", () => {
  // The kind of the failure, what happened, and the plugin's answer. Any failure that is not kubectl's NotFound line for this
  // CRD at the start of a line is unknown and never "not installed"; the kind comes from a closed list and no text of the
  // failure is copied.
  const UNKNOWN_CASES: Array<[kind: string, when: string, response: unknown]> = [
    ['FORBIDDEN', 'kubectl answers Forbidden', nestedFailure(FORBIDDEN_TEXT)],
    ['KUBECTL_ERROR', "kubectl's own timeout ends the read (no frame)", nestedFailure(COMMAND_FAILED)],
    [
      'KUBECTL_ERROR',
      'kubectl answers another reason (ServiceUnavailable)',
      nestedFailure(`${COMMAND_FAILED}Error from server (ServiceUnavailable): the server is currently unable to handle the request\n`),
    ],
    [
      'KUBECTL_ERROR',
      'the API server cannot be reached',
      nestedFailure(`${COMMAND_FAILED}Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout\n`),
    ],
    ['KUBECTL_ERROR', 'the kubectl binary is missing', nestedFailure("kubectl binary not found. Please install kubectl and ensure it's in your PATH.")],
    ['KUBECTL_ERROR', 'a NotFound frame is not at the start of a line', nestedFailure(`kubectl command failed: ${NOT_FOUND_FRAME}`)],
    [
      'KUBECTL_ERROR',
      'a NotFound that names no object (the 404 of a server that is not the API server)',
      nestedFailure(`${COMMAND_FAILED}Error from server (NotFound): the server could not find the requested resource\n`),
    ],
    [
      'KUBECTL_ERROR',
      'a NotFound for another object than this CRD',
      nestedFailure(`${COMMAND_FAILED}Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "other.example.com" not found\n`),
    ],
    ['KUBECTL_ERROR', 'the failure text is empty', nestedFailure('')],
    ['KUBECTL_ERROR', 'a nested failure holds no string at all', { success: true, result: { success: false } }],
    [
      'KUBECTL_ERROR',
      'error and message are not strings, even with a NotFound frame inside them',
      { success: true, result: { success: false, error: { code: 1 }, message: [NOT_FOUND_FRAME] } },
    ],
    ['PLUGIN_NOT_AVAILABLE', 'the plugin is not available', pluginFailure('PLUGIN_NOT_AVAILABLE')],
    ['UNKNOWN_TOOL', 'the plugin does not know the tool', pluginFailure('UNKNOWN_TOOL')],
    ['TOOL_EXECUTION_FAILED', 'the tool fails inside the plugin', pluginFailure('TOOL_EXECUTION_FAILED')],
    [
      'TOOL_EXECUTION_FAILED',
      'the message of an outer failure holds a NotFound frame, which is never read',
      pluginFailure('TOOL_EXECUTION_FAILED', NOT_FOUND_TEXT),
    ],
    ['PLUGIN_ERROR', 'the plugin code is not on the list (SOMETHING_NEW), and is not echoed', pluginFailure('SOMETHING_NEW')],
    ['PLUGIN_ERROR', 'the plugin code is not a string', pluginFailure(42)],
    ['PLUGIN_ERROR', 'the plugin code is an inherited property name (constructor)', pluginFailure('constructor')],
    ['PLUGIN_ERROR', 'the plugin answers no error at all', { success: false }],
  ];

  test.each(UNKNOWN_CASES)('reports unknown (%s) when %s', async (kind, _when, response) => {
    const result = await expectAnswer(response, unknownBecause(kind));

    // `toEqual` ignores a key set to undefined, so the absence of `reason` is pinned apart.
    expect(result).not.toHaveProperty('reason');
    expect(JSON.stringify(result)).not.toMatch(/not installed/i);
  });

  test('a failure text with a credential, a URL, an identity and the CRD name leaves none of them in the result', async () => {
    const text = `Command failed: kubectl --server=${CREDENTIAL_URL} get crd/clusterpolicies.kyverno.io -o json\n${FORBIDDEN_FRAME}`;
    const leaks = ['secret', 'user:secret', 'api.example', 'system:serviceaccount', 'clusterpolicies'];
    // The canary is really in the input, so the test cannot pass for lack of anything to leak.
    leaks.forEach((leak) => expect(text).toContain(leak));
    mocks.invokePluginTool.mockResolvedValue(nestedFailure(text));

    const result = await getKyvernoStatusViaPlugin();

    leaks.forEach((leak) => expect(JSON.stringify(result)).not.toContain(leak));
    expect(result.error).toMatch(/\(FORBIDDEN\)$/);
  });

  // Regression guard, not new behaviour: the `catch` of the function is untouched by #661, so this passes before and after
  // the change. It pins that a call that raises keeps its redacted exception text (GitHub #385) and is not read as "not
  // installed" when the check moves to the failure branches above.
  test('a call that raises keeps its exception text and does not say not installed', async () => {
    mocks.invokePluginTool.mockRejectedValue(new Error('Plugin request timed out after 300000ms'));

    const result = await getKyvernoStatusViaPlugin();

    expect(result).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno detection via plugin failed: Plugin request timed out after 300000ms',
    });
    expect(result).not.toHaveProperty('reason');
    expect(JSON.stringify(result)).not.toMatch(/not installed/i);
    expectKnownKeys(result);
  });
});

/** The nested result of a read of the Kyverno Deployment that is ready, at version 1.11.4 unless the image says otherwise. */
function readyDeployment(image = 'ghcr.io/kyverno/kyverno:v1.11.4') {
  return {
    success: true,
    data: JSON.stringify({
      status: { readyReplicas: 3, replicas: 3 },
      spec: { template: { spec: { containers: [{ image }] } } },
    }),
  };
}

/**
 * The two reads that follow the CRD (GitHub #692): what each asks for, kubectl's own NotFound and Forbidden lines for its
 * object, and what the tool reports when that object does not exist. In the order the tool reads them, after the CRD.
 */
const OBJECT_READS = [
  {
    name: 'Deployment',
    resource: 'deployment/kyverno-admission-controller',
    notFoundLine: 'Error from server (NotFound): deployments.apps "kyverno-admission-controller" not found\n',
    forbiddenLine:
      'Error from server (Forbidden): deployments.apps "kyverno-admission-controller" is forbidden: ' +
      'User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource "deployments" in API group "apps" in the namespace "kyverno"\n',
    // The webhook configuration is found, and the Deployment is not: its version is not known.
    notReady: {
      installed: true,
      webhookReady: true,
      policyGenerationReady: false,
      reason: 'Kyverno deployment is not ready',
    },
  },
  {
    name: 'webhook configuration',
    resource: 'validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg',
    notFoundLine:
      'Error from server (NotFound): validatingwebhookconfigurations.admissionregistration.k8s.io "kyverno-resource-validating-webhook-cfg" not found\n',
    forbiddenLine:
      'Error from server (Forbidden): validatingwebhookconfigurations.admissionregistration.k8s.io "kyverno-resource-validating-webhook-cfg" is forbidden: ' +
      'User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource "validatingwebhookconfigurations" in API group "admissionregistration.k8s.io" at the cluster scope\n',
    notReady: {
      installed: true,
      version: '1.11.4',
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno admission webhook is not ready',
    },
  },
] as const;
type ObjectRead = (typeof OBJECT_READS)[number];
const [DEPLOYMENT_READ, WEBHOOK_READ] = OBJECT_READS;

const commandFailed = (read: ObjectRead) => `Command failed: kubectl get ${read.resource} -o json\n`;
/** The nested result of a failed read of the object, as the plugin answers it; `errorKind` is left out when it is undefined (an older plugin). */
const objectFailure = (read: ObjectRead, text: string, errorKind?: unknown) => ({
  success: false,
  error: text,
  message: `Failed to get ${read.resource} as JSON: ${text}`,
  ...(errorKind === undefined ? {} : { errorKind }),
});
/** The answer of kubectl when the object does not exist, with the kind that a current plugin sends or without it. */
const notFoundIn = (read: ObjectRead, errorKind?: unknown) =>
  objectFailure(read, commandFailed(read) + read.notFoundLine, errorKind);

describe('getKyvernoStatusViaPlugin — installed', () => {
  /** Wire the three sequential plugin calls: CRD, deployment, webhook. */
  function wire(options: {
    deployment?: unknown;
    deploymentOuterSuccess?: boolean;
    webhook?: unknown;
    webhookOuterSuccess?: boolean;
  }) {
    mocks.invokePluginTool
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '{}' } })
      .mockResolvedValueOnce({
        success: options.deploymentOuterSuccess ?? true,
        result: options.deployment,
      })
      .mockResolvedValueOnce({
        success: options.webhookOuterSuccess ?? true,
        result: options.webhook,
      });
  }

  test('reports fully ready with the version parsed from the image tag', async () => {
    wire({ deployment: readyDeployment(), webhook: { success: true, data: '{}' } });

    expect(await getKyvernoStatusViaPlugin()).toEqual({
      installed: true,
      version: '1.11.4',
      webhookReady: true,
      policyGenerationReady: true,
    });
  });

  test('parses a version from an image tag without the v prefix', async () => {
    wire({
      deployment: readyDeployment('ghcr.io/kyverno/kyverno:1.12.0'),
      webhook: { success: true, data: '{}' },
    });

    expect((await getKyvernoStatusViaPlugin()).version).toBe('1.12.0');
  });

  test('leaves version undefined when the image tag is not semver (e.g. :latest)', async () => {
    wire({
      deployment: readyDeployment('ghcr.io/kyverno/kyverno:latest'),
      webhook: { success: true, data: '{}' },
    });

    const status = await getKyvernoStatusViaPlugin();
    expect(status.version).toBeUndefined();
    expect(status.policyGenerationReady).toBe(true);
  });

  test('leaves version undefined when the deployment has no containers', async () => {
    wire({
      deployment: { success: true, data: JSON.stringify({ status: { readyReplicas: 1, replicas: 1 } }) },
      webhook: { success: true, data: '{}' },
    });

    expect((await getKyvernoStatusViaPlugin()).version).toBeUndefined();
  });

  test('is not ready when the deployment has fewer ready replicas than desired', async () => {
    wire({
      deployment: {
        success: true,
        data: JSON.stringify({
          status: { readyReplicas: 1, replicas: 3 },
          spec: { template: { spec: { containers: [{ image: 'kyverno:v1.11.4' }] } } },
        }),
      },
      webhook: { success: true, data: '{}' },
    });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      webhookReady: true,
      policyGenerationReady: false,
      reason: 'Kyverno deployment is not ready',
    });
  });

  test('is not ready when the deployment reports zero ready replicas', async () => {
    wire({
      deployment: { success: true, data: JSON.stringify({ status: { readyReplicas: 0, replicas: 0 } }) },
      webhook: { success: true, data: '{}' },
    });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      policyGenerationReady: false,
      reason: 'Kyverno deployment is not ready',
    });
  });

  test('is not ready when the webhook configuration is missing (NotFound, as a current plugin sends it)', async () => {
    wire({ deployment: readyDeployment(), webhook: notFoundIn(WEBHOOK_READ, 'NotFound') });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      version: '1.11.4',
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno admission webhook is not ready',
    });
  });

  test("is not ready when the webhook lookup fails nested inside the result with kubectl's NotFound line (an older plugin)", async () => {
    wire({ deployment: readyDeployment(), webhook: notFoundIn(WEBHOOK_READ) });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno admission webhook is not ready',
    });
  });

  test('reports both subsystems in the reason when neither is ready', async () => {
    wire({ deployment: notFoundIn(DEPLOYMENT_READ, 'NotFound'), webhook: notFoundIn(WEBHOOK_READ, 'NotFound') });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno deployment and admission webhook are not ready',
    });
  });

  test('treats a nested NotFound of the deployment as not-ready without aborting the check', async () => {
    wire({ deployment: notFoundIn(DEPLOYMENT_READ), webhook: { success: true } });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      webhookReady: true,
      policyGenerationReady: false,
      reason: 'Kyverno deployment is not ready',
    });
  });

  test('queries the kyverno-namespaced deployment and the validating webhook config', async () => {
    wire({ deployment: readyDeployment(), webhook: { success: true } });

    await getKyvernoStatusViaPlugin();

    expect(mocks.invokePluginTool).toHaveBeenNthCalledWith(2, 'agentic-tools', 'kubectl_get_resource_json', {
      resource: 'deployment/kyverno-admission-controller',
      namespace: 'kyverno',
    });
    expect(mocks.invokePluginTool).toHaveBeenNthCalledWith(3, 'agentic-tools', 'kubectl_get_resource_json', {
      resource: 'validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg',
    });
  });
});

// GitHub #692: after the CRD is found, only NotFound for the Deployment or the webhook configuration means "not ready". Any
// other failed read leaves the status unknown, in the shape of an unknown CRD (`error` with the kind, no `reason`). The
// plugin's `errorKind` (GitHub #691) is read first; an older plugin sends the text only, which is matched as for the CRD.
describe('getKyvernoStatusViaPlugin — a failed read of the Deployment or the webhook configuration', () => {
  const CRD_FOUND = { success: true, result: { success: true, data: '{}' } };
  const DEPLOYMENT_READY = { success: true, result: readyDeployment() };
  const WEBHOOK_FOUND = { success: true, result: { success: true, data: '{}' } };

  // A read that ends the check leaves the later answers queued, and `clearAllMocks` keeps a queue: the next test would read them.
  afterEach(() => {
    mocks.invokePluginTool.mockReset();
  });

  /** Answer the CRD, the Deployment and the webhook in turn; `answers` replaces the answer of the object at its place. */
  function wireAnswers(answers: Partial<Record<ObjectRead['name'], unknown>>) {
    [
      CRD_FOUND,
      answers.Deployment ?? DEPLOYMENT_READY,
      answers['webhook configuration'] ?? WEBHOOK_FOUND,
    ].forEach((answer) => mocks.invokePluginTool.mockResolvedValueOnce(answer));
  }

  const nested = (result: object) => ({ success: true, result });

  describe.each(OBJECT_READS)('the read of the $name', (read) => {
    // The CRD is call 1, the Deployment call 2 and the webhook configuration call 3.
    const calls = read === DEPLOYMENT_READ ? 2 : 3;
    const answer = (response: unknown) => wireAnswers({ [read.name]: response });

    const NOT_READY_CASES: Array<[when: string, response: unknown]> = [
      ['errorKind is NotFound (a current plugin)', nested(notFoundIn(read, 'NotFound'))],
      [
        'errorKind is NotFound, which is read first, whatever the text says',
        nested(objectFailure(read, commandFailed(read), 'NotFound')),
      ],
      ["an older plugin sends kubectl's NotFound line for this object, with no errorKind", nested(notFoundIn(read))],
      [
        'the line is only in result.message, with no errorKind',
        nested({ success: false, message: `Failed to get ${read.resource} as JSON: ${commandFailed(read)}${read.notFoundLine}` }),
      ],
      ['errorKind is not on the list, so the text is read and holds the line', nested(notFoundIn(read, 'Teapot'))],
    ];

    test.each(NOT_READY_CASES)('reports not ready when %s', async (_when, response) => {
      answer(response);

      const result = await getKyvernoStatusViaPlugin();

      expect(result).toEqual(read.notReady);
      expectKnownKeys(result);
      expect(result).not.toHaveProperty('error');
      expect(mocks.invokePluginTool).toHaveBeenCalledTimes(3);
    });

    const UNKNOWN_CASES: Array<[kind: string, when: string, response: unknown]> = [
      // A current plugin: errorKind decides, and nothing else is read.
      ['FORBIDDEN', 'errorKind is Forbidden', nested(objectFailure(read, commandFailed(read) + read.forbiddenLine, 'Forbidden'))],
      ['KUBECTL_ERROR', "errorKind is Timeout (kubectl's own 30 s timeout)", nested(objectFailure(read, commandFailed(read), 'Timeout'))],
      ['KUBECTL_ERROR', 'errorKind is Other', nested(objectFailure(read, commandFailed(read), 'Other'))],
      [
        'KUBECTL_ERROR',
        "errorKind is Other, although the text holds kubectl's NotFound line for this object",
        nested(notFoundIn(read, 'Other')),
      ],
      [
        'FORBIDDEN',
        "errorKind is Forbidden, although the text holds kubectl's NotFound line for this object",
        nested(objectFailure(read, commandFailed(read) + read.notFoundLine, 'Forbidden')),
      ],
      // An older plugin: the text only, with the same narrow match as for the CRD.
      [
        'FORBIDDEN',
        'an older plugin sends the Forbidden frame, with no errorKind',
        nested(objectFailure(read, commandFailed(read) + read.forbiddenLine)),
      ],
      ['KUBECTL_ERROR', "an older plugin sends kubectl's own timeout (no frame)", nested(objectFailure(read, commandFailed(read)))],
      [
        'KUBECTL_ERROR',
        'the text is a NotFound that names no object (the 404 of a server that is not the API server), with no errorKind',
        nested(objectFailure(read, `${commandFailed(read)}Error from server (NotFound): the server could not find the requested resource\n`)),
      ],
      [
        'KUBECTL_ERROR',
        'the text is a NotFound for another object, with no errorKind',
        nested(objectFailure(read, `${commandFailed(read)}Error from server (NotFound): deployments.apps "other" not found\n`)),
      ],
      [
        'KUBECTL_ERROR',
        "the text is kubectl's NotFound line for the other Kyverno object, with no errorKind",
        nested(objectFailure(read, commandFailed(read) + (read === DEPLOYMENT_READ ? WEBHOOK_READ : DEPLOYMENT_READ).notFoundLine)),
      ],
      ['KUBECTL_ERROR', 'a nested failure holds no string at all, with no errorKind', nested({ success: false })],
      ['KUBECTL_ERROR', 'errorKind is not on the list and the text has no frame', nested(objectFailure(read, commandFailed(read), 'Teapot'))],
      ['KUBECTL_ERROR', 'errorKind is not a string and the text has no frame', nested(objectFailure(read, commandFailed(read), 42))],
      // The call did not reach kubectl.
      ['PLUGIN_NOT_AVAILABLE', 'the plugin is not available', pluginFailure('PLUGIN_NOT_AVAILABLE')],
      ['UNKNOWN_TOOL', 'the plugin does not know the tool', pluginFailure('UNKNOWN_TOOL')],
      ['TOOL_EXECUTION_FAILED', 'the tool fails inside the plugin', pluginFailure('TOOL_EXECUTION_FAILED')],
      [
        'TOOL_EXECUTION_FAILED',
        'the message of an outer failure holds the NotFound line, which is never read',
        pluginFailure('TOOL_EXECUTION_FAILED', read.notFoundLine),
      ],
      ['PLUGIN_ERROR', 'the plugin code is not on the list (SOMETHING_NEW)', pluginFailure('SOMETHING_NEW')],
      ['PLUGIN_ERROR', 'the plugin answers no error at all', { success: false }],
    ];

    test.each(UNKNOWN_CASES)('reports unknown (%s) when %s', async (kind, _when, response) => {
      answer(response);

      const result = await getKyvernoStatusViaPlugin();

      expect(result).toEqual(unknownBecause(kind, read.name));
      expectKnownKeys(result);
      // `toEqual` ignores a key set to undefined, so the absence of `reason`, `version` and `webhookReady` is pinned apart.
      ['reason', 'version', 'webhookReady'].forEach((key) => expect(result).not.toHaveProperty(key));
      expect(JSON.stringify(result)).not.toMatch(/not ready/i);
      // An unknown Deployment ends the check: the webhook configuration is not read.
      expect(mocks.invokePluginTool).toHaveBeenCalledTimes(calls);
    });

    test('a failure text with a credential, a URL and an identity leaves none of them in the result', async () => {
      const text = `Command failed: kubectl --server=${CREDENTIAL_URL} get ${read.resource} -o json\n${read.forbiddenLine}`;
      const leaks = ['secret', 'user:secret', 'api.example', 'system:serviceaccount', 'kyverno'];
      // The canary is really in the input, so the test cannot pass for lack of anything to leak.
      leaks.forEach((leak) => expect(text).toContain(leak));
      answer(nested(objectFailure(read, text, 'Forbidden')));

      const result = await getKyvernoStatusViaPlugin();

      // The kind names no text of the failure; "Kyverno" in the sentence is the tool's own.
      expect(result).toEqual(unknownBecause('FORBIDDEN', read.name));
      ['secret', 'api.example', 'system:serviceaccount', 'kyverno-'].forEach((leak) =>
        expect(JSON.stringify(result)).not.toContain(leak),
      );
    });
  });

  // One read fails and the other does not. The status is unknown when either is unknown, and "not ready" only when each
  // read that failed was a NotFound.
  test('a Deployment that is ready and a webhook configuration that is forbidden leave the status unknown, with no version', async () => {
    wireAnswers({
      'webhook configuration': nested(
        objectFailure(WEBHOOK_READ, commandFailed(WEBHOOK_READ) + WEBHOOK_READ.forbiddenLine, 'Forbidden'),
      ),
    });

    const result = await getKyvernoStatusViaPlugin();

    expect(result).toEqual(unknownBecause('FORBIDDEN', WEBHOOK_READ.name));
    ['reason', 'version', 'webhookReady'].forEach((key) => expect(result).not.toHaveProperty(key));
    expect(mocks.invokePluginTool).toHaveBeenCalledTimes(3);
  });

  test('a Deployment that is forbidden leaves the status unknown without reading the webhook configuration', async () => {
    wireAnswers({ Deployment: nested(objectFailure(DEPLOYMENT_READ, commandFailed(DEPLOYMENT_READ), 'Forbidden')) });

    expect(await getKyvernoStatusViaPlugin()).toEqual(unknownBecause('FORBIDDEN', DEPLOYMENT_READ.name));
    expect(mocks.invokePluginTool).toHaveBeenCalledTimes(2);
    expect(mocks.invokePluginTool).not.toHaveBeenCalledWith('agentic-tools', 'kubectl_get_resource_json', {
      resource: WEBHOOK_READ.resource,
    });
  });

  test('a Deployment that does not exist and a webhook configuration that is forbidden leave the status unknown', async () => {
    wireAnswers({
      Deployment: nested(notFoundIn(DEPLOYMENT_READ, 'NotFound')),
      'webhook configuration': nested(objectFailure(WEBHOOK_READ, commandFailed(WEBHOOK_READ), 'Forbidden')),
    });

    const result = await getKyvernoStatusViaPlugin();

    expect(result).toEqual(unknownBecause('FORBIDDEN', WEBHOOK_READ.name));
    expect(result).not.toHaveProperty('reason');
  });

  test('a Deployment and a webhook configuration that do not exist are both not ready', async () => {
    wireAnswers({
      Deployment: nested(notFoundIn(DEPLOYMENT_READ, 'NotFound')),
      'webhook configuration': nested(notFoundIn(WEBHOOK_READ, 'NotFound')),
    });

    const result = await getKyvernoStatusViaPlugin();

    expect(result).toEqual({
      installed: true,
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno deployment and admission webhook are not ready',
    });
    expectKnownKeys(result);
  });

  test('a Deployment that has fewer ready replicas and a webhook configuration that times out leave the status unknown', async () => {
    wireAnswers({
      Deployment: { success: true, result: { success: true, data: JSON.stringify({ status: { readyReplicas: 1, replicas: 3 } }) } },
      'webhook configuration': nested(objectFailure(WEBHOOK_READ, commandFailed(WEBHOOK_READ), 'Timeout')),
    });

    expect(await getKyvernoStatusViaPlugin()).toEqual(unknownBecause('KUBECTL_ERROR', WEBHOOK_READ.name));
  });
});

describe('getKyvernoStatusViaPlugin — failure paths', () => {
  test('returns a diagnostic error when the plugin invocation throws', async () => {
    mocks.invokePluginTool.mockRejectedValue(new Error('plugin registry not initialized'));

    expect(await getKyvernoStatusViaPlugin()).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno detection via plugin failed: plugin registry not initialized',
    });
  });

  test('returns a diagnostic error when the deployment payload is not valid JSON', async () => {
    mocks.invokePluginTool
      .mockResolvedValueOnce({ success: true, result: { success: true, data: '{}' } })
      .mockResolvedValueOnce({ success: true, result: { success: true, data: 'not json at all' } });

    const status = await getKyvernoStatusViaPlugin();

    expect(status.installed).toBe(false);
    expect(status.policyGenerationReady).toBe(false);
    expect(status.error).toMatch(/^Kyverno detection via plugin failed: /);
  });

  test('stringifies a non-Error rejection rather than losing it', async () => {
    mocks.invokePluginTool.mockRejectedValue('plugin exploded');

    expect((await getKyvernoStatusViaPlugin()).error).toBe(
      'Kyverno detection via plugin failed: plugin exploded'
    );
  });
});
