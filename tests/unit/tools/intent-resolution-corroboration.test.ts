/**
 * PRD #71: an ordinary AI/regex divergence on `targets`/`constraints`
 * (TARGETS_DIVERGENCE/CONSTRAINTS_DIVERGENCE) is indistinguishable, today,
 * from a case where AI's value is corroborated by NEITHER the regex-resolved
 * value NOR the system's domain-agnostic hardcoded fallback default (the
 * `HARDCODED_RESOLUTION_DEFAULTS` object `parseDefaultsFromConfig` falls back
 * to when a field is missing from the KB's own `resolution-config.md`
 * defaults block). The latter is a much stronger signal of AI hallucination
 * or a KB-lookup miss — live-observed for "create a load balancer in
 * Melbourne", where AI's `maxPacketLossPercent: 0.5` matched neither the
 * regex/KB-resolved `0.01` nor the hardcoded fallback `0.1`.
 *
 * This does NOT change dispatch.ready (already correctly gated to false by
 * DISPATCH_GATING_WARNING_REASONS for any TARGETS_DIVERGENCE/
 * CONSTRAINTS_DIVERGENCE — see intent-resolution-divergence-gate.test.ts) or
 * which value wins (AI stays authoritative regardless). It only adds a
 * second, additive warning (`AI_VALUE_UNCORROBORATED`) naming the subset of
 * diverging fields that are uncorroborated by both sources, so a human/
 * override workflow can triage severity from the response alone.
 */
import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { mergeAIandRegexResults } from '../../../src/tools/intent-resolution.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// Mirrors intent-resolution-merge.test.ts's `resolved()` helper.
function resolved(overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 1.0,
    entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
    specification: { specId: 'ispec-lb-001', specKey: 'k', expressionIri: 'iri' },
    constraints: { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
    ...overrides,
  };
}

// The domain-agnostic hardcoded fallback (parseDefaultsFromConfig's seed
// object, HARDCODED_RESOLUTION_DEFAULTS in src/tools/intent-resolution.ts):
// priority 'standard', serviceClass 'standard', maxLatencyMs 50,
// minAvailabilityPercent 99.9, maxJitterMs 10, maxPacketLossPercent 0.1,
// redundancyRequired false. The load-balancer domain's own KB config
// (regex's resolved value below) deliberately differs from every one of
// these fields, so "matches regex" and "matches hardcoded default" are
// always distinguishable in these fixtures.
const KB_TARGETS = { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 5, maxPacketLossPercent: 0.01 };
const KB_CONSTRAINTS = { locationId: 'AU-VIC-MEL-REG-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true };

function hasWarning(result: IntentResolutionResult, reason: string): boolean {
  return result.warnings?.some((w) => w.reason === reason) ?? false;
}
function warningFor(result: IntentResolutionResult, reason: string) {
  return result.warnings?.find((w) => w.reason === reason);
}

describe('AI_VALUE_UNCORROBORATED — targets', () => {
  test('AI value matches neither regex nor hardcoded default → AI_VALUE_UNCORROBORATED naming the field, alongside TARGETS_DIVERGENCE', () => {
    // Live-observed case: AI's packet loss (0.5) matches neither KB (0.01) nor hardcoded (0.1).
    const ai = resolved({ targets: { ...KB_TARGETS, maxPacketLossPercent: 0.5 } });
    const regex = resolved({ targets: { ...KB_TARGETS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-targets-1');

    expect(hasWarning(merged, 'TARGETS_DIVERGENCE')).toBe(true);
    const warning = warningFor(merged, 'AI_VALUE_UNCORROBORATED');
    expect(warning).toBeDefined();
    expect(warning?.message).toContain('maxPacketLossPercent');
    expect(warning?.message).toContain('matches neither the deterministic path\'s resolved value nor the system\'s fallback default');
    // AI still stays authoritative regardless of corroboration status.
    expect(merged.targets?.maxPacketLossPercent).toBe(0.5);
  });

  test('AI value diverges from regex but matches the hardcoded fallback default → TARGETS_DIVERGENCE only, no AI_VALUE_UNCORROBORATED', () => {
    // AI's latency (50, the hardcoded default) diverges from KB's 10, but is
    // corroborated by the hardcoded default — an ordinary divergence, not a
    // hallucination signal.
    const ai = resolved({ targets: { ...KB_TARGETS, maxLatencyMs: 50 } });
    const regex = resolved({ targets: { ...KB_TARGETS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-targets-2');

    expect(hasWarning(merged, 'TARGETS_DIVERGENCE')).toBe(true);
    expect(hasWarning(merged, 'AI_VALUE_UNCORROBORATED')).toBe(false);
  });

  test('AI value matches regex (no divergence) → neither TARGETS_DIVERGENCE nor AI_VALUE_UNCORROBORATED, regardless of hardcoded default', () => {
    const ai = resolved({ targets: { ...KB_TARGETS } });
    const regex = resolved({ targets: { ...KB_TARGETS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-targets-3');

    expect(hasWarning(merged, 'TARGETS_DIVERGENCE')).toBe(false);
    expect(hasWarning(merged, 'AI_VALUE_UNCORROBORATED')).toBe(false);
  });

  test('multiple diverging fields, only a subset uncorroborated → AI_VALUE_UNCORROBORATED names only that subset', () => {
    const ai = resolved({
      targets: {
        ...KB_TARGETS,
        maxLatencyMs: 50, // diverges from regex (10) but matches hardcoded default — ordinary
        maxPacketLossPercent: 0.5, // diverges from both regex (0.01) and hardcoded (0.1) — uncorroborated
      },
    });
    const regex = resolved({ targets: { ...KB_TARGETS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-targets-4');

    const divergence = warningFor(merged, 'TARGETS_DIVERGENCE');
    expect(divergence?.message).toContain('maxLatencyMs');
    expect(divergence?.message).toContain('maxPacketLossPercent');

    const uncorroborated = warningFor(merged, 'AI_VALUE_UNCORROBORATED');
    expect(uncorroborated).toBeDefined();
    expect(uncorroborated?.message).toContain('maxPacketLossPercent');
    expect(uncorroborated?.message).not.toContain('maxLatencyMs');
  });
});

describe('AI_VALUE_UNCORROBORATED — constraints', () => {
  test('AI value matches neither regex nor hardcoded default → AI_VALUE_UNCORROBORATED naming the field, alongside CONSTRAINTS_DIVERGENCE', () => {
    // Neither KB's 'premium' nor hardcoded's 'standard'.
    const ai = resolved({ constraints: { ...KB_CONSTRAINTS, serviceClass: 'enterprise' } });
    const regex = resolved({ constraints: { ...KB_CONSTRAINTS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-constraints-1');

    expect(hasWarning(merged, 'CONSTRAINTS_DIVERGENCE')).toBe(true);
    const warning = warningFor(merged, 'AI_VALUE_UNCORROBORATED');
    expect(warning).toBeDefined();
    expect(warning?.message).toContain('serviceClass');
    expect(warning?.message).toContain('matches neither the deterministic path\'s resolved value nor the system\'s fallback default');
    expect(merged.constraints?.serviceClass).toBe('enterprise');
  });

  test('AI value diverges from regex but matches the hardcoded fallback default → CONSTRAINTS_DIVERGENCE only, no AI_VALUE_UNCORROBORATED', () => {
    // AI's serviceClass ('standard', the hardcoded default) diverges from KB's 'premium'.
    const ai = resolved({ constraints: { ...KB_CONSTRAINTS, serviceClass: 'standard', priority: 'standard', redundancyRequired: false } });
    const regex = resolved({ constraints: { ...KB_CONSTRAINTS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-constraints-2');

    expect(hasWarning(merged, 'CONSTRAINTS_DIVERGENCE')).toBe(true);
    expect(hasWarning(merged, 'AI_VALUE_UNCORROBORATED')).toBe(false);
  });

  test('AI value matches regex (no divergence) → neither CONSTRAINTS_DIVERGENCE nor AI_VALUE_UNCORROBORATED', () => {
    const ai = resolved({ constraints: { ...KB_CONSTRAINTS } });
    const regex = resolved({ constraints: { ...KB_CONSTRAINTS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-constraints-3');

    expect(hasWarning(merged, 'CONSTRAINTS_DIVERGENCE')).toBe(false);
    expect(hasWarning(merged, 'AI_VALUE_UNCORROBORATED')).toBe(false);
  });
});

// dispatch.ready gating itself (DISPATCH_GATING_WARNING_REASONS / isDispatchable
// in handleResolveIntentTool) is proven end-to-end in
// intent-resolution-divergence-gate.test.ts. AI_VALUE_UNCORROBORATED is
// deliberately excluded from that set — this confirms only that it always
// co-occurs with a gating reason, never fires alone.
describe('AI_VALUE_UNCORROBORATED co-occurrence with gating warnings', () => {
  test('never appears without a paired TARGETS_DIVERGENCE or CONSTRAINTS_DIVERGENCE warning', () => {
    const ai = resolved({ targets: { ...KB_TARGETS, maxPacketLossPercent: 0.5 } });
    const regex = resolved({ targets: { ...KB_TARGETS } });
    const merged = mergeAIandRegexResults(ai, regex, mockLogger, 'corrob-cooccur-1');

    expect(hasWarning(merged, 'AI_VALUE_UNCORROBORATED')).toBe(true);
    expect(hasWarning(merged, 'TARGETS_DIVERGENCE')).toBe(true);
  });
});
