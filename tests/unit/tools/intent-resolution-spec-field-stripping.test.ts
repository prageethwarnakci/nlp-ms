import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { stripUnknownSpecFields } from '../../../src/tools/intent-resolution.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

// Mirrors stripUnknownRequestFields (intent-resolution-field-stripping.test.ts)
// but for the IntentSpecification shape (POST /intentSpecification), per
// id_ms_spec_profile_decision.md §4 (consumer-submitted vs server-managed
// field ownership) and §7 (field classification summary). Must run before
// the dispatch confirmation token is signed, same as the Intent stripper.

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// The exact consumer-submitted shape from id_ms_spec_profile_decision.md
// §10 (strongly recommended DRAFT create example) — every field here must
// survive stripping.
function canonicalSpecBody(): Record<string, unknown> {
  return {
    specKey: 'hospital-surgical-slice-spec',
    name: 'Hospital Surgical Slice Intent Specification',
    description: 'Definition-time specification for hospital surgical slice intents.',
    isBundle: false,
    validFor: { startDateTime: '2026-04-18T12:00:00+10:00' },
    relatedParty: [
      { '@type': 'RelatedPartyRefOrPartyRoleRef', role: 'Provider', partyOrPartyRole: { '@type': 'PartyRoleRef', id: 'mycsp', name: 'MyCSP', '@referredType': 'Provider' } },
    ],
    expressionSpecification: {
      '@type': 'ExpressionSpecification',
      expressionLanguage: 'JSON-LD',
      iri: 'https://mycsp.com.au/tio/hospital-surgical-slice/v1.0',
    },
    targetEntitySchema: {
      '@type': 'TargetEntitySchema',
      '@schemaLocation': 'https://mycsp.com.au/schemas/intentManagement/v5/intentExpression/hospital-surgical-slice.expression.schema.json',
      schemaHash: 'sha256:abc123',
    },
    specCharacteristic: [
      {
        '@type': 'CharacteristicSpecification',
        id: 'context',
        name: 'context',
        description: 'Top-level semantic context.',
        valueType: 'object',
        configurable: true,
        minCardinality: 1,
        maxCardinality: 1,
      },
    ],
    intentBehaviour: { category: 'REALTIME', constraintMode: 'STRICT', objectiveType: 'SLA', fulfilmentMode: 'CONTINUOUS' },
    intentLayer: 'SERVICE',
    '@type': 'IntentSpecification',
    '@baseType': 'EntitySpecification',
    '@schemaLocation': 'https://mycsp.com.au/schemas/intentManagement/v5/intentSpecification/ispec-hss-001.schema.json',
  };
}

function resultWith(requestBody: Record<string, unknown>): IntentResolutionResult {
  return { resolved: true, requestBody, operation: { service: 'id-ms', operation: 'createSpecification', operationClass: 'create', inScope: true, confidence: 0.85, reason: 'defined' } };
}

describe('stripUnknownSpecFields', () => {
  describe('Positive cases', () => {
    test('preserves every field in the canonical consumer-submitted DRAFT-creation shape', () => {
      const result = resultWith(canonicalSpecBody());
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('preserves a minimal body with only minimum-mandatory fields', () => {
      const minimal = { specKey: 'x-spec', name: 'X Spec', '@type': 'IntentSpecification', '@baseType': 'EntitySpecification' };
      const result = resultWith(minimal);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(minimal);
    });
  });

  describe('Negative cases', () => {
    test('strips server-managed top-level fields (id, draftId, version, href, _links, lifecycleStatus, timestamps)', () => {
      const body = {
        ...canonicalSpecBody(),
        id: 'ispec-hss-001',
        draftId: 'id-draft-a',
        version: '1.19',
        href: '/intentManagement/v5/intentSpecification/ispec-hss-001',
        _links: { self: { href: '/intentManagement/v5/intentSpecification/ispec-hss-001' } },
        lifecycleStatus: 'DRAFT',
        creationDate: '2026-04-18T12:00:00+10:00',
        lastUpdate: '2026-04-18T12:00:00+10:00',
        statusChangeDate: '2026-04-18T12:00:00+10:00',
      };
      const result = resultWith(body);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('strips a hallucinated top-level field with no slot in the ID MS schema', () => {
      const body = { ...canonicalSpecBody(), roamingRequired: true };
      const result = resultWith(body);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('strips unknown nested fields inside expressionSpecification', () => {
      const body = canonicalSpecBody();
      (body.expressionSpecification as Record<string, unknown>).bogusField = 'x';
      const result = resultWith(body);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('strips unknown nested fields inside targetEntitySchema', () => {
      const body = canonicalSpecBody();
      (body.targetEntitySchema as Record<string, unknown>).bogusField = 'x';
      const result = resultWith(body);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('strips unknown fields from each element of specCharacteristic array', () => {
      const body = canonicalSpecBody();
      (body.specCharacteristic as Array<Record<string, unknown>>)[0].bogusField = 'x';
      const result = resultWith(body);
      stripUnknownSpecFields(result, mockLogger, 'req-1');
      expect(result.requestBody).toEqual(canonicalSpecBody());
    });

    test('missing requestBody does not throw', () => {
      const result: IntentResolutionResult = { resolved: false };
      expect(() => stripUnknownSpecFields(result, mockLogger, 'req-1')).not.toThrow();
    });

    test('empty requestBody object does not throw and stays empty', () => {
      const result = resultWith({});
      expect(() => stripUnknownSpecFields(result, mockLogger, 'req-1')).not.toThrow();
      expect(result.requestBody).toEqual({});
    });
  });
});
