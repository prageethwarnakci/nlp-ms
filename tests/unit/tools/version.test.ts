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

describe('getKyvernoStatusViaPlugin — not installed', () => {
  test('reports not-installed when the CRD lookup fails at the plugin level', async () => {
    mocks.invokePluginTool.mockResolvedValue({ success: false, error: { message: 'not found' } });

    expect(await getKyvernoStatusViaPlugin()).toEqual({
      installed: false,
      policyGenerationReady: false,
      reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed',
    });
    // Short-circuits: no deployment or webhook lookups are attempted.
    expect(mocks.invokePluginTool).toHaveBeenCalledTimes(1);
  });

  test('reports not-installed when the CRD lookup fails nested inside the result', async () => {
    mocks.invokePluginTool.mockResolvedValue({
      success: true,
      result: { success: false, error: 'error: the server doesn\'t have a resource type "crd"' },
    });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: false,
      policyGenerationReady: false,
      reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed',
    });
    expect(mocks.invokePluginTool).toHaveBeenCalledTimes(1);
  });

  test('queries the clusterpolicies CRD by name', async () => {
    mocks.invokePluginTool.mockResolvedValue({ success: false });

    await getKyvernoStatusViaPlugin();

    expect(mocks.invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'kubectl_get_resource_json', {
      resource: 'crd/clusterpolicies.kyverno.io',
    });
  });
});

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

  function readyDeployment(image = 'ghcr.io/kyverno/kyverno:v1.11.4') {
    return {
      success: true,
      data: JSON.stringify({
        status: { readyReplicas: 3, replicas: 3 },
        spec: { template: { spec: { containers: [{ image }] } } },
      }),
    };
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

  test('is not ready when the webhook configuration is missing', async () => {
    wire({ deployment: readyDeployment(), webhookOuterSuccess: false, webhook: undefined });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      version: '1.11.4',
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno admission webhook is not ready',
    });
  });

  test('is not ready when the webhook lookup fails nested inside the result', async () => {
    wire({ deployment: readyDeployment(), webhook: { success: false, error: 'NotFound' } });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno admission webhook is not ready',
    });
  });

  test('reports both subsystems in the reason when neither is ready', async () => {
    wire({ deploymentOuterSuccess: false, webhook: { success: false } });

    expect(await getKyvernoStatusViaPlugin()).toMatchObject({
      installed: true,
      webhookReady: false,
      policyGenerationReady: false,
      reason: 'Kyverno deployment and admission webhook are not ready',
    });
  });

  test('treats a nested deployment error as not-ready without aborting the check', async () => {
    wire({ deployment: { success: false, error: 'deployments.apps not found' }, webhook: { success: true } });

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
