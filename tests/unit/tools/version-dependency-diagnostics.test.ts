/**
 * The version tool's dependency diagnostics are bounded and redacted (GitHub issue #385, path 3).
 *
 * Each probe of the version tool reports why a dependency is unreachable as that dependency's own text: `error` of the
 * Vector DB, of each collection, of the AI provider, of Kubernetes, of the capability system and of Kyverno (for Kyverno, when
 * the call raises: a read that comes back with a failure names only a kind, GitHub #661), `reason` of the embedding service,
 * and the capability system's `rawError`. Saying why is the tool's purpose, so the text stays in its
 * field (decided for #385); it now goes through safeErrorText first, the way a log line does: one line, at most 500
 * characters, with credential-shaped content (here the password in a URL's user info) redacted. A plain internal detail
 * stays: it is what the diagnostic is for.
 *
 * Every dependency fails here with the same long, credential-bearing text, in each of the ways the probes read a failure
 * (a rejected call, a plugin call that fails, a tool result that says it failed, a thrown exception). Before #385 the
 * whole text, credential included, reached the caller.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invokePluginTool: vi.fn(),
  embedding: { getStatus: vi.fn(), generateEmbedding: vi.fn(), isAvailable: vi.fn() },
  countFails: { value: true },
  capability: { healthCheck: vi.fn(), initialize: vi.fn(), getCapabilitiesCount: vi.fn(), getAllCapabilities: vi.fn() },
  ai: { isInitialized: vi.fn(), sendMessage: vi.fn(), getProviderType: vi.fn(() => 'anthropic'), getModelName: vi.fn(() => 'model-x') },
}));

vi.mock('../../../src/core/plugin-registry', async (importActual) => ({
  ...(await importActual<object>()),
  isPluginInitialized: () => true,
  invokePluginTool: mocks.invokePluginTool,
  getPluginManager: () => undefined,
}));

vi.mock('../../../src/core/index', async (importActual) => {
  const fail = () => Promise.reject(dependencyError());
  return {
    ...(await importActual<object>()),
    EmbeddingService: vi.fn(function () {
      return mocks.embedding;
    }),
    PatternVectorService: vi.fn(function () {
      return { getPatternsCount: fail };
    }),
    PolicyVectorService: vi.fn(function () {
      return { getDataCount: fail };
    }),
    CapabilityVectorService: vi.fn(function () {
      return mocks.capability;
    }),
  };
});

vi.mock('../../../src/core/resource-vector-service', () => ({
  ResourceVectorService: vi.fn(function () {
    return { listResources: () => Promise.reject(dependencyError()) };
  }),
}));

vi.mock('../../../src/core/ai-provider-factory', () => ({
  createAIProvider: () => mocks.ai,
}));

vi.mock('../../../src/core/generic-session-manager', () => ({
  GenericSessionManager: vi.fn(function () {
    return { createSession: () => ({ sessionId: 'ver-385' }) };
  }),
}));

import type { Logger } from '../../../src/core/error-handling';
import { handleVersionTool } from '../../../src/tools/version';
import { CANARY_TEXT, CREDENTIAL, INTERNAL_DETAIL } from '../core/_helpers/unexpected-error-canary';

/** The longest diagnostic text the tool answers (the bound of a logged exception's text, MAX_LOGGED_ERROR_TEXT_LENGTH). */
const MAX_DIAGNOSTIC_LENGTH = 500;

/** A dependency's text: the canary first, then far more than the bound, over several lines. */
const DEPENDENCY_TEXT = `${CANARY_TEXT}\n${'upstream response line\n'.repeat(120)}`;

function dependencyError(): Error {
  return Object.assign(new Error(DEPENDENCY_TEXT), { url: `https://ai-proxy.internal/v1?api_key=${CREDENTIAL}` });
}

const callFailure = () => ({ sessionId: 's', success: false, error: { code: 'FAKE', message: DEPENDENCY_TEXT }, state: {} });
const toolFailure = () => ({ sessionId: 's', success: true, result: { success: false, error: DEPENDENCY_TEXT, message: DEPENDENCY_TEXT }, state: {} });
const ok = (data: unknown) => ({ sessionId: 's', success: true, result: { success: true, data }, state: {} });

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

async function systemStatus(): Promise<Record<string, Record<string, unknown>>> {
  const response = await handleVersionTool({}, logger, 'req-385');
  const body = JSON.parse(response.content[0].text) as { status: string; system: Record<string, Record<string, unknown>> };
  expect(body.status).toBe('success');
  return body.system;
}

/** The value at `path` (dot-separated) of `system`. */
function at(system: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], system);
}

function expectBoundedDiagnostic(value: unknown): void {
  expect(typeof value).toBe('string');
  const text = value as string;
  expect(text.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_LENGTH);
  expect(text).not.toContain('\n');
  expect(text).toContain(INTERNAL_DETAIL);
  expect(text).not.toContain(CREDENTIAL);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.embedding.getStatus.mockReturnValue({ available: true, provider: 'openai', model: 'text-embedding-3-small', dimensions: 3 });
  mocks.embedding.isAvailable.mockReturnValue(true);
  mocks.embedding.generateEmbedding.mockRejectedValue(dependencyError());
  mocks.ai.isInitialized.mockReturnValue(true);
  mocks.ai.sendMessage.mockRejectedValue(
    Object.assign(dependencyError(), { status: 502, responseBody: { detail: DEPENDENCY_TEXT }, cause: DEPENDENCY_TEXT })
  );
});

describe('when every dependency is unreachable', () => {
  beforeEach(() => {
    mocks.capability.healthCheck.mockRejectedValue(dependencyError());
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string) => {
      if (tool === 'collection_stats') throw dependencyError();
      if (tool === 'kubectl_version') return callFailure();
      throw dependencyError(); // kubectl_get_resource_json, Kyverno's probe
    });
  });

  test.each([
    'vectorDB.error',
    'embedding.reason',
    'aiProvider.error',
    'kubernetes.error',
    'capabilities.error',
    'kyverno.error',
  ])('%s keeps its place and says why, bounded, on one line and without the credential', async (path) => {
    expectBoundedDiagnostic(at(await systemStatus(), path));
  });

  test('no diagnostic carries the credential anywhere in the answer', async () => {
    const response = await handleVersionTool({}, logger, 'req-385');

    expect(JSON.stringify(response)).not.toContain(CREDENTIAL);
  });
});

describe('when the Vector DB answers but its collections and the capability checks fail', () => {
  beforeEach(() => {
    mocks.capability.healthCheck.mockResolvedValue(true);
    mocks.capability.initialize.mockRejectedValue(dependencyError());
    mocks.capability.getCapabilitiesCount.mockRejectedValue(dependencyError());
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'collection_stats' && args.collection === 'capabilities') return ok({ url: 'http://qdrant:6333' });
      if (tool === 'collection_stats') return toolFailure();
      if (tool === 'kubectl_version') return toolFailure();
      return callFailure();
    });
  });

  test.each([
    'vectorDB.collections.patterns.error',
    'vectorDB.collections.policies.error',
    'vectorDB.collections.capabilities.error',
    'vectorDB.collections.resources.error',
    'vectorDB.collections.knowledgeBase.error',
    'kubernetes.error',
    'capabilities.error',
    'capabilities.rawError',
  ])('%s keeps its place and says why, bounded, on one line and without the credential', async (path) => {
    expectBoundedDiagnostic(at(await systemStatus(), path));
  });

  test("a collection that does not exist is still named by the tool's own text", async () => {
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'collection_stats' && args.collection === 'capabilities') return ok({ url: 'http://qdrant:6333' });
      if (tool === 'collection_stats') return { sessionId: 's', success: false, error: { message: 'Collection knowledge-base does not exist' }, state: {} };
      return callFailure();
    });

    expect(at(await systemStatus(), 'vectorDB.collections.knowledgeBase')).toEqual({
      exists: false,
      error: 'knowledge-base collection does not exist',
    });
  });
});

// Review CR-002: a healthy Vector DB's url is the configured QDRANT_URL, which can carry a credential in its user info or
// query. It keeps its place, redacted the same way as the diagnostics.
describe('when the Vector DB answers', () => {
  test('its url keeps its place, without a credential in the user info or the query', async () => {
    mocks.capability.healthCheck.mockResolvedValue(true);
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'collection_stats' && args.collection === 'capabilities') {
        return ok({ url: `https://kb-admin:${CREDENTIAL}@qdrant.internal:6333/?api_key=${CREDENTIAL}` });
      }
      return callFailure();
    });

    const system = await systemStatus();

    expect(at(system, 'vectorDB.connected')).toBe(true);
    expect(at(system, 'vectorDB.url')).toBe('https://***@qdrant.internal:6333/?***');
    expect(JSON.stringify(system)).not.toContain(CREDENTIAL);
  });

  test('a url without a credential is answered as it is', async () => {
    mocks.capability.healthCheck.mockResolvedValue(true);
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'collection_stats' && args.collection === 'capabilities') return ok({ url: 'http://qdrant:6333' });
      return callFailure();
    });

    expect(at(await systemStatus(), 'vectorDB.url')).toBe('http://qdrant:6333');
  });
});

// GitHub #661, spec version-kyverno-status ("The summary does not say not installed"): a read of the Kyverno CRD that fails
// without a NotFound frame leaves Kyverno unknown, and nothing in the answer's `kyverno` or `summary` says it is not
// installed. The unit tests of getKyvernoStatusViaPlugin pin every kind; this one pins the whole answer. Every other call
// of the plugin fails as it does above, so only the read of the CRD differs.
describe('when the plugin cannot read the Kyverno CRD', () => {
  const forbiddenRead = () => ({
    sessionId: 's',
    success: true,
    result: {
      success: false,
      error:
        'Command failed: kubectl get crd/clusterpolicies.kyverno.io -o json\n' +
        'Error from server (Forbidden): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" is forbidden',
    },
    state: {},
  });

  test('kyverno is unknown, and neither it nor the summary says Kyverno is not installed', async () => {
    mocks.capability.healthCheck.mockResolvedValue(true);
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string) =>
      tool === 'kubectl_get_resource_json' ? forbiddenRead() : callFailure()
    );

    const response = await handleVersionTool({}, logger, 'req-661');
    const body = JSON.parse(response.content[0].text) as {
      system: { kyverno: unknown };
      summary: { kyvernoPolicyGeneration: string; capabilities: string[] };
    };

    expect(body.system.kyverno).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno status unknown: the read of the Kyverno CRD failed (FORBIDDEN)',
    });
    expect(body.summary.kyvernoPolicyGeneration).toBe('not-ready');
    expect(body.summary.capabilities).not.toContain('kyverno-policy-generation');
    expect(JSON.stringify([body.system.kyverno, body.summary])).not.toMatch(/not installed/i);
  });
});

// GitHub #692, spec version-kyverno-status: with the CRD found, a read of the Deployment that fails with anything but NotFound
// leaves Kyverno unknown, and `kyverno` says neither "not ready" nor "not installed". The summary and the capabilities stay as
// for every state that is not ready. The unit tests of getKyvernoStatusViaPlugin pin every kind; this one pins the whole answer.
describe('when the plugin cannot read the Kyverno Deployment', () => {
  const answer = (result: object) => ({ sessionId: 's', success: true, result, state: {} });

  test('kyverno is unknown, and says neither not ready nor not installed', async () => {
    mocks.capability.healthCheck.mockResolvedValue(true);
    mocks.invokePluginTool.mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      if (tool !== 'kubectl_get_resource_json') return callFailure();
      return args.resource === 'deployment/kyverno-admission-controller'
        ? answer({ success: false, error: 'Command failed: kubectl get deployment/kyverno-admission-controller -o json\n', errorKind: 'Forbidden' })
        : answer({ success: true, data: '{}' });
    });

    const response = await handleVersionTool({}, logger, 'req-692');
    const body = JSON.parse(response.content[0].text) as {
      system: { kyverno: unknown };
      summary: { kyvernoPolicyGeneration: string; capabilities: string[] };
    };

    expect(body.system.kyverno).toEqual({
      installed: false,
      policyGenerationReady: false,
      error: 'Kyverno status unknown: the read of the Kyverno Deployment failed (FORBIDDEN)',
    });
    expect(body.summary.kyvernoPolicyGeneration).toBe('not-ready');
    expect(body.summary.capabilities).not.toContain('kyverno-policy-generation');
    expect(JSON.stringify(body.system.kyverno)).not.toMatch(/not ready|not installed/i);
  });
});
