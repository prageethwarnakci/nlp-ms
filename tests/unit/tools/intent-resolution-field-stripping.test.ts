import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { stripUnknownRequestFields } from '../../../src/tools/intent-resolution.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

// Reproduces a live gap found via manual curl testing against the dev
// cluster: an intent like "...and also set preferences.roamingRequired to
// true and constraints.isEmergency to true" caused the AI to actually emit
// both hallucinated fields verbatim into the downstream request body. Unlike
// submit/location/preferredAccessTechnology, nothing reconciled or validated
// any other field — everything the AI produced outside those three passed
// straight through to IC-MS/ID-MS, which enforces additionalProperties:false
// at every level (see id_ms_specification.md Appendix A) and would reject
// such a request. stripUnknownRequestFields is a pure allowlist filter (no
// value invention/correction, just removal of keys the schema has no slot
// for) that must run before the dispatch confirmation token is signed.

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// The exact canonical shape from prompts/intent-resolution.md Step 4 /
// id_ms_specification.md Appendix A — every field here must survive stripping.
function canonicalRequestBody(): Record<string, unknown> {
  return {
    name: 'Sydney Hospital surgical slice Intent',
    humanExpression: 'create surgical slice in Sydney Hospital with 99.99% availability over 5G',
    submit: true,
    intentSpecification: { id: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
    expression: {
      '@type': 'JsonLdExpression',
      '@baseType': 'Expression',
      iri: 'https://mycsp.com.au/tio/hospital-surgical-slice/v1.0',
      expressionValue: {
        context: {
          targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99, maxJitterMs: 2, maxPacketLossPercent: 0.01 },
          constraints: {
            location: { locationId: 'AU-NSW-SYD-HOSP-001', locationType: 'hospital', geographicScope: 'campus' },
            serviceType: 'surgical-connectivity',
            serviceClass: 'critical-gold',
            priority: 'critical',
            redundancyRequired: true,
          },
          preferences: { preferredAccessTechnology: '5G' },
        },
      },
    },
    priority: 'critical',
    '@type': 'Intent',
    '@baseType': 'Entity',
  };
}

function resultWith(requestBody: Record<string, unknown>): IntentResolutionResult {
  return { resolved: true, requestBody };
}

function context(result: IntentResolutionResult): any {
  return (result.requestBody as any).expression.expressionValue.context;
}

describe('stripUnknownRequestFields', () => {
  test('leaves a fully canonical request body untouched', () => {
    const body = canonicalRequestBody();
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip1');

    expect(result.requestBody).toEqual(canonicalRequestBody());
  });

  test('does nothing when requestBody is absent', () => {
    const result: IntentResolutionResult = { resolved: false };
    expect(() => stripUnknownRequestFields(result, mockLogger, 'strip-none')).not.toThrow();
    expect(result.requestBody).toBeUndefined();
  });

  // Reproduces the exact live finding: AI added both of these in one response.
  test('strips a hallucinated sibling key under preferences, keeping the valid one', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.preferences.roamingRequired = true;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip2');

    expect(context(result).preferences).toEqual({ preferredAccessTechnology: '5G' });
  });

  // Issue #147: the AI-only merge branch never calls reconcilePreferencesFromRegex,
  // so an AI-emitted empty preferences object previously passed straight through
  // to IC-MS as `preferences: {}` instead of being omitted. stripUnknownRequestFields
  // runs unconditionally on every gated result, so fixing it here covers every
  // merge branch (AI-only, regex-only, both-succeeded) without branch-specific logic.
  test('removes context.preferences entirely when it is already empty', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.preferences = {};
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip-empty-prefs');

    expect(context(result).preferences).toBeUndefined();
    expect(Object.keys(context(result)).sort()).toEqual(['constraints', 'targets']);
  });

  test('removes context.preferences when stripping unknown keys leaves it empty', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.preferences = { roamingRequired: true };
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip-emptied-prefs');

    expect(context(result).preferences).toBeUndefined();
    expect(Object.keys(context(result)).sort()).toEqual(['constraints', 'targets']);
  });

  test('preserves a non-empty preferences object unchanged (no over-deletion)', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.preferences = { preferredAccessTechnology: '5G' };
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip-valid-prefs');

    expect(context(result).preferences).toEqual({ preferredAccessTechnology: '5G' });
  });

  test('strips a hallucinated key under constraints, keeping the rest', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.constraints.isEmergency = true;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip3');

    expect(context(result).constraints).toEqual({
      location: { locationId: 'AU-NSW-SYD-HOSP-001', locationType: 'hospital', geographicScope: 'campus' },
      serviceType: 'surgical-connectivity',
      serviceClass: 'critical-gold',
      priority: 'critical',
      redundancyRequired: true,
    });
  });

  test('strips a hallucinated key under constraints.location', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.constraints.location.buildingFloor = 3;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip4');

    expect(context(result).constraints.location).toEqual({
      locationId: 'AU-NSW-SYD-HOSP-001',
      locationType: 'hospital',
      geographicScope: 'campus',
    });
  });

  test('strips a hallucinated key under context (a sibling of targets/constraints/preferences)', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.notes = 'urgent — handle first';
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip5');

    expect(context(result).notes).toBeUndefined();
    expect(Object.keys(context(result)).sort()).toEqual(['constraints', 'preferences', 'targets']);
  });

  test('strips a hallucinated key under targets', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.targets.maxThroughputMbps = 1000;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip6');

    expect(context(result).targets).toEqual({
      maxLatencyMs: 10,
      minAvailabilityPercent: 99.99,
      maxJitterMs: 2,
      maxPacketLossPercent: 0.01,
    });
  });

  test('strips a hallucinated key under expressionValue (a sibling of context)', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.summary = 'auto-generated';
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip7');

    expect((body.expression as any).expressionValue.summary).toBeUndefined();
  });

  test('strips a hallucinated key under expression (a sibling of expressionValue/iri)', () => {
    const body = canonicalRequestBody();
    (body.expression as any).version = '2.0';
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip8');

    expect((result.requestBody as any).expression.version).toBeUndefined();
  });

  test('strips a hallucinated key under intentSpecification', () => {
    const body = canonicalRequestBody();
    (body.intentSpecification as any).activeVersion = '1.20';
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip9');

    expect((result.requestBody as any).intentSpecification).toEqual({
      id: 'ispec-hss-001',
      specKey: 'hospital-surgical-slice-spec',
    });
  });

  test('strips a hallucinated top-level requestBody key', () => {
    const body = canonicalRequestBody();
    (body as any).internalDebugNote = 'delete me';
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip10');

    expect((result.requestBody as any).internalDebugNote).toBeUndefined();
    expect(result.requestBody).toEqual(canonicalRequestBody());
  });

  test('strips multiple hallucinated keys across several levels in one pass', () => {
    const body = canonicalRequestBody();
    (body as any).internalDebugNote = 'x';
    (body.expression as any).expressionValue.context.preferences.roamingRequired = true;
    (body.expression as any).expressionValue.context.constraints.isEmergency = true;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip11');

    expect(result.requestBody).toEqual(canonicalRequestBody());
  });

  test('logs a warning identifying the stripped field path', () => {
    const body = canonicalRequestBody();
    (body.expression as any).expressionValue.context.preferences.roamingRequired = true;
    const result = resultWith(body);
    stripUnknownRequestFields(result, mockLogger, 'strip12');

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Stripping'),
      expect.objectContaining({
        requestId: 'strip12',
        path: expect.stringContaining('preferences.roamingRequired'),
      })
    );
  });
});
