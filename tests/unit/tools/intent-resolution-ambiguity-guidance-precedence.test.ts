/**
 * Domain-ambiguity guidance must not be clobbered by the M4
 * operation-ambiguity gate (intent-resolution.ts's "M4: surface candidates
 * when operation is ambiguous" block).
 *
 * Live bug (CI, 2026-07-28, intent-edge-cases-1.test.ts's "surfaces
 * meaningful guidance text when ambiguous"): "surgical slice with load
 * balancing in Sydney" is expected to produce guidance naming both domains
 * ("surgical", "load"). Domain ambiguity and operation ambiguity are
 * detected independently — nothing stopped a result that was ALSO
 * operation-ambiguous (multiple candidate operations, e.g. an AI/regex verb
 * disagreement) from having its already-set, more-specific domain-ambiguity
 * guidance unconditionally overwritten by the M4 block's generic "Ambiguous
 * operation — please clarify: ..." text — intermittently, whenever the live
 * classification happened to also produce operation candidates. The
 * unknown-operation branch right below M4 already guards against exactly
 * this class of clobbering (`!gatedResult.refinementNeeded`, with a comment
 * explaining why) — M4 itself was missing the equivalent guard.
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
}));

import { handleResolveIntentTool } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const SURGICAL_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "surgical-connectivity",
      "serviceClass": "critical-gold",
      "priority": "critical",
      "redundancyRequired": true
    },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-HOSP-001" },
      "serviceTypes": { "surgical slice": "surgical-connectivity" }
    }
  }
}
`;
const SURGICAL_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

// Second domain, used only by the divergence-merge test below to give regex
// two competing high-confidence alias matches (domain-level ambiguity) —
// mockSurgicalOnlyKb's single-domain fixture can never make regex itself
// ambiguous, since selectDomainContext requires >1 domain match.
const LOAD_BALANCING_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "load-balancing",
      "serviceClass": "gold",
      "priority": "high",
      "redundancyRequired": false
    },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-HOSP-001" },
      "serviceTypes": { "load balancing": "load-balancing" }
    }
  }
}
`;

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

function mockSurgicalOnlyKb() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 });
}

// Two domains (surgical-slice + load-balancer), both matched via exact-alias
// hits on "surgical slice" / "load balancing" — makes selectDomainContext's
// regex path itself ambiguous (highConfidenceMatches.length > 1), unlike
// mockSurgicalOnlyKb.
function mockSurgicalAndLoadBalancingKb() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({
      success: true,
      chunks: [
        chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
        chunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCING_CONFIG),
      ],
      totalMatches: 2,
    })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 });
}

function nlpMsWith(finalMessage: string): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({ finalMessage, iterations: 1, toolCallsExecuted: [] }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

async function resolve(intent: string, aiJson: Record<string, unknown>) {
  mockSurgicalOnlyKb();
  const response = await handleResolveIntentTool(
    { intent },
    nlpMsWith(JSON.stringify(aiJson)),
    mockLogger,
    'req-ambiguity-precedence'
  );
  return JSON.parse((response as any).content[0].text);
}

describe('M4 operation-ambiguity gate does not clobber domain-ambiguity guidance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  describe('Positive Cases', () => {
    // CR-002: refinementNeeded:true here means the hard-block branch runs
    // (mergeAIandRegexResultsInner ~1507-1510), never M4 — M4's guidance
    // write is gated on `!gatedResult.refinementNeeded`
    // (intent-resolution.ts:3521) and never executes for this fixture. This
    // test therefore only proves the pre-existing "AI JSON's own guidance
    // survives the hard-block merge" behavior, not M4's guard-precedence
    // fix — that's covered by the divergence-merge test below, which is the
    // one that actually reaches the M4 block with `refinementNeeded:false`.
    test('domain-ambiguous hard block (refinementNeeded:true): no-candidates guidance is preserved', async () => {
      const body = await resolve('surgical slice with load balancing in Sydney', {
        resolved: false,
        ambiguous: true,
        refinementNeeded: true,
        guidance: 'Your intent matches multiple services (surgical-connectivity, load-balancing). Please specify which one you need.',
        candidates: [
          { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
          { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancing', confidence: 1.0 },
        ],
        operation: {
          service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true,
          confidence: 0.5, reason: 'inferred',
          candidates: [
            { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
            { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
          ],
        },
      });

      expect(body.ambiguous).toBe(true);
      expect(body.guidance).toContain('surgical');
      expect(body.guidance).toContain('load');
      expect(body.guidance).not.toContain('Ambiguous operation');
      // Falls through the rest of the M4/M3 gate chain safely: none of the
      // submitExistingDraft/authorSpecDraft, generalized target-required, or
      // M3 dispatchable branches match this shape (reason:'inferred', class
      // 'create'), so it lands in the final `else` and still correctly ends
      // up dispatch.ready:false — not left undefined or wrongly true.
      expect(body.dispatch?.ready).toBe(false);
    });

    test('PRD #68 divergence merge (refinementNeeded:false, ambiguous:true): operationCandidates still populated', async () => {
      // Unlike the case above, this lands in mergeAIandRegexResultsInner's
      // PRD #68 divergence-merge branch (~1418-1508), not the hard-block
      // path: regex alone is domain-ambiguous (two KB domains both match
      // "surgical slice"/"load balancing" — see mockSurgicalAndLoadBalancingKb),
      // while the AI path resolves confidently (resolved:true). Exactly one
      // path ambiguous + the other confidently resolved is the specific
      // combination that produces refinementNeeded:false + ambiguous:true —
      // the shape the operationCandidates-dropped bug required, since the
      // old `!gatedResult.ambiguous` guard on the M4 block (fixed above)
      // only ever fired incorrectly once `ambiguous` was already true here.
      mockSurgicalAndLoadBalancingKb();
      const response = await handleResolveIntentTool(
        { intent: 'surgical slice with load balancing in Sydney' },
        nlpMsWith(JSON.stringify({
          resolved: true,
          refinementNeeded: false,
          confidence: 0.5,
          entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
          constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity' },
          specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
          requestBody: { submit: true },
          operation: {
            service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true,
            confidence: 0.5, reason: 'inferred',
            candidates: [
              { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
              { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
            ],
          },
        })),
        mockLogger,
        'req-divergence-operation-candidates'
      );
      const body = JSON.parse((response as any).content[0].text);

      expect(body.ambiguous).toBe(true);
      expect(body.refinementNeeded).toBeFalsy();
      expect(Array.isArray(body.operationCandidates)).toBe(true);
      expect(body.operationCandidates).toEqual([
        { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
        { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
      ]);
      // CR-002: proves the M4 guard actually preserves the carried-over
      // domain-ambiguity guidance (from mergeAIandRegexResultsInner's PRD #68
      // divergence branch) rather than just proving candidates survive — a
      // regression that restored operationCandidates but let M4 clobber this
      // guidance with its own generic text would still pass every assertion
      // above this one.
      expect(body.guidance).toContain('multiple services');
      expect(body.guidance).toContain('surgical-connectivity');
      expect(body.guidance).toContain('load-balancing');
      expect(body.guidance).not.toContain('Ambiguous operation');
    });
  });

  describe('Negative / Regression Cases', () => {
    test('operation-ambiguous alone (no domain ambiguity) still gets the generic M4 guidance', async () => {
      const body = await resolve('create delete surgical slice in Sydney', {
        resolved: true,
        confidence: 0.5,
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity' },
        specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
        requestBody: { submit: true },
        operation: {
          service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true,
          confidence: 0.5, reason: 'inferred',
          candidates: [
            { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
            { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
          ],
        },
      });

      // No domain ambiguity was ever set (regex resolves surgical-slice
      // cleanly, no alias collision in this KB fixture) — M4 must still fire
      // and produce its own guidance, unaffected by the precedence fix.
      expect(body.ambiguous).toBe(true);
      expect(body.guidance).toContain('Ambiguous operation');
    });
  });
});
