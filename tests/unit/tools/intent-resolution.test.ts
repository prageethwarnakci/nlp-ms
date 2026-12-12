import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';

// ── Mock KB search module ───────────────────────────────────────────────
// vi.hoisted ensures the mock fn is created before vi.mock factory runs

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

// ── Import source under test (after mocks) ──────────────────────────────

import { intentRegexResolution, handleResolveIntentTool, IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

// ── Mock Logger ─────────────────────────────────────────────────────────

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// ── Canned KB content: surgical-slice domain ────────────────────────────

const SURGICAL_CONFIG_CONTENT = [
  '# Surgical Network Slice Intent Resolution Configuration',
  '',
  '## Service Types',
  '',
  '```json',
  '{',
  '  "serviceTypes": {',
  '    "surgical slice, hospital connectivity, surgical network slice, network slice for surgery": "surgical-connectivity",',
  '    "hospital surgical, medical network, surgical network": "surgical-connectivity"',
  '  }',
  '}',
  '```',
  '',
  '## Locations & Sites',
  '',
  '```json',
  '{',
  '  "locations": {',
  '    "sydney": "AU-NSW-SYD-HOSP-001",',
  '    "sydney metro": "AU-NSW-SYD-REG-001",',
  '    "sydney hospital": "AU-NSW-SYD-HOSP-001",',
  '    "sydney data center": "AU-NSW-SYD-DC-001",',
  '    "brisbane": "AU-QLD-BNE-HOSP-001",',
  '    "brisbane hospital": "AU-QLD-BNE-HOSP-001",',
  '    "melbourne": "AU-VIC-MEL-HOSP-001",',
  '    "perth": "AU-WA-PER-REG-001"',
  '  }',
  '}',
  '```',
  '',
  '## Resolution Defaults',
  '',
  '```json',
  '{',
  '  "defaults": {',
  '    "serviceType": "surgical-connectivity",',
  '    "priority": "critical",',
  '    "serviceClass": "critical-gold",',
  '    "maxLatencyMs": 10,',
  '    "minAvailabilityPercent": 99.99,',
  '    "maxJitterMs": 2,',
  '    "maxPacketLossPercent": 0.01,',
  '    "redundancyRequired": true,',
  '    "locationType": "hospital",',
  '    "geographicScope": "campus"',
  '  }',
  '}',
  '```',
  '',
  '## Field Patterns',
  '',
  '- **Availability**: "99.99% availability", "five nines", "four nines", "99.999%"',
  '- **Latency**: "20 ms latency", "below 20ms", "ultra-low latency"',
  '- **Service Type**: "surgical", "surgical slice", "medical network"',
  '- **Priority**: "critical", "emergency", "high"',
  '- **Redundancy**: "redundant", "backup path", "HA", "fault tolerance"',
  '- **Technology**: "5G", "fibre", "fiber"',
  '',
  '## Access Technology Aliases',
  '',
  // Must match examples/knowledgebase/im/baseline/nlp-kb/surgical-slice/resolution-config.md
  // — parseAccessTechAliasesFromKB() requires this exact "preferredAccessTechnology"
  // JSON block for extractAccessTechnology() to populate context.preferences.
  '```json',
  '{',
  '  "preferredAccessTechnology": {',
  '    "5G": ["5g"],',
  '    "fibre": ["fibre", "fiber", "wired", "wired connection", "cable", "cabled", "fixed connection", "fixed link", "fixed line", "constant link", "hard link", "fix connection", "fix link", "fix line"],',
  '    "private-wireless": ["dedicated", "dedicated link", "private wireless", "private-wireless", "private network"]',
  '  }',
  '}',
  '```',
].join('\n');

const SURGICAL_SPEC_CONTENT = [
  '# Surgical Network Slice Intent Specification Catalogue',
  '',
  '| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |',
  '|---|---|---|---|---|',
  '| surgical slice, hospital connectivity, surgical network slice, hospital surgical | `ispec-hss-001` | `hospital-surgical-slice-spec` | `https://mycsp.com.au/tio/hospital-surgical-slice/v1.0` | `1.20` |',
].join('\n');

const SURGICAL_KB_CHUNKS = [
  {
    id: 'surg-config-0',
    content: SURGICAL_CONFIG_CONTENT,
    score: 0.9,
    matchType: 'semantic',
    uri: 'https://x/surgical-slice/resolution-config.md',
    metadata: {} as Record<string, unknown>,
    chunkIndex: 0,
    totalChunks: 2,
  },
  {
    id: 'surg-spec-0',
    content: SURGICAL_SPEC_CONTENT,
    score: 0.9,
    matchType: 'semantic',
    uri: 'https://x/surgical-slice/spec-identity-catalogue.md',
    metadata: {} as Record<string, unknown>,
    chunkIndex: 0,
    totalChunks: 1,
  },
];

// ── Base mock KB result ─────────────────────────────────────────────────

const KB_RESULT = { success: true, chunks: SURGICAL_KB_CHUNKS, totalMatches: 2 };
const EMPTY_KB_RESULT = { success: true, chunks: [], totalMatches: 0 };

// ── Tests ───────────────────────────────────────────────────────────────

describe('IntentResolution - intentRegexResolution full output validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Sydney surgical slice — all required attributes populated
  // ──────────────────────────────────────────────────────────────────────

  test('should populate all required attributes for surgical slice in Sydney', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney',
      true,
      mockLogger,
      'test-syd-full',
    );

    expect(result.resolved).toBe(true);
    expect(result.refinementNeeded).toBeUndefined();
    expect(result.guidance).toBeUndefined();
    expect(result.errors).toBeUndefined();
    expect(result.draftDetectedInNLP).toBeUndefined();

    // ── Confidence ────────────────────────────────────────────────────
    expect(result.confidence).toBe(1.0);
    expect(result.entityConfidence).toEqual({
      location: 1.0,
      serviceType: 1.0,
      spec: 1.0,
      locationStatus: 'grounded',
    });

    // ── requestBody ───────────────────────────────────────────────────
    expect(result.requestBody).toBeDefined();

    // name = `${displayLocation} ${serviceType} Intent`
    // displayLocation: longest alias for AU-NSW-SYD-HOSP-001 = "Sydney hospital"
    // serviceType: "surgical-connectivity"
    expect(result.requestBody!.name).toBe('Sydney hospital surgical-connectivity Intent');

    // humanExpression — verbatim echo
    expect(result.requestBody!.humanExpression).toBe('create surgical slice in Sydney');

    // submit
    expect(result.requestBody!.submit).toBe(true);

    // intentSpecification
    const spec = result.requestBody!.intentSpecification as Record<string, unknown>;
    expect(spec).toBeDefined();
    expect(spec.id).toBe('ispec-hss-001');
    expect(spec.specKey).toBe('hospital-surgical-slice-spec');

    // expression
    const expr = result.requestBody!.expression as Record<string, unknown>;
    expect(expr).toBeDefined();
    expect(expr['@type']).toBe('JsonLdExpression');
    expect(expr['@baseType']).toBe('Expression');
    expect(expr.iri).toBe('https://mycsp.com.au/tio/hospital-surgical-slice/v1.0');
    expect(expr.expressionValue).toBeDefined();

    const exprVal = expr.expressionValue as Record<string, unknown>;
    const ctx = exprVal.context as Record<string, unknown>;
    expect(ctx).toBeDefined();

    // targets
    const targets = ctx.targets as Record<string, number>;
    expect(targets).toBeDefined();
    expect(targets.maxLatencyMs).toBe(10);
    expect(targets.minAvailabilityPercent).toBe(99.99);
    expect(targets.maxJitterMs).toBe(2);
    expect(targets.maxPacketLossPercent).toBe(0.01);

    // constraints.location
    const constraints = ctx.constraints as Record<string, unknown>;
    expect(constraints).toBeDefined();
    const location = constraints.location as Record<string, string>;
    expect(location).toBeDefined();
    expect(location.locationId).toBe('AU-NSW-SYD-HOSP-001');
    expect(location.locationType).toBe('hospital');
    expect(location.geographicScope).toBe('campus');

    // constraints.serviceType / serviceClass / priority / redundancyRequired
    expect(constraints.serviceType).toBe('surgical-connectivity');
    expect(constraints.serviceClass).toBe('critical-gold');
    expect(constraints.priority).toBe('critical');
    expect(constraints.redundancyRequired).toBe(true);

    // preferences — should NOT be present when no access tech in NLP
    expect(ctx.preferences).toBeUndefined();

    // top-level priority
    expect(result.requestBody!.priority).toBe('critical');

    // @type / @baseType
    expect(result.requestBody!['@type']).toBe('Intent');
    expect(result.requestBody!['@baseType']).toBe('Entity');

    // ── specification ─────────────────────────────────────────────────
    expect(result.specification).toBeDefined();
    expect(result.specification!.specId).toBe('ispec-hss-001');
    expect(result.specification!.specKey).toBe('hospital-surgical-slice-spec');
    expect(result.specification!.expressionIri).toBe('https://mycsp.com.au/tio/hospital-surgical-slice/v1.0');
    expect(result.specification!.activeVersion).toBe('1.20');

    // ── constraints ───────────────────────────────────────────────────
    expect(result.constraints).toBeDefined();
    expect(result.constraints!.locationId).toBe('AU-NSW-SYD-HOSP-001');
    expect(result.constraints!.serviceType).toBe('surgical-connectivity');
    expect(result.constraints!.serviceClass).toBe('critical-gold');
    expect(result.constraints!.priority).toBe('critical');
    expect(result.constraints!.redundancyRequired).toBe(true);

    // ── targets ───────────────────────────────────────────────────────
    expect(result.targets).toBeDefined();
    expect(result.targets!.maxLatencyMs).toBe(10);
    expect(result.targets!.minAvailabilityPercent).toBe(99.99);
    expect(result.targets!.maxJitterMs).toBe(2);
    expect(result.targets!.maxPacketLossPercent).toBe(0.01);

    // No warnings when resolution is clean
    expect(result.warnings).toBeUndefined();

    // KB search was called 4 times (config + spec + serviceTypes + location)
    expect(mockSearchKnowledgeBase).toHaveBeenCalledTimes(4);
  });

  // ──────────────────────────────────────────────────────────────────────
  //  NLP overrides (latency, availability, priority, redundancy, 5G)
  // ──────────────────────────────────────────────────────────────────────

  test('should override defaults with NL-specified latency, availability, 5G, and redundancy', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with 5ms latency and 99.999% availability and 5G',
      true,
      mockLogger,
      'test-override',
    );

    expect(result.resolved).toBe(true);

    // Targets overridden by NLP
    expect(result.targets!.maxLatencyMs).toBe(5);
    expect(result.targets!.minAvailabilityPercent).toBe(99.999);

    // Jitter and packet loss still from defaults (not overridden)
    expect(result.targets!.maxJitterMs).toBe(2);
    expect(result.targets!.maxPacketLossPercent).toBe(0.01);

    // Preference added (5G detected)
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('5G');

    // Everything else from defaults
    expect(result.constraints!.priority).toBe('critical');
    expect(result.constraints!.serviceClass).toBe('critical-gold');
    expect(result.constraints!.redundancyRequired).toBe(true);
  });

  test('should detect emergency priority and availability from NLP', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'emergency surgical slice in Sydney with four nines',
      true,
      mockLogger,
      'test-emergency',
    );

    expect(result.resolved).toBe(true);
    expect(result.constraints!.priority).toBe('emergency');
    expect(result.targets!.minAvailabilityPercent).toBe(99.99);
  });

  test('should set redundant:true when HA mentioned in NLP', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'surgical slice in Sydney high availability',
      true,
      mockLogger,
      'test-ha',
    );

    expect(result.resolved).toBe(true);
    expect(result.constraints!.redundancyRequired).toBe(true);
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Unknown location — flows through at 0.85
  // ──────────────────────────────────────────────────────────────────────

  test('should flow through unknown location at 0.85 confidence', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in UnknownCity',
      true,
      mockLogger,
      'test-unknown-loc',
    );

    expect(result.resolved).toBe(true);
    expect(result.entityConfidence!.location).toBe(0.85);
    expect(result.confidence).toBe(0.85);
    expect(result.constraints!.locationId).toBe('UnknownCity');
    expect(result.errors).toBeUndefined();
  });

  // ──────────────────────────────────────────────────────────────────────
  //  No location — should error with LOCATION_NOT_PROVIDED
  // ──────────────────────────────────────────────────────────────────────

  test('should return LOCATION_NOT_PROVIDED when no location in intent', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice',
      true,
      mockLogger,
      'test-no-loc',
    );

    expect(result.resolved).toBe(false);
    // Reproduces a live bug found via manual testing: this VALIDATION_FAILED
    // return omitted refinementNeeded (unlike buildRefinementResult's other
    // failure paths), so a merge-preference fix for infra-noise AI failures
    // could surface this response to the client missing the flag callers
    // rely on to know "please try again with more info."
    expect(result.refinementNeeded).toBe(true);
    expect(result.errors).toBeDefined();
    expect(result.errors![0]).toMatchObject({
      code: 'VALIDATION_FAILED',
      reason: 'LOCATION_NOT_PROVIDED',
      httpStatus: 422,
    });
    expect(result.errors![0].message).toContain('location');
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Draft detection
  // ──────────────────────────────────────────────────────────────────────

  test('infers submit=false from an NLP draft keyword when submit is omitted', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    // submit omitted (undefined) → inferred from NLP
    const result = await intentRegexResolution(
      'save as draft: surgical slice in Sydney',
      undefined,
      mockLogger,
      'test-draft',
    );

    expect(result.resolved).toBe(true);
    expect(result.draftDetectedInNLP).toBe(true);
    expect(result.requestBody!.submit).toBe(false);
    expect(result.warnings?.some((w) => w.reason === 'NL_DRAFT_OVERRIDDEN')).toBeFalsy();
  });

  test('explicit submit:true overrides an NLP draft and emits SUBMIT_OVERRIDE', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'save as draft: surgical slice in Sydney',
      true, // explicit override beats the NLP draft keyword
      mockLogger,
      'test-draft-override',
    );

    expect(result.resolved).toBe(true);
    expect(result.requestBody!.submit).toBe(true);          // override wins
    expect(result.draftDetectedInNLP).toBe(true);            // NLP signal still reported
    expect(result.warnings?.some((w) => w.reason === 'NL_DRAFT_OVERRIDDEN')).toBe(true);
  });

  // PRD #51: "save as draft" is an explicit create-as-draft signal, not a
  // bare noun-phrase — the operation is genuinely 'defined' (createIntent),
  // never 'unknown'. Per the IC-MS spec (§2.7/4.3), Draft is a lifecycleStatus
  // produced by createIntent with submit:false, not a rival operation the
  // classifier could confuse createIntent with — so there's no ambiguity here
  // for PRD #51's undetermined-operation fallback to catch. The tests above
  // cover draft *detection* (submit inference); this locks in operation
  // *classification* staying defined for the same phrase.
  test('"save as draft" is operation.reason "defined" (createIntent), never undetermined', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'save as draft: surgical slice in Sydney',
      undefined,
      mockLogger,
      'test-draft-operation-defined',
    );

    expect(result.operation?.operation).toBe('createIntent');
    expect(result.operation?.reason).toBe('defined');
  });

  test('should set submit:false but not draftDetectedInNLP when submit param is false', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney',
      false,
      mockLogger,
      'test-submit-false',
    );

    expect(result.resolved).toBe(true);
    expect(result.draftDetectedInNLP).toBeUndefined();
    expect(result.requestBody!.submit).toBe(false);
  });

  test('should default submit to true when the submit param is omitted', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    // Call the tool handler WITHOUT a submit field. nlpMs=null forces the regex
    // path; with no submit and no NLP draft keyword, submit is inferred to true.
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Sydney' },
      null,
      mockLogger,
      'test-submit-default',
    );

    const result = JSON.parse(response.content[0].text) as IntentResolutionResult;
    expect(result.resolved).toBe(true);
    expect(result.draftDetectedInNLP).toBeUndefined();
    expect(result.requestBody!.submit).toBe(true);
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Short intent — refinement needed
  // ──────────────────────────────────────────────────────────────────────

  test('should return refinementNeeded for intent shorter than 5 chars', async () => {
    const result = await intentRegexResolution(
      'hi',
      true,
      mockLogger,
      'test-short',
    );

    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
    expect(result.guidance).toBeTruthy();
    // KB should NOT be called for short intents
    expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
  });

  test('should return refinementNeeded for missing/undefined intent', async () => {
    const result = await intentRegexResolution(
      undefined as unknown as string,
      true,
      mockLogger,
      'test-missing-intent',
    );

    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
    expect(result.guidance).toContain('intent');
    expect(result.guidance).toContain('required');
    // KB should NOT be called for missing intent
    expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
  });

  // ──────────────────────────────────────────────────────────────────────
  //  KB unavailable — KB_UNAVAILABLE error
  // ──────────────────────────────────────────────────────────────────────

  test('should return KB_UNAVAILABLE when KB returns no results', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(EMPTY_KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney',
      true,
      mockLogger,
      'test-kb-empty',
    );

    expect(result.resolved).toBe(false);
    expect(result.errors).toBeDefined();
    expect(result.errors![0]).toMatchObject({
      code: 'VALIDATION_FAILED',
      reason: 'KB_UNAVAILABLE',
      httpStatus: 503,
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Spec not found — SPEC_NOT_FOUND error
  // ──────────────────────────────────────────────────────────────────────

  test('should return SPEC_NOT_FOUND when KB has no spec catalogue', async () => {
    // KB only has config, no spec catalogue — no specs available to match
    const configOnlyChunks = [
      {
        id: 'surg-config-only',
        content: SURGICAL_CONFIG_CONTENT,
        score: 0.9,
        matchType: 'semantic',
        uri: 'https://x/surgical-slice/resolution-config.md',
        metadata: {} as Record<string, unknown>,
        chunkIndex: 0,
        totalChunks: 1,
      },
    ];
    mockSearchKnowledgeBase.mockResolvedValue({ success: true, chunks: configOnlyChunks, totalMatches: 1 });

    const result = await intentRegexResolution(
      'create surgical slice in Sydney',
      true,
      mockLogger,
      'test-no-spec',
    );

    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
    expect(result.errors).toBeDefined();
    expect(result.errors![0]).toMatchObject({
      code: 'VALIDATION_FAILED',
      reason: 'SPEC_NOT_FOUND',
      httpStatus: 422,
    });
  });


  // ──────────────────────────────────────────────────────────────────────
  //  Defaults when nothing overridden
  // ──────────────────────────────────────────────────────────────────────

  test('should use all config defaults when NLP has no explicit overrides', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'provision surgical slice in Brisbane hospital',
      true,
      mockLogger,
      'test-defaults',
    );

    expect(result.resolved).toBe(true);
    // All from defaults
    expect(result.constraints!.serviceClass).toBe('critical-gold');
    expect(result.constraints!.priority).toBe('critical');
    expect(result.constraints!.redundancyRequired).toBe(true);
    expect(result.targets!.maxLatencyMs).toBe(10);
    expect(result.targets!.minAvailabilityPercent).toBe(99.99);
    expect(result.targets!.maxJitterMs).toBe(2);
    expect(result.targets!.maxPacketLossPercent).toBe(0.01);
    // Location from KB alias
    expect(result.constraints!.locationId).toBe('AU-QLD-BNE-HOSP-001');
  });

  // ──────────────────────────────────────────────────────────────────────
  //  5G preference extraction
  // ──────────────────────────────────────────────────────────────────────

  test('should extract fibre preference from NLP', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with fibre',
      true,
      mockLogger,
      'test-fibre',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  // preferredAccessTechnology is a strict downstream enum (ID-MS spec:
  // 5G | fibre | private-wireless, additionalProperties: false) — "dedicated"
  // and "private wireless" phrasing must normalize to the valid enum value
  // "private-wireless", not be emitted verbatim (which would fail downstream
  // schema validation) or silently dropped.
  // "wired" is unambiguous for this domain's enum (5G | fibre | private-wireless
  // — of the three, only fibre is a wired technology), so it should normalize
  // to fibre rather than being omitted as unrecognized.
  test('should normalize "wired" to the fibre enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with wired connction',
      true,
      mockLogger,
      'test-wired',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  test('should normalize "dedicated" to the private-wireless enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with a dedicated connection',
      true,
      mockLogger,
      'test-dedicated',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('private-wireless');
  });

  test('should normalize "private wireless" to the private-wireless enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney over private wireless',
      true,
      mockLogger,
      'test-private-wireless',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('private-wireless');
  });

  // "fixed" (bare, or "fixed link"/"fixed connection"/"fixed line") is a
  // wired-line technology and normalizes to fibre — but "fixed wireless" is
  // a genuinely different (radio-based) technology with no matching enum
  // value in this domain, so it must stay excluded from the same pattern
  // rather than being swept up by a bare "fixed" match.
  test('should normalize "fixed link" to the fibre enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with a fixed link',
      true,
      mockLogger,
      'test-fixed-link',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  test('should NOT normalize "fixed wireless" to fibre (different technology, no matching enum value)', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney over fixed wireless',
      true,
      mockLogger,
      'test-fixed-wireless',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeUndefined();
  });

  test('should normalize "constant link" to the fibre enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with a constant link',
      true,
      mockLogger,
      'test-constant-link',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  test('should normalize "hard link" to the fibre enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with a hard link',
      true,
      mockLogger,
      'test-hard-link',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  // Bare "static"/"constant" are deliberately NOT recognized — they commonly
  // describe unrelated networking concepts (static IP, constant bitrate),
  // not an access-technology choice, so a bare match would risk silently
  // substituting the wrong technology rather than safely omitting.
  test('should NOT normalize bare "static" or "constant" (too ambiguous with unrelated networking concepts)', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const staticResult = await intentRegexResolution(
      'create surgical slice in Sydney with a static IP',
      true,
      mockLogger,
      'test-static-bare',
    );
    const staticCtx = (staticResult.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    expect((staticCtx.context as Record<string, unknown>).preferences).toBeUndefined();

    const constantResult = await intentRegexResolution(
      'create surgical slice in Sydney with constant bitrate',
      true,
      mockLogger,
      'test-constant-bare',
    );
    const constantCtx = (constantResult.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    expect((constantCtx.context as Record<string, unknown>).preferences).toBeUndefined();
  });

  // "fix" (missing the "-ed" suffix — a common typo, e.g. "prefered fix
  // connection") is only recognized when followed by an explicit noun
  // (connection/link/line), mirroring the same specific-phrase-only
  // treatment as "constant link"/"hard link" above. Bare "fix" stays
  // excluded — it's far more commonly a verb ("fix this bug") than a
  // technology reference.
  test('should normalize "fix connection" (typo for "fixed connection") to the fibre enum value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney Hospital, prefered fix connection',
      true,
      mockLogger,
      'test-fix-connection-typo',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeDefined();
    expect((context.preferences as Record<string, unknown>).preferredAccessTechnology).toBe('fibre');
  });

  test('should NOT normalize bare "fix" without a following noun (too ambiguous — commonly a verb)', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney, please fix the latency issue',
      true,
      mockLogger,
      'test-fix-bare',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeUndefined();
  });

  // Live testing found the naive word-matching rules above pick up the
  // literal "wired" substring in "wireless than wired" and wrongly return
  // "fibre" — the exact opposite of the stated preference — since the rules
  // only check presence, not comparative structure. The deterministic regex
  // path must not fall into the same trap; omitting is safe, "fibre" is not.
  // Also tolerates the common "wireles" (single-s) typo.
  test('should NOT normalize "wireless than wired" to fibre (comparative structure explicitly rejects wired)', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney Hospital, prefered wireles than wired',
      true,
      mockLogger,
      'test-wireless-over-wired',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeUndefined();
  });

  test('should omit preferences for an unrecognized technology phrase (not emit an invalid enum value)', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slice in Sydney with a satellite link',
      true,
      mockLogger,
      'test-unrecognized-tech',
    );

    expect(result.resolved).toBe(true);
    const ctx = (result.requestBody!.expression as Record<string, unknown>).expressionValue as Record<string, unknown>;
    const context = ctx.context as Record<string, unknown>;
    expect(context.preferences).toBeUndefined();
  });

  // ──────────────────────────────────────────────────────────────────────
  //  Missing/invalid `intent` field guidance
  // ──────────────────────────────────────────────────────────────────────

  test('should return refinement guidance using backticks (not escaped quotes) when intent is missing', async () => {
    const result = await intentRegexResolution(
      undefined as unknown as string,
      true,
      mockLogger,
      'test-missing-intent',
    );

    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
    expect(result.guidance).toBe('The `intent` field is required and must be a non-empty string.');
    expect(result.guidance).not.toContain('\\"');
  });

  test('should return the same missing-intent guidance when intent is an empty string', async () => {
    const result = await intentRegexResolution(
      '',
      true,
      mockLogger,
      'test-empty-intent',
    );

    expect(result.resolved).toBe(false);
    expect(result.guidance).toBe('The `intent` field is required and must be a non-empty string.');
  });
});

// Guards against the fixture silently losing its preferredAccessTechnology
// block again — that gap previously made every access-technology test in
// this file pass for the wrong reason (accessTechAliases always empty).
describe('Fixture Completeness', () => {
  test('SURGICAL_CONFIG_CONTENT includes the preferredAccessTechnology aliases block', () => {
    expect(SURGICAL_CONFIG_CONTENT).toContain('"preferredAccessTechnology"');
    expect(SURGICAL_CONFIG_CONTENT).toContain('constant link');
    expect(SURGICAL_CONFIG_CONTENT).toContain('hard link');
    expect(SURGICAL_CONFIG_CONTENT).toContain('fix connection');
  });
});
