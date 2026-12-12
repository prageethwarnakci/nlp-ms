import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { mergeAIandRegexResults, validateAIResolvedResult, parseAIResponse, verificationContradictionWarnings } from '../../../src/tools/intent-resolution.js';
import type { IntentResolutionResult, IntentCandidate } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// Build a resolved result with the fields the merge logic compares on.
function resolved(overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 1.0,
    // locationStatus defaults to 'grounded' — a realistic successful regex
    // resolution always sets it (see PRD #64's grounding gate); tests that
    // specifically exercise unverified/ungrounded scenarios override this.
    entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
    specification: { specId: 'ispec-hss-001', specKey: 'k', expressionIri: 'iri' },
    constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    ...overrides,
  };
}

const failed = (reason = 'SPEC_NOT_FOUND'): IntentResolutionResult => ({
  resolved: false,
  errors: [{ code: 'VALIDATION_FAILED', reason, message: 'x', httpStatus: 422 }],
});

// Domain-scoped preferredAccessTechnology alias maps, mirroring exactly
// what each domain's own resolution-config.md declares in the KB (see
// examples/knowledgebase/im/baseline/nlp-kb/*/resolution-config.md). These
// stand in for DomainResolutionContext.accessTechAliases, the 5th
// (optional) parameter mergeAIandRegexResults now takes.
const SURGICAL_ACCESS_TECH_ALIASES: Record<string, string> = {
  '5g': '5G',
  fibre: 'fibre', fiber: 'fibre', wired: 'fibre', 'wired connection': 'fibre',
  cable: 'fibre', cabled: 'fibre',
  'fixed connection': 'fibre', 'fixed link': 'fibre', 'fixed line': 'fibre',
  'constant link': 'fibre', 'hard link': 'fibre',
  'fix connection': 'fibre', 'fix link': 'fibre', 'fix line': 'fibre',
  dedicated: 'private-wireless', 'dedicated link': 'private-wireless',
  'private wireless': 'private-wireless', 'private-wireless': 'private-wireless',
  'private network': 'private-wireless',
};
const LOAD_BALANCER_ACCESS_TECH_ALIASES: Record<string, string> = {
  '5g': '5G', wireless: '5G', wireles: '5G',
  fibre: 'fibre', fiber: 'fibre',
  ethernet: 'ethernet', wired: 'ethernet',
};
const RAN_ENERGY_ACCESS_TECH_ALIASES: Record<string, string> = {
  '5g': '5G', fibre: 'fibre', fiber: 'fibre',
};
const FIXED_CONNECTIVITY_ACCESS_TECH_ALIASES: Record<string, string> = {
  '5g fwa': '5G FWA', fttp: 'FTTP', ftth: 'FTTH',
  'fixed wireless': 'FWA', fwa: 'FWA', nbn: 'NBN',
  fibre: 'fibre', fiber: 'fibre',
};
const MOBILE_CONNECTIVITY_ACCESS_TECH_ALIASES: Record<string, string> = {
  '5g sa': '5G SA', '5g standalone': '5G SA', '5g': '5G', '4g': '4G',
  'lte-m': 'LTE-M', lte: 'LTE', 'nb-iot': 'NB-IoT', 'cat-m': 'Cat-M',
  esim: 'eSIM', 'multi-sim': 'multi-SIM',
};

// An ambiguous (multi-domain) refinement result.
const ambiguousResult = (
  candidates: IntentResolutionResult['candidates'] = [
    { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
    { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancer', confidence: 1.0 },
  ]
): IntentResolutionResult => ({
  resolved: false,
  refinementNeeded: true,
  ambiguous: true,
  candidates,
  guidance: 'Your intent matches multiple services. Please specify which one you need.',
});

// OpenSpec `rename-regex-wording-to-deterministic`: every warning message that
// names the non-AI path calls it "deterministic" (resolution by KB alias/spec
// matching), never "regex" -- an implementation detail that must not leak into
// the public response contract. Pins the exact text a caller receives for one
// warning, and independently guards the wording rule itself, so a template
// can't regress to "regex" even if its pinned text were edited to match.
// Message text only: warning codes/reasons, the audit-trail resolution_path
// values ('regex' / 'regex-fallback'), logger text and identifiers are
// intentionally unchanged.
function expectDeterministicWording(result: IntentResolutionResult, reason: string, exact: string): void {
  const message = result.warnings?.find((w) => w.reason === reason)?.message;
  expect(message).toBe(exact);
  expect(message).toMatch(/deterministic/i);
  expect(message).not.toMatch(/regex/i);
}

// OpenSpec `state-dispatch-withheld-in-gating-warnings` (design D1): every warning
// reason in DISPATCH_GATING_WARNING_REASONS (src/tools/intent-resolution.ts) ends with
// one shared closing sentence that says dispatch is withheld, names what to confirm
// (the "noun") and qualifies the override hint, because dispatchIntent refuses
// override:true for an unresolved or ambiguous operation (design D3). Spelled out here,
// not imported, so the test pins the wording independently of the source's helper.
function dispatchWithheld(noun: string): string {
  return ` Dispatch is withheld. Confirm the ${noun}, then use override:true to dispatch if the operation allows an override.`;
}

// OpenSpec `audit-accepted-dispatch-overrides` (issue #237 Phase 1, design D5): two holds no longer invite an
// override, because for them the override is the exposure and not the remedy: AI_ONLY_UNCORROBORATED, and
// OPERATION_DIVERGENCE when the deterministic path classified a concrete operation (neither absent nor 'unknown')
// that differs from AI's. They end with this sentence instead. It keeps "Dispatch is withheld", is true of a create
// (no id) and of a delete (an id), and does not mention override. Spelled out here, not imported, like the sentence above.
function dispatchWithheldResend(): string {
  return ' Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.';
}

// OpenSpec `hold-on-contradicted-verification` (issue #347, design D4): VERIFICATION_CONTRADICTED, a specification or service
// type the deterministic reading contradicts, ends with its own sentence. It is about the specification and service type, not
// an operation and an id, and like the re-send form it does not mention override. Spelled out here, not imported.
function dispatchWithheldVerification(): string {
  return ' Dispatch is withheld. Re-send the request naming the specification and service type you want.';
}

// OpenSpec `clarify-location-gate-warning-messages`: the LOCATION_NOT_GROUNDED
// message says what could not be verified ("deterministically"), that dispatch
// is withheld, and what to do next. It is raised for ANY resolved write whose
// location is not grounded -- AI-only, deterministic-only or both paths agreeing
// -- so it must never attribute the resolution to the AI (/\bAI\b/) any more
// than it may call the non-AI path "regex". Pins the full text plus both
// wording rules, so the text can't drift even if the pinned string were edited.
// Message text only: reason, code, httpStatus and gating are unchanged.
const SYD_HOSP_NOT_GROUNDED_MESSAGE =
  'Location "AU-NSW-SYD-HOSP-001" was resolved but could not be verified deterministically against knowledge base aliases. Dispatch is withheld. Confirm the location, then use override:true to dispatch if the operation allows an override.';
function expectUnverifiedLocationWording(result: IntentResolutionResult): void {
  const message = result.warnings?.find((w) => w.reason === 'LOCATION_NOT_GROUNDED')?.message;
  expect(message).toBe(SYD_HOSP_NOT_GROUNDED_MESSAGE);
  expect(message).toMatch(/deterministically/);
  expect(message).not.toMatch(/regex/i);
  expect(message).not.toMatch(/\bAI\b/);
}

describe('mergeAIandRegexResults', () => {
  test('returns regex result when AI result is null', () => {
    const regex = resolved();
    const merged = mergeAIandRegexResults(null, regex, mockLogger, 'r1');
    expect(merged).toBe(regex);
  });

  test('returns AI failure when both failed', () => {
    const ai = failed('SPEC_NOT_FOUND');
    const regex = failed('KB_UNAVAILABLE');
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2');
    expect(merged).toBe(ai);
  });

  // Reproduces a live bug found via manual testing: for a locationless intent
  // like "submit my existing draft", regex "fails" only because entity
  // resolution needs a location (LOCATION_NOT_PROVIDED) — but it still
  // independently classifies the operation deterministically (existingDraft
  // detection is pure regex, in operation-classifier.ts, and doesn't depend
  // on location/spec resolution succeeding). When the Copilot backend's AI
  // call also fails (e.g. a raw parse failure), its result carries no
  // `operation` at all. Before the fix, the "both failed" branch returned
  // AI's failure wholesale, silently discarding regex's already-computed
  // operation classification — which meant handleResolveIntentTool's M4
  // renegotiation gate (which reads gatedResult.operation.operation) never
  // fired, even though regex knew exactly what operation this was.
  test('carries regex operation classification through when both paths fail to resolve', () => {
    const ai = failed('PARSE_FAILURE');
    const regex: IntentResolutionResult = {
      ...failed('LOCATION_NOT_PROVIDED'),
      operation: { operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, service: 'ic-ms', confidence: 0.85 },
    };
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2b');

    expect(merged.resolved).toBe(false);
    expect(merged.operation?.operation).toBe('submitExistingDraft');
  });

  test('does not overwrite an operation AI already classified when both fail', () => {
    const ai: IntentResolutionResult = {
      ...failed('CONFIDENCE_TOO_LOW'),
      operation: { operation: 'deleteIntent', operationClass: 'destructive', inScope: false, service: 'ic-ms', confidence: 1.0 },
    };
    const regex: IntentResolutionResult = {
      ...failed('LOCATION_NOT_PROVIDED'),
      operation: { operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, service: 'ic-ms', confidence: 0.85 },
    };
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2c');

    expect(merged.operation?.operation).toBe('deleteIntent');
  });

  // Reproduces a live bug found via manual testing: for "create load balancer
  // with 99.99% availability" (no location text at all), regex deterministically
  // fails with the specific, actionable LOCATION_NOT_PROVIDED reason — that's
  // not a bug, it's the correct judgment about the intent. When the Copilot
  // backend's AI call separately fails for an unrelated infrastructure reason
  // (parse failure, or the new INCOMPLETE_AI_RESPONSE from
  // validateAIResolvedResult), AI's generic failure used to win outright,
  // masking regex's specific finding — the caller got neither a location
  // error nor refinementNeeded, just an opaque internal error.
  test('prefers regex\'s specific validation failure over an AI infrastructure-only failure', () => {
    const ai = failed('PARSE_FAILURE');
    const regex = failed('LOCATION_NOT_PROVIDED');
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2d');

    expect(merged).toBe(regex);
    expect(merged.errors?.[0]?.reason).toBe('LOCATION_NOT_PROVIDED');
  });

  test('does not override AI with regex when AI failure is a genuine semantic judgment, not infrastructure', () => {
    // CONFIDENCE_TOO_LOW is AI's own judgment about the intent, not
    // infrastructure noise — regex's failure shouldn't override it even
    // though both failed.
    const ai = failed('CONFIDENCE_TOO_LOW');
    const regex = failed('LOCATION_NOT_PROVIDED');
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2e');

    expect(merged).toBe(ai);
  });

  // OpenSpec fix-ai-typo-confidence-gate (ai-error-entry-shape spec, scenario
  // "The AI's failure reason is not replaced by the deterministic path's";
  // design review finding CR-002). The AI's CONFIDENCE_TOO_LOW is a genuine
  // semantic judgment, so when both paths fail the caller must see the AI's
  // complete, canonical entry -- not regex's unrelated SPEC_NOT_FOUND. The
  // regex failure below is shaped like the real one (intentRegexResolution's
  // SPEC_NOT_FOUND return sets refinementNeeded:true), which is exactly what
  // triggers the "AI omitted refinementNeeded -> backfill" branch; that branch
  // must backfill the flag without overwriting the AI's own error.
  test('both-failed: keeps the AI\'s canonical CONFIDENCE_TOO_LOW entry over regex\'s SPEC_NOT_FOUND and sets refinementNeeded', () => {
    const aiEntry = {
      code: 'VALIDATION_FAILED',
      reason: 'CONFIDENCE_TOO_LOW',
      message: 'Specification identity incomplete: only one of specId / IRI was found.',
      httpStatus: 422,
    };
    const ai: IntentResolutionResult = { resolved: false, errors: [aiEntry] };
    const regex: IntentResolutionResult = {
      resolved: false,
      refinementNeeded: true,
      guidance: 'No matching specification found.',
      errors: [{ code: 'VALIDATION_FAILED', reason: 'SPEC_NOT_FOUND', message: 'No active IntentSpecification could be found matching the requested service context.', httpStatus: 422 }],
    };
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2h');

    expect(merged.resolved).toBe(false);
    // The complete AI entry survives, and regex's reason is not mixed in.
    expect(merged.errors).toEqual([aiEntry]);
    expect(merged.errors?.some((e) => e.reason === 'SPEC_NOT_FOUND')).toBe(false);
    expect(merged.refinementNeeded).toBe(true);
  });

  // Reproduces a live intermittent test failure (intent-edge-cases-1.test.ts
  // "returns refinement for gibberish/nonsense intent"): the AI can return
  // valid, parseable JSON with resolved:false and even populate errors, but
  // omit refinementNeeded — a prompt-adherence gap (prompts/intent-resolution.md
  // instructs "If the intent is too ambiguous ... return refinementNeeded:
  // true", but LLM instruction-following isn't 100% reliable), not a
  // deliberate judgment call to leave it unset. Regex's refinementNeeded is
  // always deterministic (see intentRegexResolution's LOCATION_NOT_PROVIDED
  // path), so when it fires and AI's own result didn't set the flag, the
  // caller should still get actionable refinement guidance instead of a
  // bare, unhelpful failure. AI's own (potentially more specific) error is
  // backfilled with refinementNeeded rather than discarded — only a fully
  // empty AI errors array falls back to regex's.
  test('backfills refinementNeeded from regex when AI\'s failure result omitted it, keeping AI\'s own error reason', () => {
    const ai: IntentResolutionResult = {
      resolved: false,
      errors: [{ code: 'VALIDATION_FAILED', reason: 'AMBIGUOUS_JUDGMENT', message: 'x', httpStatus: 422 }],
      // No refinementNeeded set — the gap this test guards against.
    };
    const regex: IntentResolutionResult = {
      resolved: false,
      refinementNeeded: true,
      guidance: 'No location was provided.',
      errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'x', httpStatus: 422 }],
    };
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2f');

    expect(merged).toBe(ai);
    expect(merged.refinementNeeded).toBe(true);
    expect(merged.guidance).toBe('No location was provided.');
    // AI's own, more specific error reason is preserved, not overwritten.
    expect(merged.errors?.[0]?.reason).toBe('AMBIGUOUS_JUDGMENT');
  });

  test('backfills refinementNeeded AND errors from regex when AI\'s failure result had neither', () => {
    const ai: IntentResolutionResult = {
      resolved: false,
      // No refinementNeeded, no errors — a bare, uninformative AI failure.
    };
    const regex: IntentResolutionResult = {
      resolved: false,
      refinementNeeded: true,
      guidance: 'No location was provided.',
      errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'x', httpStatus: 422 }],
    };
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r2g');

    expect(merged).toBe(ai);
    expect(merged.refinementNeeded).toBe(true);
    expect(merged.guidance).toBe('No location was provided.');
    expect(merged.errors?.[0]?.reason).toBe('LOCATION_NOT_PROVIDED');
  });

  test('returns AI result when only AI succeeded', () => {
    const ai = resolved();
    const merged = mergeAIandRegexResults(ai, failed(), mockLogger, 'r3');
    expect(merged).toBe(ai);
    // The deterministic path failed entirely while AI resolved — caller should
    // know only one path actually succeeded, even though the merged result is
    // resolved:true.
    expect(merged.warnings?.[0]?.reason).toBe('DETERMINISTIC_PATH_FAILED');
    expect(merged.warnings?.[0]?.code).toBe('VALIDATION_WARNING');
    // failed() defaults to SPEC_NOT_FOUND — that reason is interpolated verbatim.
    expect(merged.warnings?.[0]?.message).toBe(
      'Deterministic resolution failed (SPEC_NOT_FOUND); this result is from the AI path only.',
    );
    // Hard rename: the old reason is not emitted (no alias, no dual emission).
    expect(merged.warnings?.some((w) => w.reason === 'REGEX_PATH_FAILED')).toBe(false);
  });

  test('does not emit DETERMINISTIC_PATH_FAILED when both AI and the deterministic path resolve', () => {
    const merged = mergeAIandRegexResults(resolved(), resolved(), mockLogger, 'r3b');
    expect(merged.resolved).toBe(true);
    expect(merged.warnings?.some((w) => w.reason === 'DETERMINISTIC_PATH_FAILED') ?? false).toBe(false);
    expect(merged.warnings?.some((w) => w.reason === 'REGEX_PATH_FAILED') ?? false).toBe(false);
  });

  test('returns regex result when only regex succeeded', () => {
    const regex = resolved();
    const merged = mergeAIandRegexResults(failed(), regex, mockLogger, 'r4');
    expect(merged).toBe(regex);
    // Symmetric case: AI failed entirely while regex resolved.
    expect(merged.warnings?.[0]?.reason).toBe('AI_PATH_FAILED');
    expect(merged.warnings?.[0]?.code).toBe('VALIDATION_WARNING');
    expectDeterministicWording(
      merged,
      'AI_PATH_FAILED',
      'AI resolution failed (SPEC_NOT_FOUND); this result is from the deterministic path only.',
    );
  });

  test('AI_PATH_FAILED warning does not clobber a pre-existing warning already on the regex result', () => {
    const regex = resolved({
      warnings: [{ code: 'KB_HYGIENE', reason: 'ALIAS_COLLISION', message: 'x', httpStatus: 200 }],
    });
    const merged = mergeAIandRegexResults(failed(), regex, mockLogger, 'r4b');

    expect(merged.warnings).toHaveLength(2);
    expect(merged.warnings?.some((w) => w.reason === 'ALIAS_COLLISION')).toBe(true);
    expect(merged.warnings?.some((w) => w.reason === 'AI_PATH_FAILED')).toBe(true);
  });

  // Regression guard: a clean, single-domain resolution must not carry a
  // `candidates` field — that field is a wire-contract signal meaning "this
  // request was ambiguous". An earlier fix briefly had regex attach its
  // internal domain-match candidate list to every resolved result (to make
  // it available for confidence reconciliation below), which leaked
  // `candidates` onto non-ambiguous responses and broke
  // "returns ambiguous:false and no candidates when single domain matches"
  // in tests/integration/tools/intent-edge-cases-1.test.ts.
  test('does not attach a candidates field when neither path is ambiguous', () => {
    const merged = mergeAIandRegexResults(resolved(), resolved(), mockLogger, 'r4b');
    expect(merged.ambiguous).toBeUndefined();
    expect(merged.candidates).toBeUndefined();
  });

  test('boosts confidence to 1.0 when both agree at high confidence', () => {
    const ai = resolved({ confidence: 0.97, entityConfidence: { location: 0.97, serviceType: 0.97, spec: 0.97 } });
    const regex = resolved({ confidence: 0.96 });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r5');

    expect(merged.confidence).toBe(1.0);
    // Only spec is boosted to 1.0; location/serviceType remain unchanged (regex doesn't verify semantics)
    expect(merged.entityConfidence?.spec).toBe(1.0);
    expect(merged.warnings).toBeUndefined();
  });

  // AI's specification/serviceType are never cross-checked against regex's
  // at all (no reconcileSpecFromRegex exists), so those two fields never
  // produce a warning regardless of divergence — only location,
  // preferredAccessTechnology, targets, and serviceClass/priority/
  // redundancyRequired are compared. Location IS compared here (AI:
  // 'AU-NSW-SYD-DC-001' vs regex's default 'AU-NSW-SYD-HOSP-001'), so this
  // now correctly produces a LOCATION_DIVERGENCE warning even though AI's
  // value is the one kept. serviceClass/priority/redundancyRequired are
  // deliberately kept identical to regex's default (only locationId/
  // serviceType/specification differ) so this test isolates exactly the one
  // divergence it's about, rather than incidentally also tripping
  // CONSTRAINTS_DIVERGENCE (covered separately in "constraints reconciliation").
  test('warns on location divergence but not on unchecked spec/serviceType divergence (operations agree)', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 },
      specification: { specId: 'ispec-lb-001', specKey: 'k', expressionIri: 'iri' },
      constraints: { locationId: 'AU-NSW-SYD-DC-001', serviceType: 'load-balancing', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    });
    const regex = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.6 },
    }); // Operations agree (both createIntent); location differs (AI's DC-001 vs regex's default HOSP-001)
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r6');

    // AI is returned (more flexible) — spec/serviceType divergence isn't checked at all.
    expect(merged.specification?.specId).toBe('ispec-lb-001');
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings?.[0]?.reason).toBe('LOCATION_DIVERGENCE');
  });

  test('does not boost when both agree but confidence is below 0.95', () => {
    const ai = resolved({ confidence: 0.85, entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 } });
    // regex must match AI's low location confidence too, or location
    // reconciliation (a separate concern) would treat regex as "better".
    const regex = resolved({ confidence: 0.85, entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r7');

    // Same entities but low confidence → returned as-is, not boosted to 1.0
    expect(merged.confidence).toBe(0.85);
    expect(merged.warnings).toBeUndefined();
  });

  // ── AI omitted operation entirely ──────────────────────────────────────
  // Reproduces a live bug found via manual testing: the single-shot AI JSON
  // response can resolve entities/spec/location fully (confidence 1.0) while
  // simply omitting the `operation` key — not a genuine disagreement with
  // regex, just an incomplete model output. operation-classifier-ai.ts's own
  // contract says AI failure should fall back to the deterministic
  // classifier silently; prior to the fix this instead fired a misleading
  // OPERATION_DIVERGENCE warning and kept AI's *missing* operation as
  // "authoritative" (i.e. dropped the operation field on the floor).
  test('falls back to regex operation without a divergence warning when AI omits operation entirely', () => {
    const ai = resolved({ operation: undefined });
    const regex = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 },
    });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r8');

    expect(merged.operation?.operation).toBe('createIntent');
    expect(merged.warnings).toBeUndefined();
  });

  test('still warns when AI and regex both classify but genuinely disagree', () => {
    const ai = resolved({
      operation: { operation: 'deleteIntent', operationClass: 'destructive', inScope: false, service: 'ic-ms', confidence: 0.8 },
    });
    const regex = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 },
    });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r9');

    expect(merged.operation?.operation).toBe('deleteIntent');
    expect(merged.warnings?.[0]?.reason).toBe('OPERATION_DIVERGENCE');
    // The deterministic path classified a concrete operation (createIntent) that differs from AI's (deleteIntent): the
    // two paths disagree about the action, so the message does not invite an override (issue #237 Phase 1, design D5).
    expectDeterministicWording(
      merged,
      'OPERATION_DIVERGENCE',
      'AI and deterministic operations differ. AI operation returned as authoritative.' + dispatchWithheldResend(),
    );
    expect(merged.warnings?.[0]?.message).not.toMatch(/override/i);
  });

  test('a concrete deterministic operation that differs from AI in the other direction (deterministic deleteIntent, AI createIntent) gets the re-send form too', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 },
    });
    const regex = resolved({
      operation: { operation: 'deleteIntent', operationClass: 'destructive', inScope: true, service: 'ic-ms', confidence: 0.9 },
    });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r9b');

    expect(merged.operation?.operation).toBe('createIntent');
    expectDeterministicWording(
      merged,
      'OPERATION_DIVERGENCE',
      'AI and deterministic operations differ. AI operation returned as authoritative.' + dispatchWithheldResend(),
    );
    expect(merged.warnings?.[0]?.message).not.toMatch(/override/i);
  });

  test('when the deterministic operation is absent, OPERATION_DIVERGENCE keeps the override sentence (AI inferred an operation the classifier could not: the PRD #57 case)', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.85, reason: 'inferred' },
    });
    const regex = resolved({ operation: undefined });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r9c');

    expect(merged.operation?.operation).toBe('createIntent');
    expectDeterministicWording(
      merged,
      'OPERATION_DIVERGENCE',
      'AI and deterministic operations differ. AI operation returned as authoritative.' + dispatchWithheld('operation'),
    );
    expect(merged.warnings?.[0]?.message).toMatch(/use override:true/);
  });

  // PRD #51: classifyOperation's bare-noun fallback now returns operation:
  // 'unknown' (confidence 0.0) instead of a guessed createIntent, when regex
  // has no explicit verb to go on. This is NOT special-cased here — 'unknown'
  // is just another string value, and operationsMatch's plain equality check
  // (aiOperation === regexOperation) already treats it as a mismatch like any
  // other, firing the existing OPERATION_DIVERGENCE path with AI kept
  // authoritative. This test proves that existing behavior, unchanged, still
  // does the right thing for the new value — no production code change is
  // needed in mergeAIandRegexResults itself for this PRD. (Distinct from the
  // "AI omits operation entirely" test above: `operation: undefined` there
  // means AI genuinely has nothing, which correctly does NOT warn; here BOTH
  // sides produced a real classification and they disagree, which correctly
  // DOES warn — regex's 'unknown' is a real, if abstaining, classification.)
  test('regex operation "unknown" against a confident AI operation still fires OPERATION_DIVERGENCE (PRD #51)', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.85, reason: 'inferred' },
    });
    const regex = resolved({
      operation: { operation: 'unknown', operationClass: 'unknown', inScope: false, service: 'ic-ms', confidence: 0.0, reason: 'unresolvable' },
    });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r51-1');

    expect(merged.operation?.operation).toBe('createIntent');
    expect(merged.warnings?.[0]?.reason).toBe('OPERATION_DIVERGENCE');
    // 'unknown' is the classifier abstaining, not a concrete operation: the override sentence stays (PRD #57 flow).
    expectDeterministicWording(
      merged,
      'OPERATION_DIVERGENCE',
      'AI and deterministic operations differ. AI operation returned as authoritative.' + dispatchWithheld('operation'),
    );
  });

  // Sibling case to the test above: when AI *also* independently lands on
  // 'unknown' (both paths genuinely can't determine an operation, not just
  // regex abstaining), operationsMatch is true — the plain-equality check
  // treats this as agreement like any other value, taking the
  // operationsMatch branch (swap in regex's object) rather than the
  // divergence branch. No spurious OPERATION_DIVERGENCE warning, and
  // confidenceReason survives (it's regex's object that wins here, not
  // AI's) since operation-classifier.ts's make() always sets it.
  test('regex and AI both "unknown" is agreement, not divergence — no warning, confidenceReason preserved (PRD #51)', () => {
    const ai = resolved({
      operation: { operation: 'unknown', operationClass: 'unknown', inScope: false, service: 'ic-ms', confidence: 0.0, reason: 'unresolvable' },
    });
    const regex = resolved({
      operation: { operation: 'unknown', operationClass: 'unknown', inScope: false, service: 'ic-ms', confidence: 0.0, reason: 'unresolvable', confidenceReason: 'Cannot determine operation — please use an explicit verb like "create", "delete", "show", etc.' },
    });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'r51-2');

    expect(merged.operation?.operation).toBe('unknown');
    expect(merged.operation?.confidenceReason).toBeTruthy();
    expect(merged.warnings?.some((w) => w.reason === 'OPERATION_DIVERGENCE')).toBeFalsy();
  });

  // ── Location reconciliation ──────────────────────────────────────────────
  // Reproduces a live bug found via manual testing: Copilot response-quality
  // variance can make the AI echo the raw location phrase ("Sydney Hospital")
  // instead of resolving it to the canonical KB ID, at a degraded confidence
  // (0.85) — while regex's deterministic exact-alias lookup (which runs on
  // every request regardless as revalidation) resolves it correctly at 1.0
  // for the exact same intent. This is the same "regex as an already-computed,
  // zero-cost check" pattern as the operation reconciliation above: prefer
  // regex's canonical location when its confidence is strictly higher than
  // AI's, rather than accepting AI's degraded guess or retrying the AI call.
  describe('location reconciliation', () => {
    function withLocation(locationId: string, locationType: string, geographicScope: string) {
      return {
        expression: {
          expressionValue: {
            context: {
              constraints: {
                location: { locationId, locationType, geographicScope },
              },
            },
          },
        },
      };
    }

    test('prefers regex location when regex found an exact match AI missed', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
        confidence: 0.85,
        constraints: { locationId: 'Sydney Hospital', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
        requestBody: withLocation('Sydney Hospital', 'unknown', 'unknown'),
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        requestBody: withLocation('AU-NSW-SYD-HOSP-001', 'hospital', 'campus'),
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc1');

      expect(merged.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect(merged.entityConfidence?.location).toBe(1.0);
      expect(merged.entityConfidence?.locationStatus).toBe('grounded');
      expect(merged.confidence).toBe(1.0);
      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'AU-NSW-SYD-HOSP-001',
        locationType: 'hospital',
        geographicScope: 'campus',
      });
      expectDeterministicWording(
        merged,
        'LOCATION_DIVERGENCE',
        'AI and deterministic resolution disagreed on location; the deterministic location ("AU-NSW-SYD-HOSP-001") was used instead of AI\'s ("Sydney Hospital").' + dispatchWithheld('location'),
      );
    });

    // Reproduces a live bug found via manual integration testing: for
    // "create surgical slice in Sydney and Melbourne", the AI fabricated a
    // non-canonical locationId (observed across three separate runs:
    // "sydney, melbourne", "Sydney", "sydney-melbourne" — a different wrong
    // value each time) while self-reporting confidence 1.0 for it. Regex's
    // extractLocationPhrase stops at "and" (a stop word), so it deterministically
    // extracts only "Sydney" and finds an EXACT KB alias match — confidence 1.0,
    // grounded in an actual lookup, unlike AI's ungrounded self-assessment. The
    // old `regexLocationConfidence <= aiLocationConfidence` check treated any tie
    // as "already agree, leave AI's value alone", so the fabricated value always won.
    test('prefers regex location on a confidence tie when regex is an exact KB alias match and AI disagrees', () => {
      const ai = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
        confidence: 1.0,
        constraints: { locationId: 'sydney-melbourne', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
        requestBody: withLocation('sydney-melbourne', 'unknown', 'unknown'),
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        requestBody: withLocation('AU-NSW-SYD-HOSP-001', 'hospital', 'campus'),
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc3');

      expect(merged.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'AU-NSW-SYD-HOSP-001',
        locationType: 'hospital',
        geographicScope: 'campus',
      });
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_DIVERGENCE')).toBe(true);
    });

    // Status must propagate even when locationId itself is NOT overridden —
    // regex's grounding determination is authoritative regardless of whose
    // location string numerically wins, since AI has no equivalent KB lookup
    // and never sets locationStatus itself.
    test('leaves AI location alone on a confidence tie when both already agree, but still syncs locationStatus', () => {
      const ai = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
        confidence: 1.0,
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc4');

      expect(merged.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect(merged.entityConfidence?.locationStatus).toBe('grounded');
      // Both already agree — nothing was overridden, so no divergence warning.
      expect(merged.warnings).toBeUndefined();
    });

    test('leaves AI location alone when regex does not have a strictly higher confidence, but still syncs locationStatus', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
        confidence: 0.85,
        constraints: { locationId: 'western sydney', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      // Regex also failed to match an exact alias (same 0.85 fallback) — nothing to prefer.
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
        constraints: { locationId: 'western sydney', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc2');

      expect(merged.constraints?.locationId).toBe('western sydney');
      expect(merged.entityConfidence?.location).toBe(0.85);
      expect(merged.entityConfidence?.locationStatus).toBe('unverified');
      // Regex isn't strictly better — nothing was overridden, so no divergence warning.
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_DIVERGENCE')).toBeFalsy();
      // But the agreed 'western sydney' was never grounded against the KB
      // (PRD #64) — both sides independently landed on the same unverified
      // phrase, which still needs an override before dispatch.
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_NOT_GROUNDED')).toBe(true);
    });

    // Mirrors OPERATION_DIVERGENCE's pattern: the warning must fire on the
    // disagreement itself, not on "did an override happen". Here AI and
    // regex extracted genuinely DIFFERENT phrases from an ambiguous intent,
    // but neither is a grounded exact KB match and confidences are tied —
    // shouldOverride stays false, AI's value is kept, yet the two paths
    // still disagreed and the caller should be told.
    test('warns on location divergence even when AI\'s value is kept (regex not confident enough to override)', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
        confidence: 0.85,
        constraints: { locationId: 'western sydney', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      // Different phrase than AI's, same 0.85 confidence, not grounded — disagreement, but not strong enough to override.
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
        constraints: { locationId: 'sydney metro', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc-disagree-no-override');

      expect(merged.constraints?.locationId).toBe('western sydney');
      expectDeterministicWording(
        merged,
        'LOCATION_DIVERGENCE',
        'AI and deterministic resolution disagreed on location; AI\'s value was kept ("western sydney"), but the deterministic path computed a different value ("sydney metro") that it could not verify against knowledge base aliases.' + dispatchWithheld('location'),
      );
    });

    // OpenSpec `clarify-location-gate-warning-messages`, design D3. The kept-variant
    // clause "that it could not verify against knowledge base aliases" is only true
    // because AI's value is kept solely when the deterministic location is NOT a
    // grounded exact match. Negative pin of that invariant: whatever the two
    // confidences (the last row has a grounded status at a LOWER confidence than AI,
    // so the status alone must decide), a grounded deterministic location that
    // differs from AI's replaces it and is reported with the "replaces AI's" text,
    // never the kept text. If the override rule ever lets a grounded value sit beside
    // a kept AI value, this fails and the kept clause must be revisited.
    test.each([
      ['regex strictly more confident than AI', 0.85, 1.0],
      ['confidence tie', 1.0, 1.0],
      ['regex less confident than AI (grounded status alone decides)', 1.0, 0.85],
    ])('a grounded deterministic location that differs from AI\'s replaces it with the "replaces AI\'s" text, never the kept text: %s', (_label, aiConfidence, regexConfidence) => {
      const ai = resolved({
        entityConfidence: { location: aiConfidence, serviceType: 1.0, spec: 1.0 },
        constraints: { ...resolved().constraints!, locationId: 'sydney-melbourne' },
      });
      const regex = resolved({
        entityConfidence: { location: regexConfidence, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc-grounded-replaces');

      expect(merged.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      const divergence = merged.warnings?.filter((w) => w.reason === 'LOCATION_DIVERGENCE') ?? [];
      expect(divergence).toHaveLength(1);
      expect(divergence[0]?.message).toBe(
        'AI and deterministic resolution disagreed on location; the deterministic location ("AU-NSW-SYD-HOSP-001") was used instead of AI\'s ("sydney-melbourne").' + dispatchWithheld('location'),
      );
      expect(divergence[0]?.message).not.toContain("AI's value was kept");
      expect(divergence[0]?.message).not.toContain('could not verify');
    });
  });

  // ── PRD #60: KB-driven locationType/geographicScope correction ─────────
  // Reproduces a live bug: inferLocationSemantics (which correctly derives
  // locationType/geographicScope from the resolved locationId) is only ever
  // called inside the regex path. When regex fails to match a service type
  // at all ("only AI succeeded" branch), or when AI and regex already agree
  // on locationId (no override triggered), AI's own free-formed
  // locationType/geographicScope — which its prompt tells it to copy from
  // the domain's raw resolution-config defaults, not the actual resolved
  // location — passes through uncorrected. Live-reproduced:
  // "create a balancer in Melbourne..." resolved locationId
  // AU-VIC-MEL-REG-001 correctly but locationType "datacenter" (load-
  // balancer's raw default) instead of "region".
  describe('KB-driven location semantics correction (PRD #60)', () => {
    function withLocation(locationId: string, locationType: string, geographicScope: string) {
      return {
        expression: {
          expressionValue: {
            context: {
              constraints: {
                location: { locationId, locationType, geographicScope },
              },
            },
          },
        },
      };
    }

    const LOAD_BALANCER_LOCATION_SEMANTICS = {
      locationTypesById: { 'AU-VIC-MEL-REG-001': 'region' },
      locationGeoScopesById: { 'AU-VIC-MEL-REG-001': 'metro' },
      defaults: {
        serviceType: 'load-balancing', priority: 'high', serviceClass: 'premium',
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
        redundancyRequired: true, locationType: 'datacenter', geographicScope: 'metro',
      },
    };

    test('corrects locationType/geographicScope from KB data when only AI succeeded', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        // AI wrongly copied load-balancer's raw domain default ("datacenter")
        // instead of the actual resolved location's real type ("region").
        requestBody: withLocation('AU-VIC-MEL-REG-001', 'datacenter', 'metro'),
      });
      const merged = mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, 'locsem-ai-only', undefined, LOAD_BALANCER_LOCATION_SEMANTICS);

      expect(merged.resolved).toBe(true);
      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'AU-VIC-MEL-REG-001',
        locationType: 'region',
        geographicScope: 'metro',
      });
    });

    test('corrects locationType/geographicScope even when AI and regex already agree on locationId', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        requestBody: withLocation('AU-VIC-MEL-REG-001', 'datacenter', 'metro'),
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'locsem-agree', undefined, LOAD_BALANCER_LOCATION_SEMANTICS);

      expect(merged.constraints?.locationId).toBe('AU-VIC-MEL-REG-001');
      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'AU-VIC-MEL-REG-001',
        locationType: 'region',
        geographicScope: 'metro',
      });
      // locationId itself was never in dispute — no divergence warning.
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_DIVERGENCE')).toBeFalsy();
    });

    test('falls back to domain defaults when the locationId is not found in the KB-parsed maps', () => {
      const ai = resolved({
        constraints: { locationId: 'unverified phrase', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        requestBody: withLocation('unverified phrase', 'whatever-ai-said', 'whatever-ai-said'),
      });
      const merged = mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, 'locsem-fallback', undefined, LOAD_BALANCER_LOCATION_SEMANTICS);

      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'unverified phrase',
        locationType: 'datacenter',
        geographicScope: 'metro',
      });
    });

    test('does not touch location semantics when no locationSemantics context is provided (backward compatible)', () => {
      const ai = resolved({ requestBody: withLocation('AU-VIC-MEL-REG-001', 'datacenter', 'metro') });
      const merged = mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, 'locsem-no-context');

      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location.locationType).toBe('datacenter');
    });

    test('regex-override branch is unaffected by an additional locationSemantics correction pass (idempotent)', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
        confidence: 0.85,
        constraints: { locationId: 'Sydney Hospital', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
        requestBody: withLocation('Sydney Hospital', 'unknown', 'unknown'),
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        requestBody: withLocation('AU-NSW-SYD-HOSP-001', 'hospital', 'campus'),
      });
      const SURGICAL_LOCATION_SEMANTICS = {
        locationTypesById: { 'AU-NSW-SYD-HOSP-001': 'hospital' },
        locationGeoScopesById: { 'AU-NSW-SYD-HOSP-001': 'campus' },
        defaults: {
          serviceType: 'surgical-connectivity', priority: 'critical', serviceClass: 'critical-gold',
          maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01,
          redundancyRequired: true, locationType: 'hospital', geographicScope: 'campus',
        },
      };
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'loc1-idempotent', undefined, SURGICAL_LOCATION_SEMANTICS);

      expect((merged.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
        locationId: 'AU-NSW-SYD-HOSP-001',
        locationType: 'hospital',
        geographicScope: 'campus',
      });
    });
  });

  // ── AI-only resolution defaults backfill (PRD #73) ──────────────────────
  // mergeAIandRegexResultsInner's "only AI succeeded" branch already
  // backfills `operation` and corrects location semantics from KB data when
  // regex fails entirely, but never backfilled `targets`/`constraints`.
  // Live-reproduced: "create lb melb" (regex fails on a lowercase,
  // no-preposition location; AI resolves independently) returned
  // `targets: {}` (genuinely empty) while `constraints` had AI-authored-but-
  // generic values. This only closes the genuine-gap case (fields AI left
  // `undefined`), not present-but-wrong values -- see design.md's scope note.
  describe('AI-only resolution defaults backfill (PRD #73)', () => {
    const LOAD_BALANCER_DEFAULTS_CONTEXT = {
      locationTypesById: { 'AU-VIC-MEL-REG-001': 'region' },
      locationGeoScopesById: { 'AU-VIC-MEL-REG-001': 'metro' },
      defaults: {
        serviceType: 'load-balancing', priority: 'high', serviceClass: 'premium',
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
        redundancyRequired: true, locationType: 'region', geographicScope: 'metro',
      },
    };

    test('backfills entirely-empty targets from KB defaults when regex fails', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        targets: {},
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill1', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.targets).toEqual({
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
      });
    });

    test('backfills entirely-missing constraints fields from KB defaults when regex fails', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing' } as any,
        targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01 },
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill2', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.constraints?.serviceClass).toBe('premium');
      expect(merged.constraints?.priority).toBe('high');
      expect(merged.constraints?.redundancyRequired).toBe(true);
    });

    test('only fills gaps: AI-supplied maxLatencyMs is preserved, other three target fields backfilled', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        targets: { maxLatencyMs: 999 },
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill3', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.targets?.maxLatencyMs).toBe(999);
      expect(merged.targets?.minAvailabilityPercent).toBe(99.99);
      expect(merged.targets?.maxJitterMs).toBe(5);
      expect(merged.targets?.maxPacketLossPercent).toBe(0.01);
    });

    test('does not overwrite present-but-generic constraints values (out of scope per design.md)', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
        targets: {},
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill4', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      // targets (genuinely empty) IS backfilled...
      expect(merged.targets).toEqual({
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
      });
      // ...but constraints (present, just generic) is left exactly as AI supplied it.
      expect(merged.constraints?.serviceClass).toBe('standard');
      expect(merged.constraints?.priority).toBe('standard');
      expect(merged.constraints?.redundancyRequired).toBe(false);
    });

    test('does not overwrite any field when AI supplied every targets/constraints value', () => {
      const targets = { maxLatencyMs: 1, minAvailabilityPercent: 1, maxJitterMs: 1, maxPacketLossPercent: 1 };
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
        targets,
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill5', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.targets).toEqual(targets);
      expect(merged.constraints?.serviceClass).toBe('critical-gold');
    });

    test('no-op, no crash, when locationSemantics is not provided (no domain resolved)', () => {
      const ai = resolved({
        constraints: { locationId: 'unverified phrase', serviceType: 'load-balancing' } as any,
        targets: {},
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill6');

      expect(merged.targets).toEqual({});
      expect(merged.constraints?.serviceClass).toBeUndefined();
    });

    // Cross-agent review CR-001 (2026-07-30): the original implementation
    // only iterated when `targets`/`constraints` were already truthy, so an
    // AI response that omitted the whole `targets` key entirely (not just
    // `{}`) was never backfilled at all — untested by the cases above,
    // which all use a present-but-empty `targets: {}`.
    test('backfills a fully-absent targets object (AI omitted the key entirely), not just an empty one', () => {
      const ai = resolved({
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        targets: undefined,
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill8', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.targets).toEqual({
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
      });
    });

    // Intentional, not a residual gap: a fully-absent `constraints` object
    // is NOT synthesized, even when locationSemantics is available. Unlike
    // `targets`, `constraints` requires `locationId` (no KB default exists
    // for it), and validateAIResolvedResult already downgrades any
    // resolved:true, non-read/destructive result missing
    // `constraints.serviceType` to resolved:false before this branch ever
    // runs — so a genuine create-class resolution always has `constraints`
    // present here. The only reachable case is an exempt read/destructive
    // operation, which correctly carries no create-body at all.
    test('does not synthesize a fully-absent constraints object, even with locationSemantics available', () => {
      const ai = resolved({
        constraints: undefined,
        operation: { operation: 'listIntents', operationClass: 'read', inScope: true, service: 'ic-ms', confidence: 0.9 },
        targets: undefined,
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill9', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      expect(merged.constraints).toBeUndefined();
      // targets is still initialized/backfilled regardless — harmless for a
      // read operation since the caller only reads constraints for it.
      expect(merged.targets).toEqual({
        maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01,
      });
    });

    test('the backfill adds no warning of its own: an ordinary AI-only result carries only DETERMINISTIC_PATH_FAILED and the location-grounding warning', () => {
      // An AI result never supplies locationStatus (only the regex path sets 'grounded'), so
      // this is the ordinary AI-only path: resolved() would stamp 'grounded' and make it the
      // AI-supplied-grounded shape that the AI-only provenance backstop now gates separately.
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 0.85, spec: 1.0 },
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        targets: {},
      });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'backfill7', undefined, LOAD_BALANCER_DEFAULTS_CONTEXT);

      // Exactly these two, in this order: none is contributed by the targets/constraints backfill.
      expect(merged.warnings?.map((w) => w.reason)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED']);
      expect(merged.warnings?.[0]?.reason).toBe('DETERMINISTIC_PATH_FAILED');
      expect(merged.warnings?.[0]?.message).toBe(
        'Deterministic resolution failed (LOCATION_NOT_PROVIDED); this result is from the AI path only.',
      );
      expect(merged.warnings?.some((w) => w.reason === 'REGEX_PATH_FAILED')).toBe(false);
    });
  });

  // ── Location grounding gate (PRD #64) ───────────────────────────────────
  // PRD #57's divergence gate only fires when AI and regex DISAGREE on a
  // value. It has a blind spot: a resolved location whose entityConfidence.
  // locationStatus is 'unverified' (a phrase was extracted but never checked
  // against location-registry.md's alias table — see the 0.85/'unverified'
  // construction at the regex path's own location-lookup site) is just as
  // untrustworthy as an AI-only guess, whether it came from a single path or
  // from both paths independently agreeing on it (agreement is not the same
  // guarantee as grounding). LOCATION_NOT_GROUNDED fires whenever the FINAL
  // merged result's locationStatus isn't 'grounded', regardless of which
  // path(s) produced it and regardless of whether they agreed.
  describe('location grounding gate (PRD #64)', () => {
    function hasGroundingWarning(result: IntentResolutionResult): boolean {
      return result.warnings?.some((w) => w.reason === 'LOCATION_NOT_GROUNDED') ?? false;
    }

    test('regex-only succeeded (AI failed), locationStatus unverified — warns', () => {
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
      });
      const merged = mergeAIandRegexResults(failed('PARSE_FAILURE'), regex, mockLogger, 'ground1');

      expect(merged.resolved).toBe(true);
      expect(hasGroundingWarning(merged)).toBe(true);
    });

    test('AI-only succeeded (regex failed), no locationStatus at all — warns', () => {
      // AI never sets entityConfidence.locationStatus itself (only the regex
      // path does) — an AI-only result has no grounding signal whatsoever,
      // which is exactly the "no corroboration" case this gate exists for.
      const ai = resolved({ entityConfidence: { location: 0.9, serviceType: 1.0, spec: 1.0 } });
      const merged = mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, 'ground2');

      expect(merged.resolved).toBe(true);
      expect(hasGroundingWarning(merged)).toBe(true);
    });

    test('both succeeded and AGREE on locationId, but regex is unverified — warns (net-new case)', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
      });
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'ground3');

      // They agreed on locationId — no divergence to report.
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_DIVERGENCE')).toBeFalsy();
      // But the agreed-upon value was never grounded — this is the gap PRD
      // #57's divergence gate structurally could not catch.
      expect(hasGroundingWarning(merged)).toBe(true);
    });

    // Message wording (OpenSpec `clarify-location-gate-warning-messages`): one pin per
    // way a location can reach the gate unverified. None of the three may attribute
    // the result to the AI, because the gate does not know (or care) which path ran.
    test('message wording, AI-only result (regex failed, no locationStatus): full text, "deterministically", no "regex", no "AI"', () => {
      const ai = resolved({ entityConfidence: { location: 0.9, serviceType: 1.0, spec: 1.0 } });
      expectUnverifiedLocationWording(mergeAIandRegexResults(ai, failed('SPEC_NOT_FOUND'), mockLogger, 'ground-msg1'));
    });

    test('message wording, deterministic-only result (no AI step ran): full text, "deterministically", no "regex", no "AI"', () => {
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
      });
      expectUnverifiedLocationWording(mergeAIandRegexResults(null, regex, mockLogger, 'ground-msg2'));
    });

    test('message wording, AI and the deterministic path AGREE on an unverified location: full text, "deterministically", no "regex", no "AI"', () => {
      const ai = resolved({ entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 } });
      const regex = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0, locationStatus: 'unverified' },
      });
      expectUnverifiedLocationWording(mergeAIandRegexResults(ai, regex, mockLogger, 'ground-msg3'));
    });

    test('regex-only succeeded, locationStatus grounded — no warning', () => {
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
      });
      const merged = mergeAIandRegexResults(failed('PARSE_FAILURE'), regex, mockLogger, 'ground4');

      expect(hasGroundingWarning(merged)).toBe(false);
    });

    test('both succeeded, agree, regex grounded — no warning', () => {
      const ai = resolved({ entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 } });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'ground5');

      expect(hasGroundingWarning(merged)).toBe(false);
    });

    test('both succeeded, regex overrides AI (shouldOverride branch), regex grounded — no warning', () => {
      const ai = resolved({
        entityConfidence: { location: 0.85, serviceType: 1.0, spec: 1.0 },
        constraints: { locationId: 'western sydney', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'ground6');

      expect(merged.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect(hasGroundingWarning(merged)).toBe(false);
    });

    test('no location resolved at all — no warning (nothing to be ungrounded about)', () => {
      const ai = resolved({ constraints: undefined, entityConfidence: { location: 0, serviceType: 1.0, spec: 1.0 } });
      const merged = mergeAIandRegexResults(ai, failed('LOCATION_NOT_PROVIDED'), mockLogger, 'ground7');

      expect(hasGroundingWarning(merged)).toBe(false);
    });

    test('ambiguous result (resolved:false) — no warning', () => {
      // Both paths ambiguous (not PRD #68's one-confident-one-ambiguous
      // divergence case) — the true hard-block path, unaffected by PRD #68.
      const merged = mergeAIandRegexResults(ambiguousResult(), ambiguousResult(), mockLogger, 'ground8');

      expect(merged.resolved).toBe(false);
      expect(hasGroundingWarning(merged)).toBe(false);
    });
  });

  // ── Ambiguous-response output-schema safety ─────────────────────────────
  // Live bug: a domain-ambiguous AI response is never structurally validated
  // (validateAIResolvedResult only checks completeness when resolved===true),
  // and the ambiguity branch returns before reconcileConstraintsFromRegex
  // (the only code that backfills serviceClass/priority/redundancyRequired)
  // ever runs. A candidate item missing domainKey/serviceType/matchedAlias,
  // or a constraints object missing one of its five required fields, used to
  // pass straight through and fail RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's Zod
  // validation at the MCP boundary — surfacing as an opaque "Output
  // validation error" instead of a usable ambiguity response. Reproduced
  // live with "create delete lb in melbourne" once the AI path (rather than
  // the regex fallback) landed on domain ambiguity.
  //
  // Regex is also ambiguousResult() (not resolved()) in every case below —
  // this suite is specifically about sanitizing a hard-blocked ambiguous
  // response, which is PRD #68's both-ambiguous case, not its new
  // one-confident-one-ambiguous override-gated divergence.
  describe('ambiguous-response sanitization (output schema safety)', () => {
    test('drops a candidate item missing domainKey/serviceType/matchedAlias, keeps valid ones', () => {
      const ai = ambiguousResult([
        { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
        // AI adherence gap: field present in the prompt contract but omitted/null in this candidate.
        { domainKey: '', serviceType: 'load-balancing', matchedAlias: 'load balancer', confidence: 0.9 } as IntentCandidate,
      ]);
      const merged = mergeAIandRegexResults(ai, ambiguousResult(), mockLogger, 'ambig-sanitize-1');

      expect(merged.candidates).toHaveLength(1);
      expect(merged.candidates?.[0]?.domainKey).toBe('surgical-slice');
    });

    test('drops the entire candidates field when every item is incomplete', () => {
      const incomplete = [{ domainKey: 'surgical-slice', serviceType: '', matchedAlias: 'surgical slice', confidence: 1.0 }];
      const ai = ambiguousResult(incomplete);
      // Issue #294: both sides incomplete. When the deterministic side has complete candidates they are returned instead
      // (tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts), so this case needs both lists incomplete.
      const merged = mergeAIandRegexResults(ai, ambiguousResult(incomplete), mockLogger, 'ambig-sanitize-2');

      expect(merged.candidates).toBeUndefined();
    });

    test('strips an incomplete constraints object on an ambiguous result rather than passing it through', () => {
      const ai: IntentResolutionResult = {
        ...ambiguousResult(),
        // AI included a constraints object for its ambiguous response but
        // omitted serviceClass/priority/redundancyRequired — the exact shape
        // an ambiguous-domain AI reply produces per the prompt contract,
        // which never asks for a constraints block at all in this case.
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing' } as IntentResolutionResult['constraints'],
      };
      const merged = mergeAIandRegexResults(ai, ambiguousResult(), mockLogger, 'ambig-sanitize-3');

      expect(merged.resolved).toBe(false);
      expect(merged.constraints).toBeUndefined();
    });

    test('preserves a fully complete constraints object on an ambiguous result', () => {
      const ai: IntentResolutionResult = {
        ...ambiguousResult(),
        constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
      };
      const merged = mergeAIandRegexResults(ai, ambiguousResult(), mockLogger, 'ambig-sanitize-4');

      expect(merged.constraints).toEqual(ai.constraints);
    });
  });

  // ── Targets (maxLatencyMs, minAvailabilityPercent, maxJitterMs,
  // maxPacketLossPercent) reconciliation ──────────────────────────────────
  // PRD #57: unlike operation/location/preferences, targets were never
  // cross-checked between AI and regex at all — whatever AI produced was
  // used unconditionally, with zero comparison against regex's
  // independently-computed values. reconcileTargetsFromRegex closes that
  // gap: it only compares fields present on BOTH sides (mirrors the
  // operation-omission handling at lines 1131-1151 — one side omitting a
  // field entirely is a gap to fill, not a disagreement) and warns
  // (TARGETS_DIVERGENCE) without overriding AI's value, matching every
  // other divergence warning's "AI stays authoritative, caller gets told"
  // contract.
  describe('targets reconciliation', () => {
    test('matching targets produce no warning', () => {
      const targets = { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 };
      const ai = resolved({ targets: { ...targets } });
      const regex = resolved({ targets: { ...targets } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-match');

      expect(merged.targets).toEqual(targets);
      expect(merged.warnings?.some((w) => w.reason === 'TARGETS_DIVERGENCE')).toBeFalsy();
    });

    test('a single differing target field produces TARGETS_DIVERGENCE naming that field, AI value kept', () => {
      const ai = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const regex = resolved({ targets: { maxLatencyMs: 20, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-diverge-one');

      expect(merged.targets?.maxLatencyMs).toBe(10);
      expectDeterministicWording(
        merged,
        'TARGETS_DIVERGENCE',
        'AI and deterministic resolution disagreed on targets (maxLatencyMs). AI values returned as authoritative.' + dispatchWithheld('targets'),
      );
      // AI's 10 is neither the deterministic path's 20 nor the system's fallback
      // default (50), so the divergence is also flagged as uncorroborated.
      expectDeterministicWording(
        merged,
        'AI_VALUE_UNCORROBORATED',
        'AI\'s value for maxLatencyMs matches neither the deterministic path\'s resolved value nor the system\'s fallback default — treat with extra caution before overriding.',
      );
    });

    test('minAvailabilityPercent divergence produces TARGETS_DIVERGENCE', () => {
      const ai = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.9, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const regex = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-diverge-avail');

      const warning = merged.warnings?.find((w) => w.reason === 'TARGETS_DIVERGENCE');
      expect(warning).toBeDefined();
      expect(warning?.message).toContain('minAvailabilityPercent');
    });

    test('multiple differing target fields are all named in one TARGETS_DIVERGENCE warning', () => {
      const ai = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const regex = resolved({ targets: { maxLatencyMs: 20, minAvailabilityPercent: 99.9, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-diverge-multi');

      const warning = merged.warnings?.find((w) => w.reason === 'TARGETS_DIVERGENCE');
      expect(warning).toBeDefined();
      expect(warning?.message).toContain('maxLatencyMs');
      expect(warning?.message).toContain('minAvailabilityPercent');
    });

    test('a field omitted by regex but present on AI is a gap, not a divergence', () => {
      const ai = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const regex = resolved({ targets: { minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-omit-regex');

      expect(merged.warnings?.some((w) => w.reason === 'TARGETS_DIVERGENCE')).toBeFalsy();
    });

    test('a field omitted by AI but present on regex is a gap, not a divergence', () => {
      const ai = resolved({ targets: { minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const regex = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-omit-ai');

      expect(merged.warnings?.some((w) => w.reason === 'TARGETS_DIVERGENCE')).toBeFalsy();
    });

    test('neither side has targets at all — no warning, no crash', () => {
      const ai = resolved({ targets: undefined });
      const regex = resolved({ targets: undefined });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'targets-neither');

      expect(merged.warnings?.some((w) => w.reason === 'TARGETS_DIVERGENCE')).toBeFalsy();
    });
  });

  // ── Constraints (serviceClass, priority, redundancyRequired)
  // reconciliation ────────────────────────────────────────────────────────
  // PRD #57: same gap as targets. locationId stays exclusively owned by
  // reconcileLocationFromRegex above; serviceType stays out of scope here
  // (governed by entityConfidence.serviceType/spec matching, a different
  // mechanism) — reconcileConstraintsFromRegex only compares serviceClass,
  // priority, and redundancyRequired.
  describe('constraints reconciliation', () => {
    function baseConstraints(overrides: Partial<NonNullable<IntentResolutionResult['constraints']>> = {}) {
      return { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true, ...overrides };
    }

    test('matching constraints produce no warning', () => {
      const ai = resolved({ constraints: baseConstraints() });
      const regex = resolved({ constraints: baseConstraints() });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-match');

      expect(merged.warnings?.some((w) => w.reason === 'CONSTRAINTS_DIVERGENCE')).toBeFalsy();
    });

    test('serviceClass divergence produces CONSTRAINTS_DIVERGENCE naming that field, AI value kept', () => {
      const ai = resolved({ constraints: baseConstraints({ serviceClass: 'critical-gold' }) });
      const regex = resolved({ constraints: baseConstraints({ serviceClass: 'standard-bronze' }) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-diverge-serviceclass');

      expect(merged.constraints?.serviceClass).toBe('critical-gold');
      expectDeterministicWording(
        merged,
        'CONSTRAINTS_DIVERGENCE',
        'AI and deterministic resolution disagreed on constraints (serviceClass). AI values returned as authoritative.' + dispatchWithheld('constraints'),
      );
      // AI's 'critical-gold' is neither the deterministic path's 'standard-bronze'
      // nor the system's fallback default ('standard'), so it is also flagged as uncorroborated.
      expectDeterministicWording(
        merged,
        'AI_VALUE_UNCORROBORATED',
        'AI\'s value for serviceClass matches neither the deterministic path\'s resolved value nor the system\'s fallback default — treat with extra caution before overriding.',
      );
    });

    test('priority divergence produces CONSTRAINTS_DIVERGENCE', () => {
      const ai = resolved({ constraints: baseConstraints({ priority: 'critical' }) });
      const regex = resolved({ constraints: baseConstraints({ priority: 'standard' }) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-diverge-priority');

      const warning = merged.warnings?.find((w) => w.reason === 'CONSTRAINTS_DIVERGENCE');
      expect(warning).toBeDefined();
      expect(warning?.message).toContain('priority');
    });

    test('redundancyRequired divergence produces CONSTRAINTS_DIVERGENCE', () => {
      const ai = resolved({ constraints: baseConstraints({ redundancyRequired: true }) });
      const regex = resolved({ constraints: baseConstraints({ redundancyRequired: false }) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-diverge-redundancy');

      const warning = merged.warnings?.find((w) => w.reason === 'CONSTRAINTS_DIVERGENCE');
      expect(warning).toBeDefined();
      expect(warning?.message).toContain('redundancyRequired');
    });

    test('locationId differing alone does not trigger CONSTRAINTS_DIVERGENCE (owned by location reconciliation)', () => {
      const ai = resolved({ constraints: baseConstraints({ locationId: 'AU-NSW-SYD-HOSP-001' }) });
      const regex = resolved({ constraints: baseConstraints({ locationId: 'AU-VIC-MEL-HOSP-001' }), entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' } });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-locationid-not-owned');

      expect(merged.warnings?.some((w) => w.reason === 'CONSTRAINTS_DIVERGENCE')).toBeFalsy();
    });

    test('serviceType differing alone does not trigger CONSTRAINTS_DIVERGENCE (out of scope, governed elsewhere)', () => {
      const ai = resolved({ constraints: baseConstraints({ serviceType: 'surgical-connectivity' }) });
      const regex = resolved({ constraints: baseConstraints({ serviceType: 'load-balancing' }) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-servicetype-out-of-scope');

      expect(merged.warnings?.some((w) => w.reason === 'CONSTRAINTS_DIVERGENCE')).toBeFalsy();
    });

    test('a field omitted by regex but present on AI is a gap, not a divergence', () => {
      const ai = resolved({ constraints: baseConstraints({ serviceClass: 'critical-gold' }) });
      const regex = resolved({ constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', priority: 'critical', redundancyRequired: true } as any });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'constraints-omit-regex');

      expect(merged.warnings?.some((w) => w.reason === 'CONSTRAINTS_DIVERGENCE')).toBeFalsy();
    });
  });

  // ── Preferences (preferredAccessTechnology) reconciliation ──────────────
  // Reproduces a live bug: preferredAccessTechnology is a strict downstream
  // enum (5G | fibre | private-wireless) computed deterministically by regex
  // (intentRegexResolution's prefTech regex), but unlike operation/location it
  // was never wired into the merge at all — the final response used AI's own
  // value verbatim, with no fallback. Live testing showed regex correctly
  // computing "fibre" for "...over fiber" 100% of the time while the merged
  // response dropped it 6/6 (AI not consistently applying the fiber→fibre
  // normalization). Fix: fill in from regex when AI's own value is missing,
  // and — since an invalid value would fail downstream schema validation —
  // discard an AI-provided value that isn't one of the three valid enum
  // values, in favor of regex's (or omitting entirely if regex has none).
  describe('preferences (preferredAccessTechnology) reconciliation', () => {
    function withPrefTech(value: string | undefined) {
      return value === undefined
        ? { expression: { expressionValue: { context: {} } } }
        : { expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: value } } } } };
    }

    test('fills in from regex when AI omitted preferences entirely', () => {
      const ai = resolved({ requestBody: withPrefTech(undefined) });
      const regex = resolved({ requestBody: withPrefTech('fibre') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref1', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'fibre',
      });
      // AI never proposed a value — this is a gap-fill, not a correction, so it stays silent.
      expect(merged.warnings).toBeUndefined();
    });

    test('keeps AI value when it is already a valid enum value (even though regex independently disagrees)', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech('fibre') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref2', SURGICAL_ACCESS_TECH_ALIASES);

      // AI's value wins per the soft-preference policy — but the disagreement
      // still gets a warning (see the dedicated divergence test below).
      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      expect(merged.warnings?.some((w) => w.reason === 'PREFERENCE_DIVERGENCE')).toBe(true);
    });

    // 'fixed link' is not a canonical value in any domain's own enum (a raw,
    // unrecognized string AI might emit) — distinct from an *alias* like
    // "fix link" that KB-driven extraction would normalize. isValidAccessTechnology
    // only ever checks membership in canonical values, never alias phrases.
    test('discards an invalid AI value in favor of a valid regex value', () => {
      const ai = resolved({ requestBody: withPrefTech('fixed link') });
      const regex = resolved({ requestBody: withPrefTech('private-wireless') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref3', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'private-wireless',
      });
      expectDeterministicWording(
        merged,
        'PREFERENCE_DIVERGENCE',
        'AI\'s preferredAccessTechnology ("fixed link") is not valid for surgical-connectivity; the deterministic path\'s value ("private-wireless") was used instead.' + dispatchWithheld('preference'),
      );
    });

    test('strips an invalid AI value entirely when regex has nothing to offer either', () => {
      const ai = resolved({ requestBody: withPrefTech('fixed link') });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref4', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
      expectDeterministicWording(
        merged,
        'PREFERENCE_DIVERGENCE',
        'AI\'s preferredAccessTechnology ("fixed link") is not valid for surgical-connectivity and the deterministic path had no fallback value — it was removed.' + dispatchWithheld('preference'),
      );
    });

    // preferredAccessTechnology is a *soft* preference (ii_ms_specification.md
    // §6.3: II MS only "preserves" it for downstream guidance, never validates
    // it, and won't reject the intent even if it can't be satisfied) — unlike
    // location, a wrong-but-valid guess here is low-stakes, not a
    // misconfiguration of the hard targets that actually govern delivery. So
    // any AI value that's a valid enum member is trusted outright, with no
    // regex corroboration required (this was tightened once, then relaxed
    // back after clarifying the soft/hard distinction with the domain owner).
    test('keeps a valid AI value even when regex found nothing at all (soft preference — no corroboration required)', () => {
      const ai = resolved({ requestBody: withPrefTech('private-wireless') });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref6', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'private-wireless',
      });
      expect(merged.warnings).toBeUndefined();
    });

    // Mirrors OPERATION_DIVERGENCE's pattern: previously, when AI's value was
    // already valid, the function returned before ever comparing it to
    // regex's independently-computed value — a genuine disagreement (both
    // valid, but different) went completely undetected. AI's value is still
    // kept (soft preference), but the caller should be told the two paths
    // didn't agree.
    test('warns when AI has a valid value but regex independently computed a different valid value', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech('fibre') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-valid-disagreement', SURGICAL_ACCESS_TECH_ALIASES);

      // AI's value is still kept — soft preference policy is unchanged.
      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      expectDeterministicWording(
        merged,
        'PREFERENCE_DIVERGENCE',
        'AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for surgical-connectivity); AI\'s value ("5G") was kept (soft preference), but the deterministic path independently computed "fibre".' + dispatchWithheld('preference'),
      );
    });

    test('does not warn when AI and regex independently agree on the same valid value', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech('5G') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-agreement', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      // Same value — agreement, not disagreement.
      expect(merged.warnings).toBeUndefined();
    });

    test('does not warn when AI has a valid value and regex\'s independently computed value is invalid for the domain', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      // 'ethernet' isn't a valid value for surgical-connectivity (the default domain) — regex being wrong isn't a real competing answer.
      const regex = resolved({ requestBody: withPrefTech('ethernet') });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-regex-invalid', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      expect(merged.warnings).toBeUndefined();
    });

    test('leaves requestBody untouched when neither AI nor regex found a preference', () => {
      const ai = resolved({ requestBody: withPrefTech(undefined) });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref5', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
      expect(merged.warnings).toBeUndefined();
    });

    // The prompt instructs "OMIT preferences entirely if no access tech
    // preference is mentioned" — but AI sometimes emits a literal empty
    // object (`"preferences": {}`) instead of dropping the key, a common
    // LLM JSON-generation quirk. The old logic only stripped an invalid
    // *string* value (`targetPrefTech !== undefined`), so this empty
    // placeholder object was silently left in the response untouched.
    test('strips a literal empty preferences object left by AI (not just a missing key)', () => {
      const ai = resolved({
        requestBody: { expression: { expressionValue: { context: { preferences: {} } } } },
      });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-empty-object', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
      // AI's {} carried no actual value to disagree with — gap-fill hygiene, stays silent.
      expect(merged.warnings).toBeUndefined();
    });

    // No accessTechAliases available at all (e.g. domain never resolved) —
    // every value is treated as invalid (fail closed), matching the "no
    // corroboration" contract: nothing can be validated, so nothing is kept.
    test('treats every value as invalid when no domain accessTechAliases are available (fail closed)', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-no-domain');

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
    });
  });

  // ── preferredAccessTechnologyExclusions guard (AI hallucination) ────────
  // extractAccessTechnology (used by intentRegexResolution) already keeps
  // regex's own computed value undefined for an excluded phrase like
  // "private wireless" (see intent-resolution-fallback.test.ts). But the
  // soft-preference policy above trusts ANY AI value that's a valid enum
  // member regardless of what regex computed — so if AI itself emits an
  // enum-valid value (e.g. "5G") for text that names an excluded
  // technology, the branch above would keep it uncorrected. This describes
  // the independent, text-based guard (accessTechExclusions + intent) that
  // catches that case specifically, ahead of the enum-validity branch.
  describe('preferredAccessTechnologyExclusions guard (AI hallucination)', () => {
    function withPrefTech(value: string | undefined) {
      return value === undefined
        ? { expression: { expressionValue: { context: {} } } }
        : { expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: value } } } } };
    }
    const LOAD_BALANCER_ACCESS_TECH_EXCLUSIONS = ['private wireless', 'fixed wireless'];

    test('strips an enum-valid AI value when the intent text names an excluded technology', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      // regex already correctly computed no preference for this text.
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(
        ai,
        regex,
        mockLogger,
        'pref-exclusion-1',
        LOAD_BALANCER_ACCESS_TECH_ALIASES,
        undefined,
        'create load balancer in Sydney over private wireless',
        LOAD_BALANCER_ACCESS_TECH_EXCLUSIONS
      );

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
      // The one PREFERENCE_DIVERGENCE variant that names no deterministic path (the intent text
      // alone excludes the value), so it is pinned with a plain toBe, not expectDeterministicWording.
      const message = merged.warnings?.find((w) => w.reason === 'PREFERENCE_DIVERGENCE')?.message;
      expect(message).toBe(
        'AI\'s preferredAccessTechnology ("5G") names a technology excluded from surgical-connectivity\'s enum by the intent text — it was removed.' + dispatchWithheld('preference'),
      );
      expect(message).not.toMatch(/regex/i);
    });

    test('keeps AI\'s value when the intent text does not match any exclusion phrase', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech('5G') });
      const merged = mergeAIandRegexResults(
        ai,
        regex,
        mockLogger,
        'pref-exclusion-2',
        LOAD_BALANCER_ACCESS_TECH_ALIASES,
        undefined,
        'create load balancer in Sydney over wireless',
        LOAD_BALANCER_ACCESS_TECH_EXCLUSIONS
      );

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      expect(merged.warnings).toBeUndefined();
    });

    // M1 (auditor security/reliability review): textMatchesAccessTechExclusion
    // must not fall back to findBestAliasMatch's unbounded indexOf substring
    // match. "private wirelessnetwork" contains "private wireless" as a raw
    // substring (no boundary between "wireless" and "network"), so the old
    // behavior treated it as a match and incorrectly stripped a legitimate
    // AI-resolved value.
    test('keeps AI\'s value when the exclusion phrase appears with no word boundary (embedded substring)', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech('5G') });
      const merged = mergeAIandRegexResults(
        ai,
        regex,
        mockLogger,
        'pref-exclusion-no-boundary',
        LOAD_BALANCER_ACCESS_TECH_ALIASES,
        undefined,
        'create load balancer in Sydney with private wirelessnetwork access, preferring 5G',
        LOAD_BALANCER_ACCESS_TECH_EXCLUSIONS
      );

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
      expect(merged.warnings).toBeUndefined();
    });

    test('falls back to the ordinary enum-validity branch when no accessTechExclusions/intent are supplied', () => {
      const ai = resolved({ requestBody: withPrefTech('5G') });
      const regex = resolved({ requestBody: withPrefTech(undefined) });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'pref-exclusion-3', LOAD_BALANCER_ACCESS_TECH_ALIASES);

      // No intent/exclusions passed — the guard never fires; AI's enum-valid value still wins.
      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '5G',
      });
    });
  });

  // ── Domain-aware preferredAccessTechnology enum ──────────────────────────
  // Reproduces a live bug: the enum check treated preferredAccessTechnology as
  // ONE universal set of valid values (5G | fibre | private-wireless — the
  // surgical-slice domain's own enum) regardless of which domain actually
  // resolved. Each domain's own KB resolution-config.md documents a different
  // valid vocabulary (e.g. load-balancing allows "ethernet", fixed-broadband
  // allows "FTTH"/"FTTP"/"FWA"/"NBN", mobile-broadband allows "4G"/"LTE"/etc.)
  // — a value valid for one domain was being silently discarded for having
  // "failed" a different domain's enum. Verified live: "create load balancer
  // ... with ethernet connection" dropped the preference entirely even though
  // "ethernet" is explicitly documented as valid for load-balancing.
  describe('domain-aware preferredAccessTechnology enum', () => {
    function withServiceTypeAndPrefTech(serviceType: string, prefTech: string | undefined) {
      return resolved({
        constraints: { locationId: 'x', serviceType, serviceClass: 'gold', priority: 'critical', redundancyRequired: true },
        requestBody: prefTech === undefined
          ? { expression: { expressionValue: { context: {} } } }
          : { expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: prefTech } } } } },
      });
    }

    test('keeps "ethernet" for load-balancing (valid in that domain\'s enum)', () => {
      const ai = withServiceTypeAndPrefTech('load-balancing', 'ethernet');
      const regex = withServiceTypeAndPrefTech('load-balancing', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain1', LOAD_BALANCER_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'ethernet',
      });
    });

    test('discards "ethernet" for surgical-connectivity (not valid in that domain\'s enum)', () => {
      const ai = withServiceTypeAndPrefTech('surgical-connectivity', 'ethernet');
      const regex = withServiceTypeAndPrefTech('surgical-connectivity', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain2', SURGICAL_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
    });

    test('keeps "FTTH" for fixed-broadband', () => {
      const ai = withServiceTypeAndPrefTech('fixed-broadband', 'FTTH');
      const regex = withServiceTypeAndPrefTech('fixed-broadband', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain3', FIXED_CONNECTIVITY_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'FTTH',
      });
    });

    test('keeps "FTTH" for business-ethernet (shares fixed-connectivity\'s tech vocabulary)', () => {
      const ai = withServiceTypeAndPrefTech('business-ethernet', 'FTTH');
      const regex = withServiceTypeAndPrefTech('business-ethernet', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain3b', FIXED_CONNECTIVITY_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'FTTH',
      });
    });

    test('keeps "4G" for mobile-broadband', () => {
      const ai = withServiceTypeAndPrefTech('mobile-broadband', '4G');
      const regex = withServiceTypeAndPrefTech('mobile-broadband', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain4', MOBILE_CONNECTIVITY_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: '4G',
      });
    });

    test('keeps "NB-IoT" for iot-connectivity (shares mobile-connectivity\'s tech vocabulary)', () => {
      const ai = withServiceTypeAndPrefTech('iot-connectivity', 'NB-IoT');
      const regex = withServiceTypeAndPrefTech('iot-connectivity', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain4b', MOBILE_CONNECTIVITY_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'NB-IoT',
      });
    });

    test('falls back to regex\'s domain-valid value when AI\'s value is invalid for that domain', () => {
      const ai = withServiceTypeAndPrefTech('load-balancing', 'private-wireless'); // valid for surgical, not load-balancing
      const regex = withServiceTypeAndPrefTech('load-balancing', 'ethernet');
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain5', LOAD_BALANCER_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toEqual({
        preferredAccessTechnology: 'ethernet',
      });
    });

    test('strips a value valid in one domain\'s enum but not the resolved domain\'s, when regex has nothing to fall back to', () => {
      const ai = withServiceTypeAndPrefTech('ran-energy-optimisation', 'private-wireless'); // not valid for ran-energy
      const regex = withServiceTypeAndPrefTech('ran-energy-optimisation', undefined);
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'domain6', RAN_ENERGY_ACCESS_TECH_ALIASES);

      expect((merged.requestBody as any).expression.expressionValue.context.preferences).toBeUndefined();
    });
  });

  // ── Ambiguity precedence ────────────────────────────────────────────────
  // A single-path resolution must never SILENTLY override an ambiguity
  // verdict from the other path — that would re-introduce the exact guessing
  // the feature prevents (e.g. AI says "could be LB or surgical", regex
  // silently picks surgical with no visibility into the contest). PRD #68
  // changes this from a silent-override *prevention* into a silent-override
  // *gate*: when exactly one path is ambiguous and the other resolved
  // confidently, that confident resolution is surfaced (not discarded), but
  // gated behind a DOMAIN_AMBIGUITY_DIVERGENCE warning that requires an
  // explicit human override:true to dispatch — the human validates the
  // outcome instead of the system either guessing silently or hard-blocking
  // with no path forward. Only when BOTH paths are ambiguous (amb3 below) is
  // there truly no confident answer to surface, and the original hard block
  // remains.
  describe('ambiguity precedence', () => {
    test('AI ambiguity + confident regex resolution — regex surfaced with override-gated divergence warning (PRD #68)', () => {
      const merged = mergeAIandRegexResults(ambiguousResult(), resolved(), mockLogger, 'amb1');

      // Regex's full resolution is preserved, not discarded.
      expect(merged.resolved).toBe(true);
      expect(merged.specification).toEqual(resolved().specification);
      expect(merged.constraints).toEqual(resolved().constraints);
      // The contest is still visible...
      expect(merged.ambiguous).toBe(true);
      expect(merged.candidates).toHaveLength(2);
      // ...but no longer a hard, unconditional block.
      expect(merged.refinementNeeded).toBeUndefined();
      expectDeterministicWording(
        merged,
        'DOMAIN_AMBIGUITY_DIVERGENCE',
        'AI flagged competing services (surgical-connectivity, load-balancing), but deterministic resolution resolved confidently to "surgical-connectivity".' + dispatchWithheld('service'),
      );
    });

    test('regex ambiguity + confident AI resolution — AI surfaced with override-gated divergence warning (PRD #68, symmetric)', () => {
      const merged = mergeAIandRegexResults(resolved(), ambiguousResult(), mockLogger, 'amb2');

      expect(merged.resolved).toBe(true);
      expect(merged.specification).toEqual(resolved().specification);
      expect(merged.ambiguous).toBe(true);
      expect(merged.candidates).toHaveLength(2);
      expect(merged.refinementNeeded).toBeUndefined();
      expectDeterministicWording(
        merged,
        'DOMAIN_AMBIGUITY_DIVERGENCE',
        'Deterministic resolution flagged competing services (surgical-connectivity, load-balancing), but AI resolved confidently to "surgical-connectivity".' + dispatchWithheld('service'),
      );
    });

    // CodeRabbit finding (PR #69): mirrors the hard-block branch's own
    // operation backfill immediately below in this file — the divergence
    // branch spreads confidentResult, so if that side is missing `operation`
    // entirely (e.g. AI is confident but wrote no operation object; an
    // incomplete one is kept with the service's values since issue #275), the
    // merged result must fall back to the ambiguous side's independently-
    // computed operation classification rather than silently losing it.
    test('backfills operation from the ambiguous side when the confident side omits it', () => {
      const aiConfidentNoOperation = resolved({ operation: undefined });
      const regexAmbiguousWithOperation: IntentResolutionResult = {
        ...ambiguousResult(),
        operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.6 },
      };
      const merged = mergeAIandRegexResults(aiConfidentNoOperation, regexAmbiguousWithOperation, mockLogger, 'amb8');

      expect(merged.operation).toEqual(regexAmbiguousWithOperation.operation);
    });

    test('both paths ambiguous — hard block unchanged, no override-gated warning (regression guard)', () => {
      // AI flagged ambiguity but emitted no candidates; regex has them.
      const aiNoCandidates = ambiguousResult([]);
      const merged = mergeAIandRegexResults(aiNoCandidates, ambiguousResult(), mockLogger, 'amb3');

      expect(merged.resolved).toBe(false);
      expect(merged.refinementNeeded).toBe(true);
      expect(merged.ambiguous).toBe(true);
      expect(merged.candidates).toHaveLength(2);
      expect(merged.warnings?.some((w) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE')).toBeFalsy();
    });

    // Reproduces a live bug found via manual testing: for "provision ran
    // surgical slice in sydney", regex deterministically resolves cleanly to
    // surgical-connectivity (exact alias match, confidence 1.0 per
    // scoreAliasMatch) — "ran" alone isn't a recognized RAN-domain alias, so
    // regex itself never calls this ambiguous. The AI path, however,
    // sometimes judges it ambiguous between RAN and surgical and reports its
    // own approximate confidence (0.9) for the surgical candidate. Before the
    // fix, the merge took AI's ambiguous result wholesale and never
    // cross-checked its candidate confidence against regex's precise,
    // already-computed value for the same serviceType.
    //
    // Note: this must NOT be implemented by having a clean (non-ambiguous)
    // regexResult carry a public `candidates` field — that field is a
    // documented part of the wire contract meaning "this request is
    // ambiguous", and a clean resolution exposing it regressed
    // "returns ambiguous:false and no candidates when single domain matches"
    // in tests/integration/tools/intent-edge-cases-1.test.ts. Instead, the merge
    // cross-references regexResult's ordinary entityConfidence/constraints
    // (which every resolved result already has) by serviceType.
    //
    // PRD #68: this scenario is now ALSO the AI-ambiguous+regex-confident
    // override-gated case — regex's resolution is surfaced (not just its
    // candidate confidence borrowed onto a still-blocked result), so the
    // confidence-patching behavior is proven alongside the new dispatchable-
    // with-override outcome, not instead of it.
    test('prefers regex candidate confidence over AI ambiguity when regex resolved the same serviceType cleanly', () => {
      const ai = ambiguousResult([
        { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 0.9 },
      ]);
      // Regex resolved cleanly (not ambiguous, no `candidates` field) at 1.0.
      const regex = resolved({
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'amb4');

      expect(merged.ambiguous).toBe(true);
      expect(merged.candidates).toHaveLength(1);
      expect(merged.candidates?.[0]?.confidence).toBe(1.0);
      // PRD #68: regex's confident resolution is now surfaced, override-gated.
      expect(merged.resolved).toBe(true);
      expect(merged.warnings?.some((w) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE')).toBe(true);
    });

    // Interaction bug found via rebase onto main (2026-07-28): the
    // divergence branch spreads confidentResult (which rarely has its own
    // `guidance` — it succeeded), so without carrying over the ambiguous
    // side's descriptive text, the top-level `guidance` field was silently
    // empty on an ambiguous:true, override-gated result — unlike every
    // other ambiguous response shape in this file. Downstream, an empty
    // guidance + operation.operation:'unknown' (a real case: confident
    // resolution does not imply a determined verb, e.g. "surgical slice
    // with load balancing in Sydney" has no create/delete/show verb) let
    // handleResolveIntentTool's M4 gate overwrite it with a generic
    // OPERATION_UNDETERMINED message, discarding the domain context this
    // whole branch exists to preserve. See
    // intent-resolution-ambiguity-guidance-precedence.test.ts for the
    // end-to-end (handleResolveIntentTool-level) proof of the same fix.
    test('carries over the ambiguous side\'s guidance text (AI-ambiguous direction)', () => {
      const merged = mergeAIandRegexResults(ambiguousResult(), resolved(), mockLogger, 'amb5');

      expect(merged.guidance).toBe('Your intent matches multiple services. Please specify which one you need.');
    });

    test('carries over the ambiguous side\'s guidance text (regex-ambiguous direction, symmetric)', () => {
      const merged = mergeAIandRegexResults(resolved(), ambiguousResult(), mockLogger, 'amb6');

      expect(merged.guidance).toBe('Your intent matches multiple services. Please specify which one you need.');
    });

    test('does not override an existing guidance on the confident side (regression guard)', () => {
      const merged = mergeAIandRegexResults(
        ambiguousResult(),
        resolved({ guidance: 'already set by something else' }),
        mockLogger,
        'amb7'
      );

      expect(merged.guidance).toBe('already set by something else');
    });
  });

  // ── Draft/submit reconciliation ─────────────────────────────────────────
  // submit is a deterministic decision (NLP keyword + explicit override), so the
  // regex path is authoritative for it — AI variance must not flip Draft vs
  // Acknowledged. AI still owns the semantic resolution (spec/service/location).
  describe('draft/submit reconciliation', () => {
    const submitField = (r: IntentResolutionResult) =>
      (r.requestBody as Record<string, unknown>).submit;

    const withBody = (submit: boolean, extra: Partial<IntentResolutionResult> = {}) =>
      resolved({ requestBody: { submit, name: 'x' }, ...extra });

    test('takes submit from regex when both agree (boost path)', () => {
      const ai = withBody(true);                                  // AI: acknowledged
      const regex = withBody(false, { draftDetectedInNLP: true }); // regex: inferred draft
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'd1');

      expect(submitField(merged)).toBe(false);   // regex wins
      expect(merged.draftDetectedInNLP).toBe(true);
      expect(merged.confidence).toBe(1.0);        // boost still applies
    });

    test('reconciles submit even when AI and regex diverge on resolution', () => {
      const ai = withBody(true, {
        operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 },
        specification: { specId: 'ispec-lb-001', specKey: 'k', expressionIri: 'iri' },
        constraints: { locationId: 'AU-NSW-SYD-DC-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
      });
      const regex = withBody(false, {
        operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.6 },
        draftDetectedInNLP: true,
      }); // Operations agree; location diverges (AI's DC-001 vs regex's default HOSP-001)
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'd2');

      expect(merged.specification?.specId).toBe('ispec-lb-001'); // AI owns the resolution
      expect(submitField(merged)).toBe(false);                   // regex owns submit
      expect(merged.warnings?.some((w) => w.reason === 'LOCATION_DIVERGENCE')).toBe(true);
    });

    test('carries the SUBMIT_OVERRIDE warning from regex', () => {
      const ai = withBody(false);
      const regex = withBody(true, {
        draftDetectedInNLP: true,
        warnings: [{ code: 'SUBMIT_OVERRIDE', reason: 'NL_DRAFT_OVERRIDDEN', message: 'x', httpStatus: 200 }],
      });
      const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'd3');

      expect(submitField(merged)).toBe(true);
      expect(merged.draftDetectedInNLP).toBe(true);
      expect(merged.warnings?.some((w) => w.reason === 'NL_DRAFT_OVERRIDDEN')).toBe(true);
    });

    test('keeps AI submit when regex did not resolve', () => {
      const ai = withBody(true);
      const merged = mergeAIandRegexResults(ai, failed(), mockLogger, 'd4');

      expect(submitField(merged)).toBe(true); // no regex authority to borrow
    });
  });
});

// ── Every dispatch-gating warning says that dispatch is withheld ───────────
// OpenSpec `state-dispatch-withheld-in-gating-warnings` (design D1, D2, D8) and `audit-accepted-dispatch-overrides`
// (design D5). The set below is spelled out on purpose: it mirrors DISPATCH_GATING_WARNING_REASONS in
// src/tools/intent-resolution.ts, which is not exported (a drift test below reads the literal out of the source).
// A reason added to that set without a row here, or a row whose message loses its closing sentence, is then a
// conscious decision and not an accident. Each row emits the reason through the merge, using this file's own
// builders, and pins the closing sentence (not the whole text: the exact texts are pinned per reason above and in
// the ai-only gate file). Three forms exist:
//   - the override form, ` Dispatch is withheld. Confirm the <noun>, then use override:true ...`: the value is named
//     in the message or visible in the preview and a human confirms it. `location` for both location warnings.
//   - the re-send form, ` Dispatch is withheld. Re-send the request with an explicit operation and, for an existing
//     resource, its id.`: AI_ONLY_UNCORROBORATED, and OPERATION_DIVERGENCE against a concrete deterministic operation,
//     where an override would lift the exact exposure the hold exists for (issue #237 Phase 1, design D5).
//   - the contradicted-reading form, ` Dispatch is withheld. Re-send the request naming the specification and service type
//     you want.`: VERIFICATION_CONTRADICTED only (issue #347, design D4). It is not emitted by the merge; its rows use the
//     handler's rule instead.
describe('every dispatch-gating warning states that dispatch is withheld (merge level)', () => {
  const withPrefTech = (value: string) => ({ expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: value } } } } });
  const sydHospConstraints = resolved().constraints!;
  const aiOnlyConfidence = { location: 0.9, serviceType: 1.0, spec: 1.0 }; // no locationStatus: AI never supplies one
  const aiCreate = { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.85, reason: 'inferred' } as const;

  // [label, reason, closing sentence, emit]
  type Row = [label: string, reason: string, closing: string, emit: () => IntentResolutionResult];

  // The six reasons that keep the override sentence, plus OPERATION_DIVERGENCE when the deterministic path
  // classified no operation (unknown or absent): the PRD #57 flow an override exists for.
  const OVERRIDE_ROWS: Row[] = [
    ['OPERATION_DIVERGENCE, deterministic operation unknown', 'OPERATION_DIVERGENCE', dispatchWithheld('operation'), () => mergeAIandRegexResults(
      resolved({ operation: aiCreate }),
      resolved({ operation: { operation: 'unknown', operationClass: 'unknown', inScope: false, service: 'ic-ms', confidence: 0.0, reason: 'unresolvable' } }),
      mockLogger, 'gw-operation-unknown')],
    ['OPERATION_DIVERGENCE, deterministic operation absent', 'OPERATION_DIVERGENCE', dispatchWithheld('operation'), () => mergeAIandRegexResults(
      resolved({ operation: aiCreate }), resolved({ operation: undefined }), mockLogger, 'gw-operation-absent')],
    ['LOCATION_DIVERGENCE', 'LOCATION_DIVERGENCE', dispatchWithheld('location'), () => mergeAIandRegexResults(
      resolved({ constraints: { ...sydHospConstraints, locationId: 'sydney-melbourne' } }), resolved(), mockLogger, 'gw-location')],
    ['PREFERENCE_DIVERGENCE', 'PREFERENCE_DIVERGENCE', dispatchWithheld('preference'), () => mergeAIandRegexResults(
      resolved({ requestBody: withPrefTech('5G') }), resolved({ requestBody: withPrefTech('fibre') }), mockLogger, 'gw-preference', SURGICAL_ACCESS_TECH_ALIASES)],
    ['TARGETS_DIVERGENCE', 'TARGETS_DIVERGENCE', dispatchWithheld('targets'), () => mergeAIandRegexResults(
      resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } }),
      resolved({ targets: { maxLatencyMs: 20, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 } }),
      mockLogger, 'gw-targets')],
    ['CONSTRAINTS_DIVERGENCE', 'CONSTRAINTS_DIVERGENCE', dispatchWithheld('constraints'), () => mergeAIandRegexResults(
      resolved({ constraints: { ...sydHospConstraints, serviceClass: 'critical-gold' } }),
      resolved({ constraints: { ...sydHospConstraints, serviceClass: 'standard-bronze' } }),
      mockLogger, 'gw-constraints')],
    ['LOCATION_NOT_GROUNDED', 'LOCATION_NOT_GROUNDED', dispatchWithheld('location'), () => mergeAIandRegexResults(
      resolved({ entityConfidence: aiOnlyConfidence }), failed('SPEC_NOT_FOUND'), mockLogger, 'gw-not-grounded')],
    ['DOMAIN_AMBIGUITY_DIVERGENCE', 'DOMAIN_AMBIGUITY_DIVERGENCE', dispatchWithheld('service'), () => mergeAIandRegexResults(
      ambiguousResult(), resolved(), mockLogger, 'gw-domain')],
  ];

  const RESEND_ROWS: Row[] = [
    ['OPERATION_DIVERGENCE, deterministic operation concrete (deleteIntent against AI createIntent)', 'OPERATION_DIVERGENCE', dispatchWithheldResend(), () => mergeAIandRegexResults(
      resolved({ operation: aiCreate }),
      resolved({ operation: { operation: 'deleteIntent', operationClass: 'destructive', inScope: true, service: 'ic-ms', confidence: 0.9 } }),
      mockLogger, 'gw-operation-concrete')],
    ['OPERATION_DIVERGENCE, deterministic operation concrete (createIntent against AI deleteIntent)', 'OPERATION_DIVERGENCE', dispatchWithheldResend(), () => mergeAIandRegexResults(
      resolved({ operation: { operation: 'deleteIntent', operationClass: 'destructive', inScope: false, service: 'ic-ms', confidence: 0.8 } }),
      resolved({ operation: { operation: 'createIntent', operationClass: 'create', inScope: true, service: 'ic-ms', confidence: 0.9 } }),
      mockLogger, 'gw-operation')],
    // An AI-only write with an empty location is the case LOCATION_NOT_GROUNDED skips, so only the backstop gates it.
    ['AI_ONLY_UNCORROBORATED', 'AI_ONLY_UNCORROBORATED', dispatchWithheldResend(), () => mergeAIandRegexResults(
      resolved({ constraints: { ...sydHospConstraints, locationId: '' }, entityConfidence: aiOnlyConfidence }), failed('SPEC_NOT_FOUND'), mockLogger, 'gw-ai-only')],
  ];

  // VERIFICATION_CONTRADICTED is not a merge warning: the handler computes it after the merge, from the per-field comparison of
  // the returned reading (issue #347, design D5). Its row emits it through that rule, on the states a contradicted specification
  // and a contradicted service type give.
  const contradicted = (field: 'specification' | 'serviceType') =>
    ({ overall: 'contradicted', operation: 'verified', serviceType: 'verified', location: 'verified', specification: 'verified', [field]: 'contradicted' }) as const;
  const NO_CHECKS = { operationContradicted: false, inconsistentBodyFields: [], specNotInCatalogue: false, specServiceTypeDomainMismatch: false };
  const HOLD_ROWS: Row[] = [
    ['VERIFICATION_CONTRADICTED, the specification', 'VERIFICATION_CONTRADICTED', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(contradicted('specification'), [], NO_CHECKS) })],
    ['VERIFICATION_CONTRADICTED, the service type', 'VERIFICATION_CONTRADICTED', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(contradicted('serviceType'), [], NO_CHECKS) })],
    // REQUEST_BODY_INCONSISTENT is the handler's too (OpenSpec change close-contradicted-reading-gaps, issue #388, design D3):
    // a request body that does not carry the identity its own result returns, where the deterministic path has none.
    ['REQUEST_BODY_INCONSISTENT, the specification', 'REQUEST_BODY_INCONSISTENT', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(undefined, [], { ...NO_CHECKS, inconsistentBodyFields: ['specification'] }) })],
    ['REQUEST_BODY_INCONSISTENT, the service type', 'REQUEST_BODY_INCONSISTENT', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(undefined, [], { ...NO_CHECKS, inconsistentBodyFields: ['serviceType'] }) })],
    // SPEC_NOT_IN_CATALOGUE is the handler's as well (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design D3):
    // the specification the result returns is no single catalogue row, where the deterministic path has no specification.
    ['SPEC_NOT_IN_CATALOGUE', 'SPEC_NOT_IN_CATALOGUE', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(undefined, [], { ...NO_CHECKS, specNotInCatalogue: true }) })],
    // SPEC_SERVICE_TYPE_DOMAIN_MISMATCH is the handler's as well (OpenSpec change hold-service-type-outside-spec-domain, issue #430,
    // design D1): the service type the result returns is not one of the domain of the catalogue row it names, where the
    // deterministic path has no specification.
    ['SPEC_SERVICE_TYPE_DOMAIN_MISMATCH', 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH', dispatchWithheldVerification(), () =>
      ({ resolved: true, warnings: verificationContradictionWarnings(undefined, [], { ...NO_CHECKS, specServiceTypeDomainMismatch: true }) })],
  ];
  // The handler's OPERATION_DIVERGENCE on a contradicted operation the merge did not report (issue #378, design D1): the
  // operation re-send sentence, as the merge's own unmarked divergence ends.
  RESEND_ROWS.push(['OPERATION_DIVERGENCE, added by the handler on a contradicted operation the merge did not report', 'OPERATION_DIVERGENCE', dispatchWithheldResend(), () =>
    ({ resolved: true, warnings: verificationContradictionWarnings(undefined, [], { ...NO_CHECKS, operationContradicted: true }) })]);

  const messageOf = (reason: string, emit: () => IntentResolutionResult) => emit().warnings?.find((w) => w.reason === reason)?.message;

  test.each([...OVERRIDE_ROWS, ...RESEND_ROWS, ...HOLD_ROWS])('%s: the message says dispatch is withheld and ends with its closing sentence', (_label, reason, closing, emit) => {
    const message = messageOf(reason, emit);

    expect(message).toBeDefined();
    expect(message).toMatch(/dispatch is withheld/i);
    expect(message?.slice(-closing.length)).toBe(closing);
  });

  test.each(OVERRIDE_ROWS)('%s: still ends with the override sentence', (_label, reason, _closing, emit) => {
    const message = messageOf(reason, emit);

    expect(message).toMatch(/, then use override:true to dispatch if the operation allows an override\.$/);
  });

  test.each(RESEND_ROWS)('%s: ends with the re-send sentence and does not mention override in any letter case', (_label, reason, _closing, emit) => {
    const message = messageOf(reason, emit);

    expect(message).toMatch(/ Dispatch is withheld\. Re-send the request with an explicit operation and, for an existing resource, its id\.$/);
    expect(message).not.toMatch(/override/i);
  });

  test.each(HOLD_ROWS)('%s: ends with the hold\'s own sentence, not the operation re-send one, and does not mention override in any letter case', (_label, reason, _closing, emit) => {
    const message = messageOf(reason, emit);

    expect(message).toMatch(/ Dispatch is withheld\. Re-send the request naming the specification and service type you want\.$/);
    expect(message).not.toContain(dispatchWithheldResend());
    expect(message).not.toMatch(/override/i);
  });

  test('every member of DISPATCH_GATING_WARNING_REASONS (read from the source) has a row here, and each row says "dispatch is withheld" in any letter case', () => {
    const source = fs.readFileSync(fileURLToPath(new URL('../../../src/tools/intent-resolution.ts', import.meta.url)), 'utf8');
    const literal = /DISPATCH_GATING_WARNING_REASONS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? '';
    const members = [...literal.replace(/\/\/.*$/gm, '').matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]);
    const rows = [...OVERRIDE_ROWS, ...RESEND_ROWS, ...HOLD_ROWS];

    // Twelve reasons today (VERIFICATION_CONTRADICTED joined in issue #347, REQUEST_BODY_INCONSISTENT in issue #388,
    // SPEC_NOT_IN_CATALOGUE in issue #407, SPEC_SERVICE_TYPE_DOMAIN_MISMATCH in issue #430); the parse must have found them, so
    // an empty parse cannot pass this test.
    expect(members).toHaveLength(12);
    expect([...new Set(rows.map(([, reason]) => reason))].sort()).toEqual([...members].sort());
    for (const [label, reason, , emit] of rows) {
      expect(messageOf(reason, emit), label).toMatch(/dispatch is withheld/i);
    }
  });
});

// ── AI response completeness validation ─────────────────────────────────────
// Reproduces a live bug found via manual testing: the Copilot backend can
// return syntactically valid JSON that claims resolved:true while omitting
// serviceType/specId — e.g. for "save power on radio network in Sydney" or
// "optimise base station energy in Sydney metro" (both should resolve to
// ran-energy-optimisation). parseAIResponse only checks the response parses
// as JSON, so this corrupted "success" passed straight through to callers
// before validateAIResolvedResult existed.
describe('validateAIResolvedResult', () => {
  test('passes through a complete resolved:true result unchanged', () => {
    const ai = resolved();
    expect(validateAIResolvedResult(ai, mockLogger, 'v1')).toBe(ai);
  });

  test('passes through a resolved:false result unchanged (nothing to validate)', () => {
    const ai = failed();
    expect(validateAIResolvedResult(ai, mockLogger, 'v2')).toBe(ai);
  });

  // Confirmed live 2026-07-22: for a genuinely ambiguous intent ("submit my
  // intent specification draft"), claude-haiku-4.5 returned resolved:false
  // with a truthy `operation` object but operation.operation: null and
  // operationClass/inScope omitted entirely -- mirroring the "ambiguous
  // domain" candidates pattern but not satisfying
  // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's required string/boolean fields. This
  // passed straight through validateAIResolvedResult (which only sanitized
  // resolved:true results) all the way to a hard MCP protocol error instead
  // of a graceful fallback to regex's own operation classification.
  // Since OpenSpec keep-ai-operation-on-broken-core-fields (issue #275) the object is kept with the service's values in the
  // broken fields rather than dropped: dropping it handed a both-resolved result to the deterministic operation, which
  // released a divergence hold. Either way the response satisfies the output schema.
  test('keeps an incomplete operation object (operation.operation not a string) with the service\'s values, even when resolved:false', () => {
    const ai: IntentResolutionResult = {
      resolved: false,
      refinementNeeded: true,
      ambiguous: true,
      operation: { operation: null as unknown as string, confidence: 0.5, reason: 'ambiguous', service: 'id-ms' } as unknown as IntentResolutionResult['operation'],
      errors: [{ code: 'VALIDATION_FAILED', reason: 'MISSING_CONTEXT', message: 'x', httpStatus: 422 }],
    };
    const result = validateAIResolvedResult(ai, mockLogger, 'v8');
    expect(result.operation).toEqual({ operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.5, reason: 'ambiguous', service: 'id-ms' });
    expect(result.resolved).toBe(false);
  });

  test('keeps an incomplete operation object (operationClass missing) with the service\'s value, even when resolved:true', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', confidence: 0.9, reason: 'defined', service: 'ic-ms', inScope: true } as unknown as IntentResolutionResult['operation'],
    });
    const result = validateAIResolvedResult(ai, mockLogger, 'v9');
    expect(result.operation).toEqual({ operation: 'createIntent', operationClass: 'unknown', confidence: 0.9, reason: 'defined', service: 'ic-ms', inScope: true });
  });

  test('leaves a complete operation object untouched', () => {
    const ai = resolved({
      operation: { operation: 'createIntent', confidence: 0.9, reason: 'defined', service: 'ic-ms', operationClass: 'create', inScope: true },
    });
    const result = validateAIResolvedResult(ai, mockLogger, 'v10');
    expect(result.operation?.operation).toBe('createIntent');
  });

  test('leaves an absent operation object untouched (nothing to strip)', () => {
    const ai = resolved({ operation: undefined });
    const result = validateAIResolvedResult(ai, mockLogger, 'v11');
    expect(result.operation).toBeUndefined();
  });

  test('downgrades to failed when resolved:true but serviceType is missing', () => {
    const ai = resolved({ constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: '', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true } });
    const result = validateAIResolvedResult(ai, mockLogger, 'v3');

    expect(result.resolved).toBe(false);
    expect(result.errors?.[0]?.reason).toBe('INCOMPLETE_AI_RESPONSE');
  });

  test('downgrades to failed when resolved:true but specId is missing', () => {
    const ai = resolved({ specification: { specId: '', specKey: 'k', expressionIri: 'iri' } });
    const result = validateAIResolvedResult(ai, mockLogger, 'v4');

    expect(result.resolved).toBe(false);
    expect(result.errors?.[0]?.reason).toBe('INCOMPLETE_AI_RESPONSE');
  });

  // An empty locationId on a real resolution is a legitimate flow-through
  // state (location omitted from the intent) — must NOT be downgraded.
  test('does not downgrade when locationId is empty but serviceType/specId are present', () => {
    const ai = resolved({ constraints: { locationId: '', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: false } });
    expect(validateAIResolvedResult(ai, mockLogger, 'v5')).toBe(ai);
  });

  // Reproduces a live bug found via manual testing: for "create load balancer
  // with 99.99% availability" (no location text), the system prompt's own
  // few-shot JSON example uses the literal placeholder "<resolved
  // locationId>" to describe the field — the AI occasionally echoes that
  // placeholder text verbatim into locationId instead of substituting a
  // real value or an empty string. This must be normalized to '', not
  // treated as either a real location or a missing-field failure.
  test('sanitizes a literal locationId placeholder echo to an empty string', () => {
    const ai = resolved({ constraints: { locationId: '<locationId>', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: false } });
    const result = validateAIResolvedResult(ai, mockLogger, 'v6');

    expect(result.resolved).toBe(true);
    expect(result.constraints?.locationId).toBe('');
  });

  // Reproduces a live crash found via manual integration testing (server logs):
  // "TypeError: value.trim is not a function" at stripPlaceholderEcho, for the
  // intent "create surgical slice in Sydney and Melbourne". The AI's JSON
  // output isn't guaranteed to match the TS-declared `locationId: string` type
  // — for a two-location intent, the AI apparently returns a non-string value
  // (e.g. an array of both names) some of the time, and the old
  // `value.trim()` call (typed as `string | undefined`, but fed unvalidated
  // parsed JSON) threw instead of sanitizing.
  test('sanitizes a non-string locationId (e.g. an array) instead of crashing', () => {
    const ai = resolved({
      constraints: {
        locationId: ['Sydney', 'Melbourne'] as unknown as string,
        serviceType: 'surgical-connectivity',
        serviceClass: 'critical-gold',
        priority: 'critical',
        redundancyRequired: true,
      },
    });

    expect(() => validateAIResolvedResult(ai, mockLogger, 'v7')).not.toThrow();
    const result = validateAIResolvedResult(ai, mockLogger, 'v7');
    expect(result.resolved).toBe(true);
    expect(result.constraints?.locationId).toBe('');
  });
});

// Confirmed live 2026-07-22: claude-haiku-4.5's chain-of-thought reasoning
// sometimes includes an intermediate JSON-like snippet mid-explanation
// (e.g. showing a partial object while reasoning through defaults) before
// the real, complete answer in a final fenced ```json block. The old
// first-`{`-to-last-`}` greedy regex spanned BOTH fragments plus all the
// prose/markdown between them, producing invalid JSON and a generic
// PARSE_FAILURE — silently discarding a perfectly good, complete answer.
describe('parseAIResponse', () => {
  test('parses a plain JSON object with no surrounding text (regression)', () => {
    const finalMessage = '{"resolved": true, "confidence": 1.0}';
    const result = parseAIResponse(finalMessage);
    expect(result.resolved).toBe(true);
    expect(result.confidence).toBe(1.0);
  });

  test('parses a single fenced ```json block with prose around it (regression)', () => {
    const finalMessage = 'Here is my answer:\n\n```json\n{"resolved": true, "confidence": 0.9}\n```\n\nDone.';
    const result = parseAIResponse(finalMessage);
    expect(result.resolved).toBe(true);
    expect(result.confidence).toBe(0.9);
  });

  test('uses the LAST fenced json block when an earlier intermediate JSON-like snippet appears mid-reasoning (the live bug)', () => {
    const finalMessage = `
## Step 3: Apply Defaults
\`\`\`json
{
  "redundancyRequired": true,
  "locationType": "datacenter",
  "geographicScope": "metro"
}
\`\`\`

**Note**: preferences omitted.

## Response

\`\`\`json
{"resolved": true, "confidence": 1.0, "constraints": {"locationId": "AU-QLD-TSV-REG-001"}}
\`\`\`
`;
    const result = parseAIResponse(finalMessage);
    expect(result.resolved).toBe(true);
    expect(result.confidence).toBe(1.0);
    expect(result.constraints?.locationId).toBe('AU-QLD-TSV-REG-001');
  });

  test('falls back to brace-matching when no fenced block is present (regression)', () => {
    const finalMessage = 'The answer is {"resolved": true, "confidence": 0.8} as shown.';
    const result = parseAIResponse(finalMessage);
    expect(result.resolved).toBe(true);
    expect(result.confidence).toBe(0.8);
  });

  test('returns PARSE_FAILURE when no JSON can be found at all (regression)', () => {
    const result = parseAIResponse('I could not determine an answer.');
    expect(result.resolved).toBe(false);
    expect(result.errors?.[0]?.reason).toBe('PARSE_FAILURE');
  });
});

// Regression: TARGET_QUALIFIER_UNPARSED is generated inside
// intentRegexResolution against regex's OWN targets, but when AI also
// succeeds, mergeAIandRegexResults returns aiResult (AI stays authoritative
// per reconcileTargetsFromRegex) and discards regexResult.warnings entirely
// — so a warning attached only in the regex path is silently lost in the
// common AI-succeeds case unless the merge stage re-derives it against AI's
// own final targets. Caught live: "mobile broadband ... high availability"
// resolved via the AI path with no warning until this was added.
describe('mergeAIandRegexResults > target qualifier warnings (merge stage)', () => {
  test('warns against AI\'s own targets when AI succeeds and its resolved value is below the high bar', () => {
    const ai = resolved({ targets: { maxLatencyMs: 50, minAvailabilityPercent: 99.5, maxJitterMs: 15, maxPacketLossPercent: 0.5 } });
    const regex = resolved({ targets: { maxLatencyMs: 50, minAvailabilityPercent: 99.5, maxJitterMs: 15, maxPacketLossPercent: 0.5 } });

    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'target-qualifier-merge-warn', undefined, undefined, 'mobile broadband in Sydney with high availability');

    expect(merged.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBe(true);
  });

  test('does not warn when AI\'s own resolved value already meets the high bar', () => {
    const ai = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01 } });
    const regex = resolved({ targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01 } });

    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'target-qualifier-merge-no-warn', undefined, undefined, 'load balancer in Sydney with high availability');

    expect(merged.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
  });

  test('does not warn when no intent text is passed (backward-compatible no-op)', () => {
    const ai = resolved({ targets: { maxLatencyMs: 50, minAvailabilityPercent: 99.5, maxJitterMs: 15, maxPacketLossPercent: 0.5 } });
    const regex = resolved({ targets: { maxLatencyMs: 50, minAvailabilityPercent: 99.5, maxJitterMs: 15, maxPacketLossPercent: 0.5 } });

    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'target-qualifier-merge-no-intent');

    expect(merged.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
  });
});
