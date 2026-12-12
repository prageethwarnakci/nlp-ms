/**
 * OpenSpec change strip-ai-operation-candidates-in-resolve-intent (issue #239, channel 6), spec
 * `service-owned-operation-candidates`.
 *
 * The question this file answers: when the AI's JSON carries its own top-level `operationCandidates`, does that value
 * reach the caller? The service sets the field itself, in the M4 block of handleResolveIntentTool, from
 * `operation.candidates`, and only when the operation is ambiguous. The AI's raw JSON IS the result object on
 * AI-resolved paths (the merge returns it and mutates it, or spreads it with `{ ...aiResult }`), so a key the AI writes
 * rides along unless something removes it. `stripAiServiceFields` removed four keys and the service-owned warnings; it
 * did not remove this one.
 *
 * How it is tested: handler-level, through the real handler, the real provider code and the real AI SDK, against the
 * scripted AI provider stub of PR #248 (tests/integration/infrastructure/stub-ai-provider-server.js), started in this
 * process on a loopback port. Nothing about the AI is mocked: the stub answers over HTTP, the SDK parses the
 * completion, and parseAIResponse, validateAIResolvedResult and the merge run as they do in production. Only the
 * knowledge base (searchKnowledgeBase) and the audit write are mocked, as in the other handler-level files. This is
 * the same wiring tests/unit/ci/stub-ai-provider-sdk-compat.test.ts uses for the provider alone.
 *
 * Every case proves the AI answer was really used (the stub recorded the call, and no AI_PATH_FAILED warning is
 * present), because "the field is absent" would also hold if the AI path had failed and the deterministic result had
 * been returned instead. Assertions are on keys and on a canary string only, never on AI-written message text.
 *
 * Positive cases: the service's own `operationCandidates`, written from `operation.candidates`, is still delivered
 * exactly (this also pins the ordering the fix depends on, see the last describe block). Negative cases: an AI-written
 * value, well-formed or not, never reaches the response, on each merge branch that can carry the AI's object through.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import type { NlpMs } from '../../../src/core/index.js';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { createAIProvider } from '../../../src/core/ai-provider-factory.js';
import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { POST_MERGE_WARNING_REASONS, stripAiServiceFields } from '../../../src/tools/intent-reasoning-summary.js';
import { aiResolved, installKb, resolve, SYDNEY_ID } from './helpers/reasoning-summary-harness.js';

// ── The stub, in this process ────────────────────────────────────────────────

const STUB_PATH = join(__dirname, '../../integration/infrastructure/stub-ai-provider-server.js');

/** tsconfig.test.json has no allowJs and the stub is plain CommonJS: load it with createRequire, as the SDK-compat test does. */
function loadStub(): { createServer: () => Server } {
  return createRequire(import.meta.url)(STUB_PATH) as { createServer: () => Server };
}

// Every variable createAIProvider() reads that could change which provider or endpoint is built.
const ENV_KEYS = ['AI_PROVIDER', 'AI_MODEL', 'AI_PROVIDER_KEY', 'AI_PROVIDER_BASE_URL', 'CUSTOM_LLM_BASE_URL', 'CUSTOM_LLM_HEADERS', 'ANTHROPIC_API_KEY', 'DEBUG_NLP_MS'];

let savedEnv: Array<[string, string | undefined]> = [];
let stub: Server | undefined;
let stubBase = '';

beforeEach(async () => {
  vi.clearAllMocks();
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  stub = loadStub().createServer();
  await new Promise<void>((resolveListening, reject) => {
    stub!.once('error', reject);
    stub!.listen(0, '127.0.0.1', () => resolveListening());
  });
  stubBase = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  installKb();
});

afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const running = stub;
  stub = undefined;
  if (running?.listening) {
    await new Promise<void>((resolveClosed) => {
      running.close(() => resolveClosed());
      running.closeAllConnections();
    });
  }
});

/** The REAL custom provider (not a no-op, not a mock), selected the way the integration runner selects the stub. */
function realProviderFor(baseURL: string): NlpMs {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.AI_PROVIDER = 'custom';
  process.env.AI_MODEL = 'ai-stub';
  process.env.AI_PROVIDER_KEY = 'ai-stub';
  process.env.AI_PROVIDER_BASE_URL = baseURL;
  const provider = createAIProvider();
  expect(provider.getProviderType()).toBe('custom');
  expect(provider.isInitialized()).toBe(true);
  return { ai: provider } as unknown as NlpMs;
}

interface StubCall {
  lastUserMessage: string;
  model: string;
}

async function stubCalls(scriptId: string): Promise<StubCall[]> {
  const reply = await fetch(`${stubBase}/__admin/calls?scriptId=${encodeURIComponent(scriptId)}`);
  const body = (await reply.json()) as { ok: boolean; calls: StubCall[] };
  expect(body.ok).toBe(true);
  return body.calls;
}

/**
 * One resolveIntent call: the stub answers `aiAnswer` for `intent`, the real provider fetches it, and the handler returns
 * the response. Proves the AI answer was used: the stub recorded a call for the script, and the AI path did not fail.
 */
async function resolveThroughStub(intent: string, aiAnswer: Record<string, unknown>, scriptId: string): Promise<IntentResolutionResult> {
  const registered = await fetch(`${stubBase}/__admin/scripts/${scriptId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ match: intent, json: aiAnswer }),
  });
  expect(await registered.json()).toMatchObject({ ok: true });

  const result = await resolve(intent, realProviderFor(`${stubBase}/v1`));

  const calls = await stubCalls(scriptId);
  expect(calls.length, 'the stub must have answered the service with the script').toBeGreaterThanOrEqual(1);
  expect(calls[0].lastUserMessage).toContain(intent);
  expect(
    (result.warnings ?? []).map((warning) => warning.reason),
    'the AI path must not have failed, or an absent key proves nothing'
  ).not.toContain('AI_PATH_FAILED');
  return result;
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const CANARY = 'AI-WROTE-THIS-OPERATION-CANDIDATE-239';
/** What an AI could write at the top level: well-formed, so it would satisfy the output schema and look like the service's own. */
const AI_WRITTEN_CANDIDATES = [{ operation: 'deleteIntent', reason: CANARY, confidence: 0.9 }];

const outputSchema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

/** The AI agrees with the deterministic path and writes its own top-level operationCandidates. */
const AGREEING_INTENT = 'create surgical slice in Sydney';

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

const SURGICAL_CONFIG = JSON.stringify({
  resolutionConfig: {
    defaults: { serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    entityAliases: { locations: { Sydney: SYDNEY_ID }, serviceTypes: { 'surgical slice': 'surgical-connectivity' } },
  },
});
const LOAD_BALANCING_CONFIG = JSON.stringify({
  resolutionConfig: {
    defaults: { serviceType: 'load-balancing', serviceClass: 'gold', priority: 'high', redundancyRequired: false },
    entityAliases: { locations: { Sydney: SYDNEY_ID }, serviceTypes: { 'load balancing': 'load-balancing' } },
  },
});
const SURGICAL_SPEC = '| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |';

/**
 * Two domains both match by exact alias, so the DETERMINISTIC path is itself domain-ambiguous (same fixture as
 * intent-resolution-ambiguity-guidance-precedence.test.ts, where `selectDomainContext` needs more than one match).
 */
function installTwoDomainKb(): void {
  vi.mocked(searchKnowledgeBase).mockReset();
  vi.mocked(searchKnowledgeBase)
    .mockResolvedValueOnce({
      success: true,
      chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG), chunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCING_CONFIG)],
      totalMatches: 2,
    } as never)
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 } as never)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as never)
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 } as never);
}

const TWO_DOMAIN_INTENT = 'surgical slice with load balancing in Sydney';
const DOMAIN_CANDIDATES = [
  { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
  { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancing', confidence: 1.0 },
];
const PLAIN_CREATE_OPERATION = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.5, reason: 'inferred' };

/** True when the response carries the canary anywhere, whatever key it is under. */
const carriesCanary = (result: IntentResolutionResult): boolean => JSON.stringify(result).includes(CANARY);

// ═══ Negative: an AI-written top-level operationCandidates never reaches the caller ═══

describe('channel 6: an AI-written top-level operationCandidates is dropped on every path that carries the AI object', () => {
  test('the AI agrees with the deterministic path and writes its own operationCandidates: the response has none', async () => {
    const result = await resolveThroughStub(AGREEING_INTENT, aiResolved({ operationCandidates: AI_WRITTEN_CANDIDATES }), 'opcand-agreeing');

    // The AI answer was the one used: it resolved, with the values both paths agree on.
    expect(result).toMatchObject({ resolved: true, constraints: { locationId: SYDNEY_ID, serviceType: 'surgical-connectivity' }, specification: { specId: 'ispec-hss-001' } });
    expect(result.operationCandidates).toBeUndefined();
    expect(carriesCanary(result)).toBe(false);
  });

  test('both paths ambiguous (the hard block that intent-resolution-6 reaches): the response has none, the AI object is the base of the result', async () => {
    installTwoDomainKb();
    const result = await resolveThroughStub(
      TWO_DOMAIN_INTENT,
      {
        resolved: false,
        ambiguous: true,
        refinementNeeded: true,
        candidates: DOMAIN_CANDIDATES.map((candidate) => ({ ...candidate, confidence: 0.77 })),
        operation: PLAIN_CREATE_OPERATION,
        operationCandidates: AI_WRITTEN_CANDIDATES,
      },
      'opcand-both-ambiguous'
    );

    // The hard-block branch ran (`chosen = { ...aiResult }`), and it started from the AI's object: the AI's own
    // candidate confidence (0.77, where the deterministic path says 1) is still there.
    expect(result).toMatchObject({ resolved: false, ambiguous: true, refinementNeeded: true, candidates: [{ confidence: 0.77 }, { confidence: 0.77 }] });
    expect(result.operationCandidates).toBeUndefined();
    expect(carriesCanary(result)).toBe(false);
  });

  test('only the deterministic path is ambiguous and the AI is the confident side: the spread of the AI object carries none', async () => {
    installTwoDomainKb();
    const result = await resolveThroughStub(
      TWO_DOMAIN_INTENT,
      {
        resolved: true,
        refinementNeeded: false,
        confidence: 0.5,
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
        constraints: { locationId: SYDNEY_ID, serviceType: 'surgical-connectivity' },
        specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
        requestBody: { submit: true },
        operation: PLAIN_CREATE_OPERATION,
        operationCandidates: AI_WRITTEN_CANDIDATES,
      },
      'opcand-divergence'
    );

    // The divergence branch ran (`chosen = { ...confidentResult }`, the confident side being the AI's): resolved stays
    // true, ambiguous is added, and the dispatch is withheld by a service-written warning.
    expect(result).toMatchObject({ resolved: true, ambiguous: true, warnings: expect.arrayContaining([expect.objectContaining({ reason: 'DOMAIN_AMBIGUITY_DIVERGENCE' })]) });
    expect(result.operationCandidates).toBeUndefined();
    expect(carriesCanary(result)).toBe(false);
  });

  test.each([
    ['a string', 'not an array'],
    ['entries without a confidence', [{ operation: 'deleteIntent', reason: CANARY }]],
    ['entries of the wrong type', [{ operation: 5, reason: CANARY, confidence: 'high' }]],
    ['an object instead of an array', { operation: 'deleteIntent', reason: CANARY, confidence: 0.9 }],
    // Already green before the fix, and kept as a control: wrapMcpResponse omits every JSON null from the response.
    ['null', null],
  ])('a malformed AI-written operationCandidates (%s) is dropped, and the response still satisfies the output schema', async (_label, malformed) => {
    const result = await resolveThroughStub(AGREEING_INTENT, aiResolved({ operationCandidates: malformed }), `opcand-malformed-${_label.replace(/\W+/g, '-')}`);

    expect(result.resolved).toBe(true);
    // First, the property that matters most: a value of the wrong shape must not make the response violate the tool's
    // own output schema (structuredContent is validated against it by the MCP layer).
    const parsed = await outputSchema.safeParseAsync(result);
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true);
    expect(result.operationCandidates).toBeUndefined();
    expect(carriesCanary(result)).toBe(false);
  });
});

// ═══ Positive: the service's own operationCandidates is still delivered ═══════════════

describe('channel 6: the service still writes operationCandidates itself, from operation.candidates, when the operation is ambiguous', () => {
  const OPERATION_CANDIDATES = [
    { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
    { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
  ];

  test('an ambiguous operation yields exactly the service-built list, with the AI-written top-level value gone', async () => {
    const result = await resolveThroughStub(
      'create delete surgical slice in Sydney',
      aiResolved({
        confidence: 0.5,
        operation: { ...PLAIN_CREATE_OPERATION, candidates: OPERATION_CANDIDATES },
        operationCandidates: AI_WRITTEN_CANDIDATES,
      }),
      'opcand-service-owned'
    );

    expect(result).toMatchObject({ ambiguous: true, dispatch: { ready: false } });
    // The service's value, built from operation.candidates; the AI's top-level one is neither merged in nor kept.
    expect(result.operationCandidates).toEqual(OPERATION_CANDIDATES);
    expect(carriesCanary(result)).toBe(false);
  });

  test('without any AI-written value, an ambiguous operation still yields the service-built list', async () => {
    const result = await resolveThroughStub(
      'create delete surgical slice in Sydney',
      aiResolved({ confidence: 0.5, operation: { ...PLAIN_CREATE_OPERATION, candidates: OPERATION_CANDIDATES } }),
      'opcand-service-owned-control'
    );

    expect(result.operationCandidates).toEqual(OPERATION_CANDIDATES);
  });
});

// ═══ The strip itself ═════════════════════════════════════════════════════════════════

describe('stripAiServiceFields and operationCandidates', () => {
  test('removes the key in place and leaves every other key, and the object keeps its identity', () => {
    const aiJson: Record<string, unknown> = { resolved: true, confidence: 0.9, operationCandidates: AI_WRITTEN_CANDIDATES, constraints: { serviceType: 'x' } };
    const same = aiJson;

    stripAiServiceFields(aiJson);

    expect(aiJson).toBe(same);
    expect(aiJson).toEqual({ resolved: true, confidence: 0.9, constraints: { serviceType: 'x' } });
    expect('operationCandidates' in aiJson).toBe(false);
  });

  test('removes the key under the post-merge reason set too (the strip the handler runs on the final result before the M4 block)', () => {
    const result: Record<string, unknown> = { resolved: true, operationCandidates: AI_WRITTEN_CANDIDATES };

    stripAiServiceFields(result, POST_MERGE_WARNING_REASONS);

    expect('operationCandidates' in result).toBe(false);
  });

  test('a result without the key is left as it was', () => {
    const aiJson: Record<string, unknown> = { resolved: true, warnings: [{ code: 'VALIDATION_WARNING', reason: 'AI_SEMANTICALLY_REASONED', message: 'm', httpStatus: 200 }] };
    const before = JSON.stringify(aiJson);

    expect(stripAiServiceFields(aiJson)).toEqual({});

    expect(JSON.stringify(aiJson)).toBe(before);
  });

  test.each([null, undefined, 'text', 7, []])('tolerates a non-object AI value: %j', (aiJson) => {
    expect(() => stripAiServiceFields(aiJson)).not.toThrow();
  });
});
