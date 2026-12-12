/**
 * DISPATCH TRIPWIRE. This file protects one invariant:
 *
 *   a write resolved by the AI path alone is never dispatch-ready, independent of
 *   every field the AI supplied in its own output (the location, the location
 *   grounding status, the entity confidences and the operation class).
 *
 * OpenSpec: change harden-ai-only-dispatch-gate, spec `ai-fuzzy-match-confidence-gate`,
 * requirement "A write resolved by the AI path alone stays dispatch-gated" (renamed in
 * that change's delta spec from "... alone with a non-empty location stays
 * dispatch-gated", which fix-ai-typo-confidence-gate introduced together with this
 * file). Design decisions D1 (the predicate), D2 (the warning and the log line) and D5
 * (this test strategy) are the contract.
 *
 * Why it matters: the AI prompt no longer refuses a typo'd service type
 * ("lonch laodbanse") with `< 0.95 -> CONFIDENCE_TOO_LOW`, so such an intent now
 * resolves on the AI path instead of being refused. Nothing at dispatch looks at
 * confidence (isDispatchable never reads it), so resolving more intents on the AI
 * path is only safe because an AI-only write is held back by something other than
 * confidence. There are two layers, and the second exists because the first one keys
 * on fields the AI controls.
 *
 * LAYER 1, the ordinary path (LOCATION_NOT_GROUNDED). This is a SIDE EFFECT of
 * location grounding, not a service-type check. Only the regex path ever marks a
 * location `grounded` (intentRegexResolution in src/tools/intent-resolution.ts), and that
 * status reaches a merged result only through reconcileLocationFromRegex, which runs
 * only when BOTH paths resolved. The AI-only branch never sets it, so
 * applyLocationGroundingWarning adds LOCATION_NOT_GROUNDED to every AI-only write that
 * has a non-empty `constraints.locationId`, and isDispatchable gates on that reason.
 * The ordinary AI-only result carries EXACTLY
 * [DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED] and nothing else.
 *
 * LAYER 2, the provenance backstop (AI_ONLY_UNCORROBORATED). Layer 1 is skipped for
 * an input the AI itself controls: an EMPTY `constraints.locationId` (a legitimate
 * flow-through value the AI produces when it echoes a placeholder). It was also skipped
 * for an AI-supplied `entityConfidence.locationStatus: 'grounded'` and an AI-claimed
 * `read`/`destructive` operation class until issue #304 (OpenSpec
 * catalogue-decides-remaining-label-checks): the handler now removes the AI's status
 * before the merge, and layer 1 reads the catalogue's class. The merge itself still
 * takes a status it is given, so the merge-level tests below keep the grounded shape as
 * a bypass the backstop must hold. mergeAIandRegexResults therefore
 * adds a distinct dispatch-gating warning, AI_ONLY_UNCORROBORATED, when the merged
 * result is resolved, an AI result existed, the deterministic path did NOT resolve,
 * the result is not exempt, and no gating warning is present yet. The decision uses
 * only which merge branch produced the result and the deterministic classification of
 * the request (regexResult.operation), never an AI-supplied field. A result is exempt
 * only when it names the SAME `read`/`destructive` catalogued operation as the
 * deterministic classification and carries no target id that classification did not
 * extract (change ai-only-hold-requires-matching-operation: a read never corroborates a
 * destructive operation, nor the reverse; every class is the catalogue's, never the AI's
 * label; the per-term rule is pinned in intent-resolution-ai-only-hold-operation-match.test.ts);
 * when the deterministic classification is absent the backstop fails closed. It is not added to a result that already carries a
 * gating warning (so the ordinary result above is unchanged, and the asymmetric
 * domain-ambiguity result of a create or a read keeps exactly one: DOMAIN_AMBIGUITY_DIVERGENCE), except a destructive
 * operation the classifier does not corroborate on that result, which gets it too (issue #408, pinned in
 * intent-resolution-ai-destructive-domain-ambiguity-hold.test.ts), and it logs
 * once per decision.
 *
 * FIXTURE TRAP: the `resolved()` builder below stamps `locationStatus: 'grounded'` by
 * default (a real regex result is grounded). Used as an AI result in a merge-level test
 * it is therefore the "AI-supplied grounded" bypass shape. Use `aiResolved()` for the
 * ordinary AI-only path.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion. Either an
 * AI-only write can again become dispatch-ready (a bypass reopened: the "is gated" tests
 * fail), or the backstop has widened onto a result it must not touch (the "unaffected"
 * pins fail). A change that lets an AI-only result count as corroborated (fuzzy location
 * grounding, for example) must supply an equivalent deterministic corroboration signal
 * IN THE SAME CHANGE, and update the design and the spec requirement above first.
 *
 * Layers covered:
 *  - merge level (mergeAIandRegexResults): which warnings each path combination
 *    yields, including every return path of the inner merge (audit task 1.1);
 *  - dispatch gate (handleResolveIntentTool, stubbed AI + real regex failure through a
 *    mock KB): dispatch.ready / confirmationToken / warnings / the structured log;
 *  - dispatch layer (handleDispatchIntentTool): a plain dispatch is refused as not
 *    ready. override:true is accepted for the ordinary AI-only hold (LOCATION_NOT_GROUNDED)
 *    and refused for the backstop's AI_ONLY_UNCORROBORATED, whose text offers no override
 *    (issue #237 Phase 2: dispatchIntent reads the holds from resolveIntent's signed
 *    dispatch.verdict). The MCP and REST layers call these same
 *    handlers (design D5), so this is the end-to-end seam available without a
 *    deterministic AI provider.
 *
 * Harness reuse: the KB mocking / AI toolLoop stub / `resolveIntent` pattern is
 * the one from intent-resolution-divergence-gate.test.ts; the
 * `resolved()`/`failed()` builders mirror intent-resolution-merge.test.ts; the
 * dispatch calls follow dispatch-intent-override.test.ts.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';
import type { ToolLoopConfig, AgenticResult } from '../../../src/core/ai-provider.interface.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import {
  handleResolveIntentTool,
  mergeAIandRegexResults,
  evaluateDispatchGate,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { withVerdict } from './helpers/dispatch-intent-harness.js';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store.js';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// The two warnings every AI-only write (regex failed) carries today.
const AI_ONLY_WARNING_REASONS = ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'];

// ── merge-level builders (same shape as intent-resolution-merge.test.ts) ─────

type OperationOverrides = Partial<NonNullable<IntentResolutionResult['operation']>>;

function writeOperation(overrides: OperationOverrides = {}): NonNullable<IntentResolutionResult['operation']> {
  return {
    service: 'ic-ms',
    operation: 'createIntent',
    operationClass: 'create',
    inScope: true,
    confidence: 1.0,
    reason: 'defined',
    ...overrides,
  };
}

// A resolved result carrying the fields the merge logic compares on. Defaults
// to the load-balancing service from the typo'd intent in the spec
// (`lonch laodbanse in Sydni DC` -> ispec-lb-001 / AU-NSW-SYD-DC-001). As a
// regex result it is location-grounded, which is what only regex can set.
// TRAP: used as an AI result this is the "AI-supplied grounded" bypass shape; build
// the ordinary AI-only result with aiResolved() below instead.
function resolved(overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 1.0,
    entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
    specification: { specId: 'ispec-lb-001', specKey: 'load-balancer-spec', expressionIri: 'https://example.com/lb' },
    constraints: { locationId: 'AU-NSW-SYD-DC-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
    operation: writeOperation(),
    ...overrides,
  };
}

// An AI-only style result: the AI never sets entityConfidence.locationStatus.
function aiResolved(overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult {
  return resolved({
    confidence: 0.85,
    entityConfidence: { location: 0.85, serviceType: 0.85, spec: 1.0 },
    ...overrides,
  });
}

const failed = (reason: string, extra: Partial<IntentResolutionResult> = {}): IntentResolutionResult => ({
  resolved: false,
  errors: [{ code: 'VALIDATION_FAILED', reason, message: 'x', httpStatus: 422 }],
  ...extra,
});

function reasonsOf(result: IntentResolutionResult): string[] {
  return (result.warnings ?? []).map((w) => w.reason);
}

// ── dispatch-gate harness (same shape as intent-resolution-divergence-gate.test.ts) ──

const LB_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "load-balancing",
      "serviceClass": "premium",
      "priority": "high",
      "redundancyRequired": true
    },
    "entityAliases": {
      "locations": { "Sydney DC": "AU-NSW-SYD-DC-001" },
      "serviceTypes": { "load balancer": "load-balancing" }
    }
  }
}
`;
const LB_SPEC = `
| load balancer | ispec-lb-001 | load-balancer-spec | https://example.com/lb | 1.0 |
`;

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

// Full KB: config + spec catalogue. A typo'd service phrase resolves to no
// alias, so the deterministic path fails with SPEC_NOT_FOUND on it; an exact
// "load balancer" phrase resolves normally.
function mockLoadBalancerKb() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/load-balancer/resolution-config.md', LB_CONFIG)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/load-balancer/spec-identity-catalogue.md', LB_SPEC)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/load-balancer/resolution-config.md', LB_CONFIG)], totalMatches: 1 });
}

// Config only, no spec catalogue: the deterministic path always fails with
// SPEC_NOT_FOUND (same fixture idea as intent-resolution.test.ts "KB has no
// spec catalogue").
function mockLoadBalancerKbWithoutSpecCatalogue() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/load-balancer/resolution-config.md', LB_CONFIG)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/load-balancer/resolution-config.md', LB_CONFIG)], totalMatches: 1 });
}

const TYPO_WARNING = {
  code: 'VALIDATION_WARNING',
  reason: 'AI_SEMANTICALLY_REASONED',
  message: 'AI semantically reasoned "laodbanse" to "load balancer".',
  httpStatus: 200,
};

function aiJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    resolved: true,
    confidence: 0.85,
    entityConfidence: { location: 0.85, serviceType: 0.85, spec: 1.0 },
    constraints: { locationId: 'AU-NSW-SYD-DC-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
    specification: { specId: 'ispec-lb-001', specKey: 'load-balancer-spec', expressionIri: 'https://example.com/lb' },
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
    // The body an AI following the prompt writes carries its own copies of the specification id, specKey, IRI and service type
    // (the ones LB_SPEC and LB_CONFIG give); issues #374 and #391 compare them with the deterministic reading, and a missing copy
    // is held.
    requestBody: {
      submit: true,
      intentSpecification: { id: 'ispec-lb-001', specKey: 'load-balancer-spec' },
      expression: { iri: 'https://example.com/lb', expressionValue: { context: { constraints: { serviceType: 'load-balancing' } } } },
    },
    ...overrides,
  });
}

function nlpMsWith(finalMessage: string): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({ finalMessage, iterations: 1, toolCallsExecuted: [], totalTokens: { input: 0, output: 0 } }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

async function resolveIntent(intent: string, aiFinalMessage: string) {
  const response = await handleResolveIntentTool({ intent }, nlpMsWith(aiFinalMessage), mockLogger, 'req-ai-only-dispatch-gate');
  return JSON.parse((response as any).content[0].text);
}

const TYPO_INTENT = 'create lonch laodbanse in Sydni DC';

// ═══════════════════════════════════════════════════════════════════════════
// Merge level
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only dispatch gate — merge level (mergeAIandRegexResults)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Positive Cases — a write resolved by the AI path alone carries LOCATION_NOT_GROUNDED', () => {
    test('AI-only write after a deterministic SPEC_NOT_FOUND (the typo\'d service case): DETERMINISTIC_PATH_FAILED + LOCATION_NOT_GROUNDED', () => {
      const merged = mergeAIandRegexResults(aiResolved(), failed('SPEC_NOT_FOUND', { refinementNeeded: true }), mockLogger, 'ao-a1');

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).toEqual(AI_ONLY_WARNING_REASONS);
      expect(merged.warnings?.find((w) => w.reason === 'DETERMINISTIC_PATH_FAILED')?.message).toContain('SPEC_NOT_FOUND');
    });

    test('the AI\'s own AI_SEMANTICALLY_REASONED warning is kept and does not replace the location gate', () => {
      const merged = mergeAIandRegexResults(aiResolved({ warnings: [TYPO_WARNING] }), failed('SPEC_NOT_FOUND'), mockLogger, 'ao-a2');

      expect(merged.warnings).toContainEqual(TYPO_WARNING);
      expect(reasonsOf(merged)).toContain('LOCATION_NOT_GROUNDED');
    });

    test.each(['create', 'conditional'])('a %s-class (non read/destructive) AI-only write carries LOCATION_NOT_GROUNDED', (operationClass) => {
      const ai = aiResolved({ operation: writeOperation({ operationClass: operationClass as 'create' | 'conditional' }) });
      const merged = mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, `ao-a3-${operationClass}`);

      expect(reasonsOf(merged)).toEqual(AI_ONLY_WARNING_REASONS);
    });

    test.each(['LOCATION_NOT_PROVIDED', 'KB_UNAVAILABLE', 'SOMETHING_ELSE'])(
      'AI-only write after a deterministic %s failure: same two warnings (the gate does not depend on why regex failed)',
      (reason) => {
        const merged = mergeAIandRegexResults(aiResolved(), failed(reason), mockLogger, `ao-a4-${reason}`);

        expect(merged.resolved).toBe(true);
        expect(reasonsOf(merged)).toEqual(AI_ONLY_WARNING_REASONS);
      }
    );
  });

  describe('Negative Cases — results that are NOT AI-only are unaffected', () => {
    test('both paths resolved: no AI-only or location-grounding warnings', () => {
      const merged = mergeAIandRegexResults(resolved(), resolved(), mockLogger, 'ao-b1');

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).toEqual([]);
    });

    test('both paths resolved but the AI scored the typo as a fuzzy match (0.85): the regex-grounded location keeps it ungated', () => {
      const merged = mergeAIandRegexResults(aiResolved(), resolved(), mockLogger, 'ao-b2');

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).not.toContain('LOCATION_NOT_GROUNDED');
      expect(reasonsOf(merged)).not.toContain('DETERMINISTIC_PATH_FAILED');
      expect(merged.entityConfidence?.locationStatus).toBe('grounded');
    });

    test('neither path resolved: resolved:false and no warnings', () => {
      const merged = mergeAIandRegexResults(failed('CONFIDENCE_TOO_LOW'), failed('SPEC_NOT_FOUND'), mockLogger, 'ao-c1');

      expect(merged.resolved).toBe(false);
      expect(merged.warnings).toBeUndefined();
    });

    test('regex-only success (AI failed): only AI_PATH_FAILED, location stays grounded', () => {
      const merged = mergeAIandRegexResults(failed('PARSE_FAILURE'), resolved(), mockLogger, 'ao-c2');

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).toEqual(['AI_PATH_FAILED']);
    });

    test('no AI result at all (AI skipped): the regex result is returned with no warnings', () => {
      const regex = resolved();
      const merged = mergeAIandRegexResults(null, regex, mockLogger, 'ao-c3');

      expect(merged).toBe(regex);
      expect(reasonsOf(merged)).toEqual([]);
    });

    test.each<[string, OperationOverrides & { operationClass: 'read' | 'destructive' }]>([
      ['read', { operation: 'getIntent', operationClass: 'read' }],
      ['destructive', { operation: 'deleteIntent', operationClass: 'destructive' }],
    ])('%s operation resolved on the AI path alone, deterministic class the same: only DETERMINISTIC_PATH_FAILED (exempt when BOTH classes are read/destructive)', (_label, op) => {
      const ai = aiResolved({ operation: writeOperation({ ...op, target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } }) });
      // The deterministic failure carries the same class (as every real regex failure does,
      // audit 1.1); with no class it would now fail closed (see the backstop tests below).
      const merged = mergeAIandRegexResults(ai, regexFailure('SPEC_NOT_FOUND', op.operationClass), mockLogger, `ao-d-${op.operationClass}`);

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Dispatch gate (handleResolveIntentTool)
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only dispatch gate — dispatch.ready (handleResolveIntentTool)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued mockResolvedValueOnce values from a failed
    // earlier test; reset so each test's KB queue is exactly its own.
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  // The change's headline case. `lonch laodbanse` matches no KB alias, so the
  // deterministic path fails with a real SPEC_NOT_FOUND and the result is
  // AI-only. Run both without and with the AI's typo warning: neither may make
  // it dispatch-ready.
  test.each([
    ['without a typo warning', {}],
    ['with the AI\'s AI_SEMANTICALLY_REASONED warning', { warnings: [TYPO_WARNING] }],
  ])('typo\'d intent resolved by the AI alone after a real regex SPEC_NOT_FOUND, %s: LOCATION_NOT_GROUNDED, dispatch.ready false, no token', async (_label, aiOverrides) => {
    mockLoadBalancerKb();
    const body = await resolveIntent(TYPO_INTENT, aiJson(aiOverrides));

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'DETERMINISTIC_PATH_FAILED', message: expect.stringContaining('SPEC_NOT_FOUND') }));
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('AI-only result after a deterministic LOCATION_NOT_PROVIDED is unchanged: LOCATION_NOT_GROUNDED, dispatch.ready false, no token', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent('create load balancer', aiJson());

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'DETERMINISTIC_PATH_FAILED', message: expect.stringContaining('LOCATION_NOT_PROVIDED') }));
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('both paths resolve against a KB location alias: no AI-only warnings and the result stays dispatch-ready with a token', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(
      'create load balancer in Sydney DC',
      aiJson({ confidence: 1.0, entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 } })
    );

    expect(body.resolved).toBe(true);
    expect(body.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'DETERMINISTIC_PATH_FAILED' }));
    expect(body.dispatch.ready).toBe(true);
    expect(typeof body.dispatch.confirmationToken).toBe('string');
  });

  test('neither path resolves: resolved:false and not dispatch-ready', async () => {
    mockLoadBalancerKbWithoutSpecCatalogue();
    const body = await resolveIntent(
      'book me a table in Sydney',
      JSON.stringify({
        resolved: false,
        refinementNeeded: true,
        guidance: 'No recognised service.',
        errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'No service recognised.', httpStatus: 422 }],
      })
    );

    expect(body.resolved).toBe(false);
    expect(body.dispatch?.ready ?? false).toBe(false);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Dispatch layer (handleDispatchIntentTool) — override:true
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only dispatch gate — dispatch layer accepts override:true, refuses without (handleDispatchIntentTool)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  // Mirrors dispatch-intent-override.test.ts's divergentResolveResult() fixture
  // with the AI-only warnings. Since issue #237 Phase 2 the dispatch layer reads the
  // holds only from the signed dispatch.verdict, so the fixture is signed the way
  // resolveIntent signs this result: withheld for LOCATION_NOT_GROUNDED, a hold an
  // override may lift.
  function aiOnlyResolveResult(): IntentResolutionResult {
    return withVerdict({
      resolved: true,
      operation: writeOperation({ confidence: 0.85 }),
      warnings: [
        { code: 'VALIDATION_WARNING', reason: 'DETERMINISTIC_PATH_FAILED', message: 'Deterministic resolution failed (SPEC_NOT_FOUND); this result is from the AI path only.', httpStatus: 200 },
        { code: 'VALIDATION_WARNING', reason: 'LOCATION_NOT_GROUNDED', message: 'Location "AU-NSW-SYD-DC-001" was resolved but could not be verified deterministically against knowledge base aliases. Dispatch is withheld. Confirm the location, then use override:true to dispatch if the operation allows an override.', httpStatus: 200 },
      ],
      dispatch: { ready: false },
      requestBody: { name: 'Test' },
    }, { withheld: ['LOCATION_NOT_GROUNDED'] });
  }

  test('override=true accepts an AI-only not-ready result (needs_confirmation with a fresh token)', async () => {
    const result = await handleDispatchIntentTool(null, mockLogger as any, {
      resolveResult: aiOnlyResolveResult(),
      override: true,
      dryRun: false,
    });

    expect(result.status).toBe('needs_confirmation');
    expect(typeof (result as any).confirmationToken).toBe('string');
    expect((result as any).confirmationToken.length).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  });

  test('plain dispatch (override omitted) of an AI-only not-ready result is refused with DISPATCH_NOT_READY', async () => {
    const result = await handleDispatchIntentTool(null, mockLogger as any, {
      resolveResult: aiOnlyResolveResult(),
      dryRun: false,
    });

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    // Refused for the signed hold itself, not for a verdict problem.
    expect(result.reason).toBe('HOLDS');
  });

  test('full round trip: resolve a typo\'d intent (AI-only), refuse a plain dispatch, accept override:true -> needs_confirmation -> dry_run', async () => {
    mockLoadBalancerKb();
    const resolveBody = await resolveIntent(TYPO_INTENT, aiJson({ warnings: [TYPO_WARNING] }));

    // The result being dispatched really is the gated one.
    expect(resolveBody.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(resolveBody.dispatch.ready).toBe(false);

    const refused = await handleDispatchIntentTool(null, mockLogger as any, { resolveResult: resolveBody, dryRun: false });
    expect(refused.status).toBe('error');
    expect(refused.error?.code).toBe('DISPATCH_NOT_READY');

    const preview = await handleDispatchIntentTool(null, mockLogger as any, { resolveResult: resolveBody, override: true });
    expect(preview.status).toBe('needs_confirmation');

    const result = await handleDispatchIntentTool(null, mockLogger as any, {
      resolveResult: resolveBody,
      override: true,
      confirmationToken: (preview as any).confirmationToken,
      dryRun: true,
    });
    expect(result.status).toBe('dry_run');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Provenance backstop (design D1 / D2): shared helpers
// ═══════════════════════════════════════════════════════════════════════════

const BACKSTOP_REASON = 'AI_ONLY_UNCORROBORATED';
const BACKSTOP_LOG_MESSAGE = 'AI-only write gated by provenance backstop';
// The backstop's log line carries these four keys and nothing else: no user text, no secrets.
const BACKSTOP_LOG_KEYS = ['deterministicOperationClass', 'deterministicReason', 'requestId', 'resultOperationClass'];

// Mirrors DISPATCH_GATING_WARNING_REASONS in src/tools/intent-resolution.ts (not
// exported), plus the backstop's own reason. Used for "carries exactly one gating warning".
const GATING_REASONS = new Set([
  'OPERATION_DIVERGENCE',
  'LOCATION_DIVERGENCE',
  'PREFERENCE_DIVERGENCE',
  'TARGETS_DIVERGENCE',
  'CONSTRAINTS_DIVERGENCE',
  'LOCATION_NOT_GROUNDED',
  'DOMAIN_AMBIGUITY_DIVERGENCE',
  BACKSTOP_REASON,
  'VERIFICATION_CONTRADICTED',
  // OpenSpec change close-contradicted-reading-gaps (issue #388).
  'REQUEST_BODY_INCONSISTENT',
]);

const gatingReasonsOf = (result: IntentResolutionResult): string[] => reasonsOf(result).filter((reason) => GATING_REASONS.has(reason));
const backstopWarningsOf = (result: IntentResolutionResult) => (result.warnings ?? []).filter((w) => w.reason === BACKSTOP_REASON);

// Every info() call with the backstop's message, across whichever logger the code under test was given.
function backstopLogCalls() {
  return vi.mocked(mockLogger.info).mock.calls.filter(([message]) => message === BACKSTOP_LOG_MESSAGE);
}

// 'unknown' is a real OperationClass: classifyOperation returns it for a vague or unresolvable intent.
type OperationClassName = 'create' | 'conditional' | 'read' | 'destructive' | 'unknown';
const TARGET_INTENT_ID = '958c5c98-1f83-4b53-ac83-7244fa9e4800';

// An operation object of the given class, shaped like regex's / the AI's own.
function operationOfClass(operationClass: OperationClassName): NonNullable<IntentResolutionResult['operation']> {
  switch (operationClass) {
    case 'create':
      return writeOperation();
    case 'conditional':
      return writeOperation({ operation: 'submitExistingDraft', operationClass: 'conditional' });
    case 'read':
      return writeOperation({ operation: 'getIntent', operationClass: 'read', target: { intentId: TARGET_INTENT_ID } });
    case 'destructive':
      return writeOperation({ operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: TARGET_INTENT_ID } });
    case 'unknown':
      // Shaped like classifyOperation's catch-all (make('unknown', ...) in operation-classifier.ts).
      return writeOperation({ operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.0, reason: 'unresolvable' });
  }
}

// A deterministic (regex) failure that carries the classification of the request, as
// every real regex failure does (audit task 1.1: failures return `operation` from
// classifyOperation, which runs on the intent text before any entity resolution).
// With no class it is the hand-built "classification absent" shape that production
// cannot produce, used to pin fail-closed behaviour.
const regexFailure = (reason: string, deterministicClass?: OperationClassName): IntentResolutionResult =>
  failed(reason, { refinementNeeded: true, ...(deterministicClass ? { operation: operationOfClass(deterministicClass) } : {}) });

const LB_CONSTRAINTS = {
  locationId: 'AU-NSW-SYD-DC-001',
  serviceType: 'load-balancing',
  serviceClass: 'premium',
  priority: 'high',
  redundancyRequired: true,
};

// AI results shaped like the two location-gate bypasses (each defeats
// applyLocationGroundingWarning on a field the AI controls).
// An EMPTY locationId: applyLocationGroundingWarning returns early.
const aiWithEmptyLocation = (overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult =>
  aiResolved({ constraints: { ...LB_CONSTRAINTS, locationId: '' }, ...overrides });
// resolved() stamps locationStatus 'grounded' by default, so as an AI result it IS the
// AI-supplied-grounded shape (nothing strips the field).
const aiClaimingGrounded = (overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult =>
  resolved({ confidence: 0.85, ...overrides });

// A regex-side domain-ambiguity result (mirrors ambiguousResult() in intent-resolution-merge.test.ts).
const ambiguousResult = (): IntentResolutionResult => ({
  resolved: false,
  refinementNeeded: true,
  ambiguous: true,
  candidates: [
    { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
    { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancer', confidence: 1.0 },
  ],
  guidance: 'Your intent matches multiple services. Please specify which one you need.',
});

// ═══════════════════════════════════════════════════════════════════════════
// RED before the backstop exists: every bypass input is gated, through the handlers
// ═══════════════════════════════════════════════════════════════════════════

interface BypassCase {
  label: string;
  aiOverrides: Record<string, unknown>;
  resultOperationClass: OperationClassName;
  // The override call for this class, which dispatchIntent must refuse (issue #237 Phase 2). A
  // read never needs confirmation, so an accepted override call would really execute the GET:
  // the call here is a dry run, so that a regression that accepted it would still execute
  // nothing (a dry run is refused for this hold as well).
  overrideArgs: { override: true; dryRun?: boolean };
  /**
   * The warnings the AI's operation adds after the backstop's: an operation other than the deterministic classifier's
   * createIntent is a contradicted operation the AI-only merge does not report, so the handler adds an OPERATION_DIVERGENCE
   * that refuses override (OpenSpec change close-contradicted-reading-gaps, issue #378, design D1).
   */
  operationHold: readonly string[];
}

const AI_CREATE_OPERATION = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' };

const BYPASS_CASES: BypassCase[] = [
  {
    label: 'an empty constraints.locationId',
    aiOverrides: { constraints: { ...LB_CONSTRAINTS, locationId: '' } },
    resultOperationClass: 'create',
    overrideArgs: { override: true },
    operationHold: [],
  },
  // An AI-supplied entityConfidence.locationStatus 'grounded' was a row here until issue #304: the handler now removes it
  // before the merge, so through the handlers it is held by layer 1 like the ordinary AI-only result (pinned in the
  // describe below this one). The merge-level rows keep it as a bypass shape.
  {
    label: "an AI-claimed operationClass 'read' on a request the deterministic classification treats as a write",
    aiOverrides: { operation: { ...AI_CREATE_OPERATION, operation: 'listIntents', operationClass: 'read' } },
    resultOperationClass: 'read',
    overrideArgs: { override: true, dryRun: true },
    operationHold: ['OPERATION_DIVERGENCE'],
  },
  {
    label: "an AI-claimed operationClass 'destructive' on a request the deterministic classification treats as a write",
    aiOverrides: { operation: { ...AI_CREATE_OPERATION, operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: TARGET_INTENT_ID } } },
    resultOperationClass: 'destructive',
    overrideArgs: { override: true },
    operationHold: ['OPERATION_DIVERGENCE'],
  },
];

describe.each(BYPASS_CASES)('AI-only provenance backstop through the handlers: AI result with $label', ({ aiOverrides, resultOperationClass, overrideArgs, operationHold }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  // TYPO_INTENT matches no KB alias, so the deterministic path fails with a real
  // SPEC_NOT_FOUND (the typo'd-service case) and the AI's result is the only one.
  async function resolveWithBypassInput() {
    mockLoadBalancerKb();
    return resolveIntent(TYPO_INTENT, aiJson(aiOverrides));
  }

  test('is gated: carries AI_ONLY_UNCORROBORATED (after DETERMINISTIC_PATH_FAILED), dispatch.ready is false and no confirmation token is issued', async () => {
    const body = await resolveWithBypassInput();

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: BACKSTOP_REASON }));
    expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', BACKSTOP_REASON, ...operationHold]);
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('the warning is a VALIDATION_WARNING with httpStatus 200 whose message names the AI-path-alone provenance and the deterministic failure reason, and does not mention override', async () => {
    const body = await resolveWithBypassInput();

    const warning = (body.warnings ?? []).find((w: { reason: string }) => w.reason === BACKSTOP_REASON);
    expect(warning).toBeDefined();
    expect(warning).toMatchObject({ code: 'VALIDATION_WARNING', httpStatus: 200 });
    expect(warning.message).toMatch(/AI path (alone|only)/);
    expect(warning.message).toContain('SPEC_NOT_FOUND');
    // Issue #237 Phase 1: the exposure an override lifts is the one this hold exists for, so the text no longer invites it.
    expect(warning.message).not.toContain('override');
    // OpenSpec `state-dispatch-withheld-in-gating-warnings` and `audit-accepted-dispatch-overrides`: the full text,
    // ending with the sentence that says dispatch is withheld and tells the caller to re-send an explicit request.
    expect(warning.message).toBe(
      'This write was resolved by the AI path alone; the deterministic path failed (SPEC_NOT_FOUND) and nothing corroborates the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.',
    );
  });

  test('emits the structured backstop log line exactly once, with exactly the four keys and no user intent text', async () => {
    const body = await resolveWithBypassInput();

    expect(body.resolved).toBe(true);
    const calls = backstopLogCalls();
    expect(calls).toHaveLength(1);
    const [message, fields] = calls[0];
    expect(message).toBe(BACKSTOP_LOG_MESSAGE);
    expect(fields).toEqual({
      requestId: 'req-ai-only-dispatch-gate',
      deterministicReason: 'SPEC_NOT_FOUND',
      resultOperationClass,
      deterministicOperationClass: 'create',
    });
    expect(Object.keys(fields ?? {}).sort()).toEqual(BACKSTOP_LOG_KEYS);
    const serialised = JSON.stringify(calls[0]);
    for (const fragment of [TYPO_INTENT, 'lonch', 'laodbanse', 'Sydni', 'test-secret-123']) {
      expect(serialised).not.toContain(fragment);
    }
  });

  test('dispatchIntent: a plain dispatch is refused as not ready, and override:true is refused as not overridable', async () => {
    const body = await resolveWithBypassInput();
    // Precondition: the result being dispatched really is the gated one. It also keeps a
    // read from reaching a real HTTP dispatch below while the backstop is missing.
    expect(body.dispatch.ready).toBe(false);

    const refused = await handleDispatchIntentTool(null, mockLogger as any, { resolveResult: body, dryRun: false });
    expect(refused.status).toBe('error');
    expect(refused.error?.code).toBe('DISPATCH_NOT_READY');

    // Issue #237 Phase 2: the backstop's text offers no override, and the signed verdict refuses one for it.
    const overridden = await handleDispatchIntentTool(null, mockLogger as any, { resolveResult: body, ...overrideArgs });
    expect(overridden).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(overridden.error?.message).toContain(BACKSTOP_REASON);
    // Refused before any request is built or a confirmation token is issued.
    expect(overridden.confirmationToken).toBeUndefined();
    expect(overridden.request).toBeUndefined();
    expect(overridden.response).toBeUndefined();
  });
});

describe('AI-only provenance backstop through the handlers: other bypass-shaped AI output', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  // aiJson() is raw JSON, so a truthy non-boolean `resolved` needs no cast. Every place
  // that tests the flag (the AI-only branch, the location wrapper, isDispatchable) uses
  // truthiness, so a predicate written as `resolved === true` would let this through.
  test('AI emits a truthy non-boolean resolved (the string "true") with an empty location: still gated (the predicate checks truthiness)', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(TYPO_INTENT, aiJson({ resolved: 'true', constraints: { ...LB_CONSTRAINTS, locationId: '' } }));

    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: BACKSTOP_REASON }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('the AI\'s own AI_SEMANTICALLY_REASONED warning is kept and the backstop is added alongside it', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(TYPO_INTENT, aiJson({ constraints: { ...LB_CONSTRAINTS, locationId: '' }, warnings: [TYPO_WARNING] }));

    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: BACKSTOP_REASON }));
    expect(body.warnings).toContainEqual(TYPO_WARNING);
    expect(body.dispatch.ready).toBe(false);
  });

  // Issue #304 (OpenSpec catalogue-decides-remaining-label-checks D3): the handler removes the AI's status before the merge,
  // so the claim no longer switches layer 1 off. This shape was a BYPASS_CASES row before.
  test('an AI-supplied locationStatus \'grounded\' is removed: no status comes back, layer 1 holds it as the ordinary AI-only result, and the backstop does not log', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(TYPO_INTENT, aiJson({ entityConfidence: { location: 0.85, serviceType: 0.85, spec: 1.0, locationStatus: 'grounded' } }));

    expect(body.resolved).toBe(true);
    expect(body.entityConfidence?.locationStatus).toBeUndefined();
    expect(reasonsOf(body)).toEqual(AI_ONLY_WARNING_REASONS);
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
    expect(backstopLogCalls()).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// RED before the backstop exists: merge level (mergeAIandRegexResults)
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only provenance backstop - merge level, results that must be gated (mergeAIandRegexResults)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([
    ['an empty locationId', () => aiWithEmptyLocation()],
    ["an AI-supplied locationStatus 'grounded'", () => aiClaimingGrounded()],
  ])('AI-only write with %s: exactly [DETERMINISTIC_PATH_FAILED, AI_ONLY_UNCORROBORATED]', (_label, buildAi) => {
    const merged = mergeAIandRegexResults(buildAi(), regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-a1');

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED', BACKSTOP_REASON]);
  });

  // The exemption needs the SAME read/destructive operation on both sides (the catalogue's class of
  // each, equal names, and no id nothing corroborates; change ai-only-hold-requires-matching-operation).
  // The AI's own class never unlocks it on its own, a result claiming a write class is a write whatever
  // regex thinks, and a read never corroborates a destructive operation nor the reverse (the two mixed
  // rows below used to be pinned as exempt). 'unknown' (a vague or unresolvable classification) is neither
  // read nor destructive, so it never counts as exempt on either side.
  test.each<[OperationClassName, OperationClassName | 'absent']>([
    ['create', 'create'],
    ['create', 'read'],
    ['create', 'destructive'],
    ['create', 'absent'],
    ['conditional', 'conditional'],
    ['read', 'create'],
    ['read', 'conditional'],
    ['read', 'destructive'],
    ['destructive', 'create'],
    ['destructive', 'conditional'],
    ['destructive', 'read'],
    ['unknown', 'read'],
    ['read', 'unknown'],
    ['unknown', 'unknown'],
  ])('result class %s with deterministic class %s: not exempt, gated', (resultClass, deterministicClass) => {
    const ai = aiClaimingGrounded({ operation: operationOfClass(resultClass) });
    const regex = regexFailure('SPEC_NOT_FOUND', deterministicClass === 'absent' ? undefined : deterministicClass);
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, `bs-a2-${resultClass}-${deterministicClass}`);

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED', BACKSTOP_REASON]);
    // And the final gate agrees: a held result is never dispatchable.
    expect(evaluateDispatchGate(merged).dispatchable).toBe(false);
  });

  // Fail closed: audit task 1.1 established that a real regex path always carries
  // `operation`, so this input cannot be produced through the handlers; the regex
  // failure here is hand-built with no `operation` at all.
  test.each<OperationClassName>(['read', 'destructive'])(
    'deterministic classification ABSENT (hand-built regex failure with no operation), AI-claimed %s: fail closed, gated and logged once',
    (resultClass) => {
      const regex: IntentResolutionResult = { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'SPEC_NOT_FOUND', message: 'x', httpStatus: 422 }] };
      expect(regex.operation).toBeUndefined();
      const ai = aiResolved({ operation: operationOfClass(resultClass) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, `bs-a3-${resultClass}`);

      expect(merged.resolved).toBe(true);
      expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED', BACKSTOP_REASON]);
      const calls = backstopLogCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({ requestId: `bs-a3-${resultClass}`, deterministicReason: 'SPEC_NOT_FOUND', resultOperationClass: resultClass });
    }
  );

  test('the AI\'s own AI_SEMANTICALLY_REASONED warning is kept and the backstop is added alongside it', () => {
    const merged = mergeAIandRegexResults(aiWithEmptyLocation({ warnings: [TYPO_WARNING] }), regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-a4');

    expect(merged.warnings).toContainEqual(TYPO_WARNING);
    expect(reasonsOf(merged)).toContain(BACKSTOP_REASON);
  });

  test('the warning message falls back to "unknown reason" when the deterministic result carries no error entry (design D2)', () => {
    const regex: IntentResolutionResult = { resolved: false, operation: operationOfClass('create') };
    const merged = mergeAIandRegexResults(aiWithEmptyLocation(), regex, mockLogger, 'bs-a5');

    const warning = backstopWarningsOf(merged)[0];
    expect(warning).toBeDefined();
    expect(warning).toMatchObject({ code: 'VALIDATION_WARNING', httpStatus: 200 });
    expect(warning.message).toContain('unknown reason');
    expect(warning.message).toBe(
      'This write was resolved by the AI path alone; the deterministic path failed (unknown reason) and nothing corroborates the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.',
    );
  });

  test('merging the same AI-only bypass result twice adds AI_ONLY_UNCORROBORATED exactly once and logs once (no second copy while a gating warning is present)', () => {
    const ai = aiWithEmptyLocation();
    mergeAIandRegexResults(ai, regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-a6');
    const merged = mergeAIandRegexResults(ai, regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-a6');

    expect(backstopWarningsOf(merged)).toHaveLength(1);
    expect(backstopLogCalls()).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// GREEN pins: behaviour the backstop must leave alone (these pass today by design)
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only provenance backstop - pins that must not change (mergeAIandRegexResults)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('the ordinary AI-only result (non-empty location, no AI-supplied grounded status) carries exactly [DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]: no AI_ONLY_UNCORROBORATED and no log line', () => {
    const merged = mergeAIandRegexResults(aiResolved(), regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-b1');

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(AI_ONLY_WARNING_REASONS);
    expect(gatingReasonsOf(merged)).toEqual(['LOCATION_NOT_GROUNDED']);
    expect(backstopLogCalls()).toHaveLength(0);
  });

  // PRD #68's asymmetric-ambiguity return yields a resolved result with
  // regexResult.resolved false when the AI is the confident side, so the backstop's
  // first condition holds; it must still leave it with exactly the one gating warning
  // it already carries. Both AI shapes are used: resolved() (grounded, so the location
  // wrapper adds nothing) and the empty-location bypass shape.
  test.each([
    ['a grounded-status AI result', () => resolved()],
    ['an empty-location AI result', () => aiWithEmptyLocation()],
  ])('regex flags ambiguity and the AI resolves confidently (%s): exactly one gating warning, DOMAIN_AMBIGUITY_DIVERGENCE, no AI_ONLY_UNCORROBORATED and no log line', (_label, buildAi) => {
    const merged = mergeAIandRegexResults(buildAi(), ambiguousResult(), mockLogger, 'bs-b2');

    expect(merged.resolved).toBe(true);
    expect(merged.ambiguous).toBe(true);
    expect(gatingReasonsOf(merged)).toEqual(['DOMAIN_AMBIGUITY_DIVERGENCE']);
    expect(backstopWarningsOf(merged)).toHaveLength(0);
    expect(backstopLogCalls()).toHaveLength(0);
  });

  // Exempt only when the result and the deterministic classification name the SAME read or
  // destructive operation (operationOfClass gives each class one operation, so a row with the same
  // class on both sides is the same operation, with the same id). The regex failure carries an
  // operation object, copied from writeOperation(); a real regex 'read' failure is a read with no
  // target id, a 'destructive' one never fails, but the merge does not care which. The mixed rows
  // (a read with a destructive deterministic class, and the reverse) moved to the gated matrix above:
  // a read never corroborates a destructive operation. The per-term rule is pinned in
  // intent-resolution-ai-only-hold-operation-match.test.ts.
  test.each<[OperationClassName, OperationClassName]>([
    ['read', 'read'],
    ['destructive', 'destructive'],
  ])('AI-only %s result whose deterministic class is also %s: exempt, only DETERMINISTIC_PATH_FAILED, no log line', (resultClass, deterministicClass) => {
    const ai = aiResolved({ operation: operationOfClass(resultClass) });
    const merged = mergeAIandRegexResults(ai, regexFailure('SPEC_NOT_FOUND', deterministicClass), mockLogger, `bs-b3-${resultClass}-${deterministicClass}`);

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    expect(backstopLogCalls()).toHaveLength(0);
  });

  test('a result that already carries an AI-supplied gating warning gets no second one: the backstop adds nothing while any gating warning is present', () => {
    const preSeeded = { code: 'VALIDATION_WARNING', reason: 'OPERATION_DIVERGENCE', message: 'seeded by the AI', httpStatus: 200 };
    const merged = mergeAIandRegexResults(aiWithEmptyLocation({ warnings: [preSeeded] }), regexFailure('SPEC_NOT_FOUND', 'create'), mockLogger, 'bs-b4');

    expect(merged.resolved).toBe(true);
    expect(gatingReasonsOf(merged)).toEqual(['OPERATION_DIVERGENCE']);
    expect(backstopWarningsOf(merged)).toHaveLength(0);
    expect(backstopLogCalls()).toHaveLength(0);
  });
});

// One test per return path of mergeAIandRegexResultsInner (audit task 1.1, tmp/audit-1-1-return-paths.md;
// R6, the AI-only branch, is the path the backstop gates and is covered above). Every row except R6
// must end with no AI_ONLY_UNCORROBORATED warning and no backstop log line. The AI side of the
// both-resolved rows is the empty-location bypass shape, so the pin is meaningful: it is only
// the regexResult.resolved condition that keeps the backstop off.
interface ReturnPathRow {
  label: string;
  build: () => { ai: IntentResolutionResult | null; regex: IntentResolutionResult };
  resolved: boolean;
  // Which result object the inner merge returned (confirms the row exercises the intended path).
  returned?: 'ai' | 'regex';
  // A warning reason that fingerprints the path.
  fingerprint?: string;
  // Change fail-closed-dispatch-gate-on-unresolved-result: the unresolved result of this row carries a
  // complete read/destructive operation object (the AI's), and the final dispatch gate must withhold it.
  // The merge itself sets no `dispatch`, so this asserts the decision the handler takes from the merged
  // result (evaluateDispatchGate); the handler-level twins are in the describe below the table.
  notDispatchable?: true;
}

const RETURN_PATHS: ReturnPathRow[] = [
  { label: 'R1 aiResult null (AI skipped)', build: () => ({ ai: null, regex: resolved() }), resolved: true, returned: 'regex' },
  { label: 'R2 asymmetric ambiguity, AI confident (already gated by DOMAIN_AMBIGUITY_DIVERGENCE)', build: () => ({ ai: aiWithEmptyLocation(), regex: ambiguousResult() }), resolved: true, fingerprint: 'DOMAIN_AMBIGUITY_DIVERGENCE' },
  { label: 'R2b asymmetric ambiguity, regex confident', build: () => ({ ai: ambiguousResult(), regex: resolved() }), resolved: true, fingerprint: 'DOMAIN_AMBIGUITY_DIVERGENCE' },
  { label: 'R3 hard-block ambiguity (both ambiguous)', build: () => ({ ai: ambiguousResult(), regex: ambiguousResult() }), resolved: false },
  {
    label: 'R3b hard-block ambiguity (one ambiguous, the other failed), AI operation complete',
    build: () => ({ ai: { ...ambiguousResult(), operation: operationOfClass('destructive') }, regex: failed('SPEC_NOT_FOUND') }),
    resolved: false,
    notDispatchable: true,
  },
  { label: 'R4 both failed, AI infrastructure failure (regex result returned)', build: () => ({ ai: failed('PARSE_FAILURE'), regex: failed('SPEC_NOT_FOUND') }), resolved: false, returned: 'regex' },
  {
    label: 'R5 both failed, AI semantic failure (AI result returned), AI operation complete',
    build: () => ({ ai: failed('CONFIDENCE_TOO_LOW', { operation: operationOfClass('destructive') }), regex: failed('SPEC_NOT_FOUND') }),
    resolved: false,
    returned: 'ai',
    notDispatchable: true,
  },
  { label: 'R7 regex-only (AI failed)', build: () => ({ ai: failed('PARSE_FAILURE'), regex: resolved() }), resolved: true, returned: 'regex', fingerprint: 'AI_PATH_FAILED' },
  { label: 'R8 both resolved, AI omitted its operation', build: () => ({ ai: aiWithEmptyLocation({ operation: undefined }), regex: resolved() }), resolved: true, returned: 'ai' },
  { label: 'R9 both resolved, operations match', build: () => ({ ai: aiWithEmptyLocation(), regex: resolved() }), resolved: true, returned: 'ai' },
  {
    label: 'R10 both resolved, operations diverge',
    build: () => ({ ai: aiWithEmptyLocation(), regex: resolved({ operation: writeOperation({ operation: 'submitExistingDraft', operationClass: 'conditional' }) }) }),
    resolved: true,
    returned: 'ai',
    fingerprint: 'OPERATION_DIVERGENCE',
  },
];

describe('AI-only provenance backstop - one pin per return path of the inner merge (audit task 1.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each(RETURN_PATHS)('$label: no AI_ONLY_UNCORROBORATED and no backstop log line', ({ build, resolved: expectedResolved, returned, fingerprint, notDispatchable }) => {
    const { ai, regex } = build();
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'bs-paths');

    expect(Boolean(merged.resolved)).toBe(expectedResolved);
    if (returned === 'regex') expect(merged).toBe(regex);
    if (returned === 'ai') expect(merged).toBe(ai);
    if (fingerprint) expect(reasonsOf(merged)).toContain(fingerprint);
    expect(backstopWarningsOf(merged)).toHaveLength(0);
    expect(backstopLogCalls()).toHaveLength(0);
    if (notDispatchable) {
      // The AI's complete operation survives the merge beside resolved:false; the final gate withholds it.
      expect(merged.operation?.operation).toBe('deleteIntent');
      expect(evaluateDispatchGate(merged).dispatchable).toBe(false);
    }
  });
});

// Handler-level twins of R3b and R5 (change fail-closed-dispatch-gate-on-unresolved-result): the same two
// return paths through handleResolveIntentTool, with a complete AI deleteIntent operation, assert on
// `dispatch.ready`. Before the change both were dispatch-ready with a signed token.
describe('AI-only provenance backstop - R3b and R5 through the handler: an unresolved AI result with a complete operation is not dispatch-ready', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  const AI_DELETE_OPERATION = { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1.0, reason: 'defined', target: { intentId: TARGET_INTENT_ID } };

  test.each([
    [
      'R3b (the AI flags ambiguity, the deterministic path fails)',
      { resolved: false, refinementNeeded: true, ambiguous: true, guidance: 'Please clarify.', operation: AI_DELETE_OPERATION },
    ],
    [
      'R5 (both fail, the AI answers with a semantic error)',
      { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'x', httpStatus: 422 }], operation: AI_DELETE_OPERATION },
    ],
  ])('%s: resolved:false, dispatch.ready false, no token', async (_label, aiResult) => {
    mockLoadBalancerKb();
    // 'create load balancer' has no location, so the deterministic path fails with LOCATION_NOT_PROVIDED.
    const body = await resolveIntent('create load balancer', JSON.stringify(aiResult));

    expect(body.resolved).toBe(false);
    expect(body.operation.operation).toBe('deleteIntent');
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });
});

describe('AI-only provenance backstop - pins that must not change (handlers)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('the ordinary AI-only typo result carries exactly [DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]: not dispatch-ready, no token, no backstop log line', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(TYPO_INTENT, aiJson());

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual(AI_ONLY_WARNING_REASONS);
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
    expect(backstopLogCalls()).toHaveLength(0);
  });

  test('both paths resolved against a KB location alias: no AI_ONLY_UNCORROBORATED, dispatch-ready with a token, no backstop log line', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent(
      'create load balancer in Sydney DC',
      aiJson({ confidence: 1.0, entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 } })
    );

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).not.toContain(BACKSTOP_REASON);
    expect(body.dispatch.ready).toBe(true);
    expect(typeof body.dispatch.confirmationToken).toBe('string');
    expect(backstopLogCalls()).toHaveLength(0);
  });

  test('regex-only result (the AI response is unusable): no AI_ONLY_UNCORROBORATED and no backstop log line', async () => {
    mockLoadBalancerKb();
    const body = await resolveIntent('create load balancer in Sydney DC', 'this is not json at all');

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toContain('AI_PATH_FAILED');
    expect(reasonsOf(body)).not.toContain(BACKSTOP_REASON);
    expect(backstopLogCalls()).toHaveLength(0);
  });

  test('AI skipped (no AI provider): the deterministic result carries no AI_ONLY_UNCORROBORATED and no backstop log line', async () => {
    mockLoadBalancerKb();
    const response = await handleResolveIntentTool({ intent: 'create load balancer in Sydney DC' }, null, mockLogger, 'req-ai-only-dispatch-gate');
    const body = JSON.parse((response as any).content[0].text);

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).not.toContain(BACKSTOP_REASON);
    expect(backstopLogCalls()).toHaveLength(0);
  });
});
