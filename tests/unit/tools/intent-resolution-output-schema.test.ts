import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA } from '../../../src/tools/intent-resolution.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

const schema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

describe('RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA', () => {
  describe('Positive Cases', () => {
    test('validates a fully resolved createIntent result (Intent-shaped requestBody)', async () => {
      const result: IntentResolutionResult = {
        resolved: true,
        confidence: 1.0,
        entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0, locationStatus: 'grounded' },
        operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
        dispatch: { ready: true, confirmationToken: 'abc123', confirmationBody: { method: 'POST', path: '/intentManagement/v5/intent' } },
        requestBody: { name: 'Sydney Intent', humanExpression: 'create surgical slice in Sydney', submit: true },
        specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec', expressionIri: 'https://x/tio/v1', activeVersion: '1.20' },
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
        targets: { maxLatencyMs: 10, minAvailabilityPercent: 99.99 },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a resolved createSpecification result (IntentSpecification-shaped requestBody — proves permissive z.record())', async () => {
      const result: IntentResolutionResult = {
        resolved: true,
        confidence: 0.85,
        operation: { service: 'id-ms', operation: 'createSpecification', operationClass: 'create', inScope: true, confidence: 0.85, reason: 'defined' },
        dispatch: { ready: true, confirmationToken: 'xyz789', confirmationBody: { method: 'POST', path: '/intentManagement/v5/intentSpecification' } },
        requestBody: {
          specKey: 'surgical-connectivity-spec',
          name: 'Surgical Connectivity Intent Specification',
          '@type': 'IntentSpecification',
          '@baseType': 'EntitySpecification',
          expressionSpecification: { expressionLanguage: 'JSON-LD', iri: 'https://x/tio/v1' },
        },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a refinement-needed result (minimal fields)', async () => {
      const result: IntentResolutionResult = { resolved: false, refinementNeeded: true, guidance: 'Please specify a location.' };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates an ambiguous result with candidates', async () => {
      const result: IntentResolutionResult = {
        resolved: false,
        ambiguous: true,
        candidates: [
          { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'slice', confidence: 0.9 },
          { domainKey: 'network-slice', serviceType: 'network-slicing', matchedAlias: 'slice', confidence: 0.9 },
        ],
        guidance: 'Your intent matches multiple services.',
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a renegotiation-needed result', async () => {
      const result: IntentResolutionResult = {
        resolved: false,
        renegotiationNeeded: true,
        renegotiationReason: 'TARGET_DRAFT_REQUIRED',
        operationCandidates: [{ operation: 'submitExistingDraft', reason: 'no draft id', confidence: 0.5 }],
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a result with errors and warnings arrays', async () => {
      const result: IntentResolutionResult = {
        resolved: false,
        errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'No location provided.', httpStatus: 422 }],
        warnings: [{ code: 'SUBMIT_OVERRIDE', reason: 'NL_DRAFT_OVERRIDDEN', message: 'submit:true overrode NLP draft.', httpStatus: 200 }],
        sessionId: 'sess-1',
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a result with draftDetectedInNLP flag set', async () => {
      const result: IntentResolutionResult = { resolved: true, draftDetectedInNLP: true, requestBody: { submit: false } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('rejects a result missing the required "resolved" field', async () => {
      const parsed = await schema.safeParseAsync({ refinementNeeded: true });
      expect(parsed.success).toBe(false);
    });

    test('rejects a non-numeric entityConfidence.location', async () => {
      const result = { resolved: true, entityConfidence: { location: 'high', serviceType: 1.0, spec: 1.0 } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects an operation object missing required "confidence"', async () => {
      const result = { resolved: true, operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects an invalid operation.service value (not ic-ms/id-ms)', async () => {
      const result = { resolved: true, operation: { service: 'other-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0 } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects a candidate missing a required field (confidence)', async () => {
      const result = { resolved: false, candidates: [{ domainKey: 'x', serviceType: 'y', matchedAlias: 'z' }] };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects a dispatch object missing required "ready"', async () => {
      const result = { resolved: true, dispatch: { confirmationToken: 'x' } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });
  });
});

// OpenSpec change warn-partial-deterministic-and-show-original-query (task 1.3): `originalQuery` is a new
// optional string beside `interpretedQuery`, and the new warning reason travels as the plain string that
// `warnings[].reason` already is.
describe('RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA: originalQuery and the DETERMINISTIC_PATH_PARTIAL reason', () => {
  describe('Positive Cases', () => {
    test('accepts originalQuery beside interpretedQuery, and the parse keeps both', async () => {
      const result = { resolved: true, interpretedQuery: 'create lb in melbourne', originalQuery: 'crat lb in melb' };

      const parsed = await schema.safeParseAsync(result);

      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual(result);
    });

    test('a result without originalQuery stays valid, with or without interpretedQuery', async () => {
      expect((await schema.safeParseAsync({ resolved: true })).success).toBe(true);
      expect((await schema.safeParseAsync({ resolved: true, interpretedQuery: 'create lb in melbourne' })).success).toBe(true);
    });

    test('originalQuery is returned as received: quotes, markup and an empty string are all plain strings', async () => {
      for (const originalQuery of ['crat "lb" <b>in</b> melb', '', ' padded ', 'x'.repeat(1000)]) {
        const parsed = await schema.safeParseAsync({ resolved: true, originalQuery });

        expect(parsed.data).toEqual({ resolved: true, originalQuery });
      }
    });

    test('the new warning reason is accepted as a plain string and parsed unchanged', async () => {
      const warning = {
        code: 'VALIDATION_WARNING',
        reason: 'DETERMINISTIC_PATH_PARTIAL',
        message: 'Deterministic resolution only partly succeeded (operation: MATCHED, service type: MATCHED, location: NOT_GROUNDED); it did not confirm this result on its own.',
        httpStatus: 200,
      };

      const parsed = await schema.safeParseAsync({ resolved: true, warnings: [warning] });

      expect(parsed.success).toBe(true);
      expect(parsed.data?.warnings).toEqual([warning]);
    });

    test('warnings[].reason is still not an enum: any string is accepted', async () => {
      const parsed = await schema.safeParseAsync({ resolved: true, warnings: [{ code: 'VALIDATION_WARNING', reason: 'SOME_FUTURE_REASON', message: 'm', httpStatus: 200 }] });

      expect(parsed.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test.each([
      ['a number', 42],
      ['a boolean', true],
      ['an object', { text: 'crat lb in melb' }],
      ['an array', ['crat lb in melb']],
      ['null', null],
    ])('rejects an originalQuery that is %s', async (_label, originalQuery) => {
      const parsed = await schema.safeParseAsync({ resolved: true, originalQuery });

      expect(parsed.success).toBe(false);
    });

    test('rejects a warning that has the new reason but no message', async () => {
      const parsed = await schema.safeParseAsync({ resolved: true, warnings: [{ code: 'VALIDATION_WARNING', reason: 'DETERMINISTIC_PATH_PARTIAL', httpStatus: 200 }] });

      expect(parsed.success).toBe(false);
    });
  });
});
