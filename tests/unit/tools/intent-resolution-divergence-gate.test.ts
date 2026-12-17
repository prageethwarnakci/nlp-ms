/**
 * PRD #57: dispatch.ready must be false whenever AI and regex disagree on
 * anything they both independently compute (operation/location/preferences/
 * targets/constraints), not just when the operation itself is
 * reason:'inferred' (PRD #51's pre-existing gate). Divergence must never
 * silently pass through with just a warning — the caller has to explicitly
 * override to proceed.
 *
 * The gate check itself (intent-resolution.ts's isDispatchable) is generic —
 * `warnings.some(w => DIVERGENCE_REASONS.includes(w.reason))` — so it isn't
 * special-cased per divergence type. This file proves the mechanism end to
 * end via handleResolveIntentTool for location, operation, targets, and
 * constraints (the two new PRD #57 checks plus two of the three pre-existing
 * ones); preferredAccessTechnology divergence gating follows from the same
 * shared check and is proven end to end only by the PREFERENCE_DIVERGENCE row of
 * the dispatch-readiness matrix at the end of this file — see
 * intent-resolution-merge.test.ts for PREFERENCE_DIVERGENCE's own detection
 * coverage.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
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

import { handleResolveIntentTool } from '../../../src/tools/intent-resolution.js';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { verdictDecision } from './helpers/dispatch-decision.js';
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

// Mirrors intent-resolution-concurrent.test.ts's surgical-slice fixture.
// Config defaults deliberately omit target fields so regex falls back to
// parseDefaultsFromConfig's built-in constants: maxLatencyMs 50,
// minAvailabilityPercent 99.9, maxJitterMs 10, maxPacketLossPercent 0.1.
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

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

function mockSurgicalOnlyKb(config: string = SURGICAL_CONFIG) {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', config)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', config)], totalMatches: 1 });
}

// Regex's deterministic result for "create surgical slice in Sydney" against
// SURGICAL_CONFIG: locationId AU-NSW-SYD-HOSP-001, serviceClass
// critical-gold, priority critical, redundancyRequired true, targets from
// the built-in fallback defaults (50/99.9/10/0.1), operation createIntent
// (explicit "create" verb) reason:'defined'.

/**
 * The request body an AI that follows the prompt writes: its own copies of the specification id, specKey, IRI and service type,
 * each the one SURGICAL_SPEC and SURGICAL_CONFIG give (issues #374 and #391 compare them with the deterministic reading: a
 * missing copy is contradicted and held), plus any other context it is given.
 */
function aiRequestBody(context: Record<string, unknown> = {}) {
  return {
    submit: true,
    intentSpecification: { id: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
    expression: { iri: 'https://example.com/surgical', expressionValue: { context: { constraints: { serviceType: 'surgical-connectivity' }, ...context } } },
  };
}

function aiJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    resolved: true,
    confidence: 0.95,
    entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
    constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity' },
    // The top level carries every identity copy the prompt and the output schema ask for: issue #388 compares the body's copies
    // with these where the deterministic path has no specification (an AI-only result).
    specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec', expressionIri: 'https://example.com/surgical' },
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
    requestBody: aiRequestBody(),
    ...overrides,
  });
}

function nlpMsWith(finalMessage: string): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({ finalMessage, iterations: 1, toolCallsExecuted: [] }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

// vercel-provider.ts's toolLoop catches its own internal errors (a live
// 403/429/etc. against the provider's API) and returns a *resolved*
// AgenticResult with status:'failed' rather than rejecting — see
// intent-resolution.ts's `aiSettled.value.status === 'failed'` branch, which
// returns regexResult directly WITHOUT ever calling mergeAIandRegexResults.
function nlpMsWithAiFailure(): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({
    finalMessage: 'Error during investigation: Forbidden',
    status: 'failed',
    iterations: 1,
    toolCallsExecuted: [],
  }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

const SURGICAL_INTENT = 'create surgical slice in Sydney';

async function resolve(finalMessage: string, { intent = SURGICAL_INTENT, kbConfig = SURGICAL_CONFIG } = {}) {
  mockSurgicalOnlyKb(kbConfig);
  const response = await handleResolveIntentTool(
    { intent },
    nlpMsWith(finalMessage),
    mockLogger,
    'req-divergence-gate'
  );
  return JSON.parse((response as any).content[0].text);
}

describe('dispatch gate — AI/regex divergence (PRD #57)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('baseline: AI and regex agree (or AI omits fields regex fills in) → dispatch.ready true, no divergence warnings', async () => {
    const body = await resolve(aiJson());

    expect(body.resolved).toBe(true);
    expect(body.dispatch.ready).toBe(true);
    expect(typeof body.dispatch.confirmationToken).toBe('string');
    expect((body.warnings ?? []).some((w: { reason: string }) => w.reason.endsWith('_DIVERGENCE'))).toBe(false);
  });

  test('TARGETS_DIVERGENCE (AI targets differ from regex config defaults) → dispatch.ready false', async () => {
    const body = await resolve(aiJson({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } }));

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'TARGETS_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  // PRD #71: SURGICAL_CONFIG omits target fields, so regex's own resolved
  // targets ARE parseDefaultsFromConfig's hardcoded fallback (50/99.9/10/0.1)
  // — meaning AI's targets here diverge from BOTH regex and the hardcoded
  // default at once, exactly the "uncorroborated" case. dispatch.ready must
  // be false regardless — identical to the ordinary-divergence case above —
  // since AI_VALUE_UNCORROBORATED is a severity refinement for a human/
  // override workflow, not an independent gating condition (see
  // DISPATCH_GATING_WARNING_REASONS's comment in intent-resolution.ts).
  test('AI_VALUE_UNCORROBORATED (targets diverge from both regex and hardcoded default) co-occurs with TARGETS_DIVERGENCE, dispatch.ready still false', async () => {
    const body = await resolve(aiJson({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } }));

    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'TARGETS_DIVERGENCE' }));
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_VALUE_UNCORROBORATED' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('CONSTRAINTS_DIVERGENCE (AI serviceClass/priority differ from regex config) → dispatch.ready false', async () => {
    const body = await resolve(aiJson({
      constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'standard-bronze', priority: 'standard', redundancyRequired: false },
    }));

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'CONSTRAINTS_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('LOCATION_DIVERGENCE (pre-existing warning type) now also gates dispatch, not just warns', async () => {
    const body = await resolve(aiJson({ constraints: { locationId: 'AU-VIC-MEL-HOSP-001', serviceType: 'surgical-connectivity' } }));

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  test('OPERATION_DIVERGENCE (pre-existing warning type) now also gates dispatch, not just warns', async () => {
    const body = await resolve(aiJson({
      operation: { service: 'ic-ms', operation: 'replaceIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
    }));

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'OPERATION_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  // PRD #64: unlike LOCATION_DIVERGENCE (which requires AI and regex to
  // DISAGREE), LOCATION_NOT_GROUNDED fires even when both sides AGREE on a
  // location — as long as that agreed-upon value was never verified against
  // location-registry.md's alias table. "Nonexistentville" isn't a
  // registered alias in SURGICAL_CONFIG, so regex's own extraction falls to
  // the 0.85/'unverified' fallback (extractLocationPhrase + the
  // !locationMatched-but-locationPhrase branch) — and AI is made to agree on
  // the exact same raw phrase, so there's no LOCATION_DIVERGENCE at all.
  test('LOCATION_NOT_GROUNDED (both agree, but on an unregistered/unverified location) → dispatch.ready false', async () => {
    // Intent text itself (not resolve()'s hardcoded "...in Sydney") must use
    // an unregistered phrase, so regex's OWN extraction — not just AI's
    // mocked JSON — independently lands on the same ungrounded value.
    // "Nonexistentville" isn't in SURGICAL_CONFIG's locations map, so regex
    // falls to extractLocationPhrase's 0.85/'unverified' fallback, and AI is
    // made to agree on the exact same raw phrase (no LOCATION_DIVERGENCE).
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Nonexistentville' },
      nlpMsWith(aiJson({ constraints: { locationId: 'Nonexistentville', serviceType: 'surgical-connectivity' } })),
      mockLogger,
      'req-not-grounded'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    // Agreement on the value itself — no divergence to report.
    expect(body.warnings).not.toContainEqual(expect.objectContaining({ reason: 'LOCATION_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  // Negative: the baseline test above already proves the common, grounded
  // "Sydney" case stays ungated — this confirms the new check doesn't also
  // fire when regex's own override already landed on a grounded match.
  test('regex-grounded override (existing LOCATION_DIVERGENCE case) does not additionally trigger LOCATION_NOT_GROUNDED', async () => {
    const body = await resolve(aiJson({ constraints: { locationId: 'AU-VIC-MEL-HOSP-001', serviceType: 'surgical-connectivity' } }));

    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_DIVERGENCE' }));
    expect(body.warnings).not.toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
  });

  // Live-discovered gap (2026-07-23): doIntentResolution has TWO early-return
  // paths for AI infrastructure failures (a true toolLoop rejection, and a
  // toolLoop status:'failed' result — see the "Error during investigation"
  // comment in intent-resolution.ts) that return regexResult DIRECTLY,
  // bypassing mergeAIandRegexResults entirely. A first implementation of
  // this gate only wrapped mergeAIandRegexResults, so it silently never
  // fired for this exact case — confirmed live against the dev cluster
  // ("create surgical slice in Newtown..." returned dispatch.ready:true with
  // no LOCATION_NOT_GROUNDED despite locationStatus:'unverified') before
  // being caught and fixed. This proves both early-return paths also apply
  // the grounding check.
  test('AI toolLoop returns status:"failed" (provider error swallowed, not thrown), regex unverified — still gates', async () => {
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Nonexistentville' },
      nlpMsWithAiFailure(),
      mockLogger,
      'req-ai-failed-status'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.dispatch.ready).toBe(false);
  });

  test('AI toolLoop promise rejects outright, regex unverified — still gates', async () => {
    mockSurgicalOnlyKb();
    const rejectingNlpMs = {
      ai: { isInitialized: vi.fn(() => true), toolLoop: vi.fn().mockRejectedValue(new Error('network error')) },
    } as unknown as NlpMs;
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Nonexistentville' },
      rejectingNlpMs,
      mockLogger,
      'req-ai-rejected'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.dispatch.ready).toBe(false);
  });

  // Regression: PRD #51's existing "inferred operation" gate (a completely
  // different reason for dispatch.ready:false, no divergence involved at
  // all) must still work unchanged after this PRD's gate-condition edit.
  test('regression: bare noun-phrase (operation.reason "unknown"/undetermined) still blocks dispatch', async () => {
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'surgical slice in Sydney' },
      { ai: { isInitialized: vi.fn(() => false), toolLoop: vi.fn() } } as unknown as NlpMs,
      mockLogger,
      'req-bare-noun'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.dispatch.ready).toBe(false);
  });

  // Bugfix 2026-07-27: before intentRegexResolution's read/destructive
  // early-return existed, regex reliably FAILED on read intents (a spurious
  // LOCATION_NOT_PROVIDED — see that function's own history), so this
  // comparison never ran for reads at all. Once regex started succeeding for
  // reads, a getIntent-vs-listIntents naming disagreement (a completely
  // plausible AI/regex split — "show me all X" is genuinely ambiguous
  // between "the one X" and "every X") started raising OPERATION_DIVERGENCE
  // and gating dispatch for intents that are unambiguously safe, no-body,
  // no-confirmation reads. Same-class read/destructive agreement must not
  // gate, even when the exact operation name differs.
  test('read-class operation name mismatch (getIntent vs listIntents) does not gate dispatch', async () => {
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'show me all active surgical slices in Sydney' },
      // The AI prompt's Step 1 (location/service/spec resolution) always
      // runs before Step 2.5 (operation classification) regardless of
      // operation type, so a real AI response for a read intent still
      // carries full constraints/specification — include them here too so
      // this doesn't trip validateAIResolvedResult's INCOMPLETE_AI_RESPONSE
      // path for an unrelated reason.
      nlpMsWith(aiJson({
        operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: false, confidence: 0.8, reason: 'defined' },
      })),
      mockLogger,
      'req-read-class-agree'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'OPERATION_DIVERGENCE' }));
    // Regex's classification wins wholesale on class-agreement, same as an
    // exact-name match already does — including the catalogue-derived
    // inScope:true that AI's stale out-of-scope guess never overrides.
    expect(body.operation).toMatchObject({ operation: 'listIntents', operationClass: 'read', inScope: true });
    expect(body.dispatch.ready).toBe(true);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });

  // Negative: a genuine class-level disagreement (not just a same-class
  // naming difference) must still gate — this proves the read/destructive
  // leniency above is scoped to same-class agreement only.
  test('class-level divergence (AI says create, regex says read) still gates dispatch', async () => {
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'show me all active surgical slices in Sydney' },
      nlpMsWith(aiJson({
        operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.6, reason: 'inferred' },
      })),
      mockLogger,
      'req-class-mismatch'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'OPERATION_DIVERGENCE' }));
    expect(body.dispatch.ready).toBe(false);
  });
});

// OpenSpec change fix-ai-typo-confidence-gate (spec
// `ai-fuzzy-match-confidence-gate`, requirements "A semantically reasoned
// resolution is flagged with a non-gating warning" and "Existing dispatch gating for unverified
// locations is unchanged"). Same harness as above.
//
// The AI prompt now tells the model to emit an AI_SEMANTICALLY_REASONED
// warning when it resolved a misspelling by inference. That warning is informational:
// an LLM-emitted warning is optional, so it cannot be a gate (design D3), and it
// must therefore NOT be in DISPATCH_GATING_WARNING_REASONS (isDispatchable keys
// off that set for any reason string). Conversely LOCATION_NOT_GROUNDED still
// gates, with or without a typo warning alongside it.
describe('dispatch gate — semantic-reasoning warning is non-gating, location grounding still gates (fix-ai-typo-confidence-gate)', () => {
  const typoWarning = {
    code: 'VALIDATION_WARNING',
    reason: 'AI_SEMANTICALLY_REASONED',
    message: 'AI semantically reasoned "surgicle slise" to "surgical slice".',
    httpStatus: 200,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('a resolved result whose only warning is AI_SEMANTICALLY_REASONED (both paths resolved) stays dispatch-ready', async () => {
    const body = await resolve(aiJson({ warnings: [typoWarning] }));

    expect(body.resolved).toBe(true);
    // The warning reaches the caller...
    expect(body.warnings).toEqual([typoWarning]);
    // ...but does not gate dispatch.
    expect(body.dispatch.ready).toBe(true);
    expect(typeof body.dispatch.confirmationToken).toBe('string');
  });

  test('AI_SEMANTICALLY_REASONED does not un-gate a typo\'d location: LOCATION_NOT_GROUNDED still blocks dispatch', async () => {
    // "Sydni" is not a registered alias, so regex's own extraction lands on the
    // 0.85/'unverified' fallback (same mechanism as the "Nonexistentville" case
    // above); the AI agrees on the raw phrase and also flags the typo.
    mockSurgicalOnlyKb();
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Sydni' },
      nlpMsWith(aiJson({ constraints: { locationId: 'Sydni', serviceType: 'surgical-connectivity' }, warnings: [typoWarning] })),
      mockLogger,
      'req-typo-location-not-grounded'
    );
    const body = JSON.parse((response as any).content[0].text);

    expect(body.resolved).toBe(true);
    expect(body.warnings).toContainEqual(typoWarning);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
  });
});

// ── Dispatch-readiness matrix fixtures ──────────────────────────────────────

// SURGICAL_CONFIG plus an access-technology alias block: that block is what lets the deterministic
// path read "fibre" out of an intent, which the PREFERENCE_DIVERGENCE row below needs.
const SURGICAL_CONFIG_WITH_ACCESS_TECH = JSON.stringify({
  ...JSON.parse(SURGICAL_CONFIG),
  preferredAccessTechnology: { '5G': ['5g'], fibre: ['fibre'] },
});

// DISPATCH_GATING_WARNING_REASONS (src/tools/intent-resolution.ts, a module-private Set) is
// read out of the source text, so the matrix below cannot fall behind it (see its comment).
function gatingReasonsInSource(): string[] {
  const source = fs.readFileSync(fileURLToPath(new URL('../../../src/tools/intent-resolution.ts', import.meta.url)), 'utf8');
  const literal = /DISPATCH_GATING_WARNING_REASONS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? '';
  return [...literal.replace(/\/\/.*$/gm, '').matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]);
}

const aiPreference = (value: string) => ({ requestBody: aiRequestBody({ preferences: { preferredAccessTechnology: value } }) });

// One scenario per member of the gating set, each built so that reason is the ONLY gating
// warning on the response (checked in the test, so a masked row cannot hide a removal). The one
// exception is a reason that cannot occur alone: `alsoGating` names the holds that always come with
// it, and for that row the signed verdict must name the reason itself as a hold no override lifts.
const SCENARIOS: Array<{ reason: string; intent?: string; ai?: Record<string, unknown>; alsoGating?: string[] }> = [
  { reason: 'OPERATION_DIVERGENCE', ai: { operation: { service: 'ic-ms', operation: 'replaceIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' } } },
  // The deterministic location is a grounded exact match, so LOCATION_NOT_GROUNDED is absent.
  { reason: 'LOCATION_DIVERGENCE', ai: { constraints: { locationId: 'AU-VIC-MEL-HOSP-001', serviceType: 'surgical-connectivity' } } },
  { reason: 'PREFERENCE_DIVERGENCE', intent: `${SURGICAL_INTENT} with fibre`, ai: aiPreference('5G') },
  { reason: 'TARGETS_DIVERGENCE', ai: { targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } } },
  { reason: 'CONSTRAINTS_DIVERGENCE', ai: { constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'standard-bronze', priority: 'standard', redundancyRequired: false } } },
  // Both paths agree on a location the KB does not know, so nothing diverges and only grounding gates.
  { reason: 'LOCATION_NOT_GROUNDED', intent: 'create surgical slice in Nonexistentville', ai: { constraints: { locationId: 'Nonexistentville', serviceType: 'surgical-connectivity' } } },
  // The AI flags two competing services while the deterministic path resolved confidently, so the confident
  // (grounded) deterministic result is what carries the warning. The opposite direction would also carry
  // LOCATION_NOT_GROUNDED here, because the deterministic path is the one that could ground the location.
  { reason: 'DOMAIN_AMBIGUITY_DIVERGENCE', ai: {
    resolved: false, refinementNeeded: true, ambiguous: true, constraints: undefined, specification: undefined, operation: undefined, requestBody: undefined,
    candidates: [
      { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
      { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancing', confidence: 1.0 },
    ],
  } },
  // A misspelled service matches no alias, so the AI alone resolved it; an empty location is the case
  // LOCATION_NOT_GROUNDED skips, which leaves the provenance backstop as the only gate.
  { reason: 'AI_ONLY_UNCORROBORATED', intent: 'create surgicle slise in Sydney', ai: { constraints: { locationId: '', serviceType: 'surgical-connectivity' } } },
  // Both paths resolved and agree on everything but the specification, which the merge never compares: the per-field
  // comparison the handler makes after it (issue #347, OpenSpec hold-on-contradicted-verification) is the only gate.
  { reason: 'VERIFICATION_CONTRADICTED', ai: { specification: { specId: 'ispec-other-001', specKey: 'other-spec' } } },
  // Issue #388 (OpenSpec close-contradicted-reading-gaps): the AI alone resolved, so the deterministic path has no specification
  // to compare the body with, and the body names another specification id than its own top level. The hold is only computed
  // where the deterministic path has no value, which on an AI-only write always comes with LOCATION_NOT_GROUNDED (or, with no
  // location, AI_ONLY_UNCORROBORATED), so it cannot be the only gating warning: the signed verdict proves it gates.
  {
    reason: 'REQUEST_BODY_INCONSISTENT',
    intent: 'create surgicle slise in Sydney',
    ai: { requestBody: { ...aiRequestBody(), intentSpecification: { id: 'ispec-other-001', specKey: 'hospital-surgical-slice-spec' } } },
    alsoGating: ['LOCATION_NOT_GROUNDED'],
  },
  // Issue #407 (OpenSpec hold-spec-identity-outside-catalogue): the AI alone resolved, so the deterministic path has no
  // specification, and the result names the surgical slice's id and IRI with a specKey no row has, the same in both copies. The
  // copies agree, so the body rule is silent and only the catalogue rule holds it; like the row above it cannot be the only
  // gating warning on an AI-only write, so the signed verdict proves it gates and refuses override.
  {
    reason: 'SPEC_NOT_IN_CATALOGUE',
    intent: 'create surgicle slise in Sydney',
    ai: {
      specification: { specId: 'ispec-hss-001', specKey: 'other-spec', expressionIri: 'https://example.com/surgical' },
      requestBody: { ...aiRequestBody(), intentSpecification: { id: 'ispec-hss-001', specKey: 'other-spec' } },
    },
    alsoGating: ['LOCATION_NOT_GROUNDED'],
  },
  // Issue #430 (OpenSpec hold-service-type-outside-spec-domain): the AI alone resolved, so the deterministic path has no
  // specification, and the result names the surgical slice's own complete catalogue row with a service type no domain declares,
  // the same in both copies. The row is one catalogue row (no SPEC_NOT_IN_CATALOGUE) and the copies agree (no body hold), so only
  // the service type rule holds it; like the two rows above it cannot be the only gating warning on an AI-only write, so the
  // signed verdict proves it gates and refuses override.
  {
    reason: 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH',
    intent: 'create surgicle slise in Sydney',
    ai: {
      constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'quantum-teleport' },
      requestBody: aiRequestBody({ constraints: { serviceType: 'quantum-teleport' } }),
    },
    alsoGating: ['LOCATION_NOT_GROUNDED'],
  },
];

/**
 * Dispatch-readiness matrix for the dispatch-gating warning set.
 *
 * OpenSpec change `state-dispatch-withheld-in-gating-warnings` (design D8, review CR-003).
 * That change makes every gating warning say "Dispatch is withheld", and the ADDED
 * requirement ("Every dispatch-gating reconciliation warning states that dispatch is
 * withheld") claims it for ALL of DISPATCH_GATING_WARNING_REASONS. The wording itself is
 * pinned per reason and by one table in intent-resolution-merge.test.ts; THIS block proves
 * the other half of the claim, that the sentence is true: each of the reasons (twelve since issue #430), sole
 * among the gating warnings on its response, makes handleResolveIntentTool answer
 * dispatch.ready false with no confirmation token (src/tools/intent-resolution.ts,
 * `hasGatingWarning` in the dispatch calculation). If a reason ever stops gating, its
 * message would be untrue and this matrix fails.
 *
 * It pins EXISTING behaviour (green before and after the wording change). It runs on the
 * same harness as the rest of this file (resolve, aiJson, mockSurgicalOnlyKb). The tests
 * above do not cover preference gating; the PREFERENCE_DIVERGENCE row below reaches the
 * gate end to end (a KB with an access-technology alias block, "fibre" in the intent, a
 * different valid technology from the AI). Why this matrix cannot silently go stale:
 *  - each scenario must carry exactly ONE gating reason, its own, so removing that reason
 *    from the set is the only thing that could flip its row (otherwise a neighbouring gating
 *    warning would mask the removal);
 *  - the scenario reasons must equal the set literal parsed out of the source, so a thirteenth
 *    reason added there without a row here fails loudly (the repo's drift-test pattern,
 *    like operation-catalogue-spec-drift.test.ts).
 */
describe('dispatch readiness: every member of the dispatch-gating warning set withholds dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps queued mockResolvedValueOnce values; reset so each test's KB queue is its own.
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('the matrix covers exactly the reasons in DISPATCH_GATING_WARNING_REASONS (parsed from the source)', () => {
    expect(SCENARIOS.map((scenario) => scenario.reason).sort()).toEqual(gatingReasonsInSource().sort());
  });

  test('negative control: with no gating warning the same harness answers dispatch.ready true with a confirmation token', async () => {
    const body = await resolve(aiJson(), { kbConfig: SURGICAL_CONFIG_WITH_ACCESS_TECH });

    expect(body.resolved).toBe(true);
    expect(body.dispatch.ready).toBe(true);
    expect(typeof body.dispatch.confirmationToken).toBe('string');
  });

  test.each(SCENARIOS)('$reason, the only gating warning, gives dispatch.ready false and no confirmation token', async ({ reason, intent, ai, alsoGating }) => {
    const body = await resolve(aiJson(ai), { intent, kbConfig: SURGICAL_CONFIG_WITH_ACCESS_TECH });
    const gating = gatingReasonsInSource();
    const gatingOnResponse = (body.warnings ?? []).map((w: { reason: string }) => w.reason).filter((r: string) => gating.includes(r));

    expect(body.resolved).toBe(true);
    // The readiness claim first, so a reason that stopped gating fails here on the outcome itself...
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.confirmationToken).toBeUndefined();
    // ...then that this reason is the only gate on the response, so the row really probes its membership.
    expect(gatingOnResponse).toEqual([...(alsoGating ?? []), reason]);
    if (alsoGating) {
      // The reason cannot occur alone, so the verdict proves it is a hold in its own right: withheld, and not overridable
      // although every hold beside it is.
      expect(verdictDecision(body.dispatch.verdict)).toMatchObject({ ready: false, withheld: [...alsoGating, reason].sort(), noOverride: [reason] });
    }
  });
});

/**
 * ONE RULE FOR THE TEXT AND THE CHECK (OpenSpec change sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2,
 * design D3; spec dispatch-confirmation-gate, "One rule decides whether a hold's text offers override and whether
 * dispatchIntent accepts it").
 *
 * Every row of the matrix above, plus OPERATION_DIVERGENCE against no deterministic operation, is resolved through the real
 * handler and then posted to the real dispatchIntent with override:true and no token. The warning offers override:true
 * exactly when dispatchIntent accepts it (needs_confirmation with a bootstrap token); otherwise dispatchIntent refuses with
 * OVERRIDE_NOT_ALLOWED and names the hold. Nothing is sent either way (no token). If a row fails, the warning's text and the
 * override check have drifted apart: a caller is told to use override:true and is refused, or the reverse.
 */
describe('one rule: a gating warning offers override:true exactly when dispatchIntent accepts it', () => {
  const OFFERS_OVERRIDE_TEXT = 'use override:true to dispatch';
  const ROWS = [
    ...SCENARIOS.map((scenario) => ({ ...scenario, label: scenario.reason })),
    // No verb: the deterministic path classifies 'unknown', so only the AI named an operation, and a human can confirm it.
    { reason: 'OPERATION_DIVERGENCE', label: 'OPERATION_DIVERGENCE (no deterministic operation)', intent: 'surgical slice in Sydney', ai: {} },
  ];
  const EXPECTED_OFFERS: Record<string, boolean> = {
    OPERATION_DIVERGENCE: false,
    'OPERATION_DIVERGENCE (no deterministic operation)': true,
    LOCATION_DIVERGENCE: true,
    PREFERENCE_DIVERGENCE: true,
    TARGETS_DIVERGENCE: true,
    CONSTRAINTS_DIVERGENCE: true,
    LOCATION_NOT_GROUNDED: true,
    DOMAIN_AMBIGUITY_DIVERGENCE: true,
    AI_ONLY_UNCORROBORATED: false,
    // The deterministic path resolved a concrete, different specification: an override would dispatch the AI's (design D2).
    VERIFICATION_CONTRADICTED: false,
    // The body dispatchIntent would send does not carry the specification the result returns (issue #388).
    REQUEST_BODY_INCONSISTENT: false,
    // The specification the result returns is no single catalogue row, where the deterministic path has none (issue #407).
    SPEC_NOT_IN_CATALOGUE: false,
    // The service type the result returns is not one of the domain of the catalogue row it names, where the deterministic path
    // has no specification (issue #430).
    SPEC_SERVICE_TYPE_DOMAIN_MISMATCH: false,
  };
  // Issue #377: a refused override closes with the same re-send instruction as the hold's own warning. Pinned as literals.
  const RESEND_OPERATION = 'Re-send the request with an explicit operation and, for an existing resource, its id.';
  const EXPECTED_RESEND: Record<string, string> = {
    OPERATION_DIVERGENCE: RESEND_OPERATION,
    AI_ONLY_UNCORROBORATED: RESEND_OPERATION,
    VERIFICATION_CONTRADICTED: 'Re-send the request naming the specification and service type you want.',
    REQUEST_BODY_INCONSISTENT: 'Re-send the request naming the specification and service type you want.',
    SPEC_NOT_IN_CATALOGUE: 'Re-send the request naming the specification and service type you want.',
    SPEC_SERVICE_TYPE_DOMAIN_MISMATCH: 'Re-send the request naming the specification and service type you want.',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchKnowledgeBase.mockReset();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    // dispatchIntent refuses a service with no base URL before any token is built (issue #328); the override check this table
    // pins runs before that, but an accepted override needs the URL to reach its needs_confirmation answer.
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('every row has an expectation, and the table names both answers', () => {
    expect(ROWS.map((row) => row.label).sort()).toEqual(Object.keys(EXPECTED_OFFERS).sort());
    expect(new Set(Object.values(EXPECTED_OFFERS))).toEqual(new Set([true, false]));
    // Every row that refuses an override has its re-send instruction (issue #377).
    const refusing = Object.entries(EXPECTED_OFFERS).filter(([, offers]) => !offers).map(([label]) => label);
    expect(refusing.sort()).toEqual(Object.keys(EXPECTED_RESEND).sort());
  });

  test.each(ROWS)('$label', async ({ reason, label, intent, ai }) => {
    const body = await resolve(aiJson(ai), { intent, kbConfig: SURGICAL_CONFIG_WITH_ACCESS_TECH });
    const warning = (body.warnings ?? []).find((w: { reason: string }) => w.reason === reason);
    expect(warning).toBeDefined();
    expect(body.dispatch.ready).toBe(false);
    expect(body.dispatch.verdict).toEqual(expect.any(String));

    const offers = warning.message.includes(OFFERS_OVERRIDE_TEXT);
    const dispatched = await handleDispatchIntentTool(null, mockLogger, { resolveResult: body, override: true });

    expect(offers).toBe(EXPECTED_OFFERS[label]);
    if (offers) {
      expect(dispatched).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.any(String) });
    } else {
      expect(dispatched).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(dispatched.error?.message).toContain(reason);
      expect(dispatched.confirmationToken).toBeUndefined();
      // Issue #377: the warning and the refusal give the same re-send instruction, the one for this hold, and the refusal
      // gives no other. (A row's result can carry structural holds beside its warning; each of those shares the operation
      // instruction, so it is still named once.)
      const resend = EXPECTED_RESEND[label];
      expect(warning.message.endsWith(` Dispatch is withheld. ${resend}`)).toBe(true);
      expect(dispatched.error?.message.split('which an override cannot lift. ')[1]).toBe(resend);
    }
  });
});

