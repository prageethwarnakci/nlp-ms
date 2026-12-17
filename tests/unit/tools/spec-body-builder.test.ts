import { describe, test, expect } from 'vitest';
import { buildSpecificationRequestBody } from '../../../src/tools/spec-body-builder';
import type { SpecAuthoringTemplate } from '../../../src/tools/service-type-registry';

const surgicalTemplate: SpecAuthoringTemplate = {
  expressionSpecification: {
    expressionLanguage: 'JSON-LD',
    iri: 'https://example.com/tio/hospital-surgical-slice/v1.0',
  },
  targetEntitySchema: {
    '@schemaLocation': 'https://example.com/schemas/hospital-surgical-slice.expression.schema.json',
  },
  specCharacteristic: [
    { id: 'context', name: 'context', valueType: 'object', configurable: true, minCardinality: 1, maxCardinality: 1 },
  ],
  intentBehaviour: { category: 'REALTIME', constraintMode: 'STRICT', objectiveType: 'SLA', fulfilmentMode: 'CONTINUOUS' },
  intentLayer: 'SERVICE',
  isBundle: false,
};

describe('buildSpecificationRequestBody', () => {
  describe('Positive cases', () => {
    test('builds a complete DRAFT body merging NLP fields with the KB authoring template', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: surgicalTemplate,
        nlpExtractedFields: {
          specKey: 'hospital-surgical-slice-spec',
          name: 'Hospital Surgical Slice Intent Specification',
          description: 'Definition-time specification for hospital surgical slice intents.',
        },
      });

      expect(body).toMatchObject({
        specKey: 'hospital-surgical-slice-spec',
        name: 'Hospital Surgical Slice Intent Specification',
        description: 'Definition-time specification for hospital surgical slice intents.',
        isBundle: false,
        '@type': 'IntentSpecification',
        '@baseType': 'EntitySpecification',
        expressionSpecification: surgicalTemplate.expressionSpecification,
        targetEntitySchema: surgicalTemplate.targetEntitySchema,
        specCharacteristic: surgicalTemplate.specCharacteristic,
        intentBehaviour: surgicalTemplate.intentBehaviour,
        intentLayer: 'SERVICE',
      });
    });

    test('defaults specKey to "<domainKey>-spec" when NLP did not extract one', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: null,
        nlpExtractedFields: {},
      });
      expect(body.specKey).toBe('surgical-connectivity-spec');
    });

    test('defaults name to a title-cased "<Domain> Intent Specification" when NLP did not extract one', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: null,
        nlpExtractedFields: {},
      });
      expect(body.name).toBe('Surgical Connectivity Intent Specification');
    });

    test('NLP-extracted isBundle overrides the KB template default', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: surgicalTemplate, // isBundle: false
        nlpExtractedFields: { isBundle: true },
      });
      expect(body.isBundle).toBe(true);
    });

    test('isBundle falls back to the KB template default when NLP omits it', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: surgicalTemplate, // isBundle: false
        nlpExtractedFields: {},
      });
      expect(body.isBundle).toBe(false);
    });

    test('always sets @type: IntentSpecification and @baseType: EntitySpecification regardless of inputs', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'anything',
        specTemplate: null,
        nlpExtractedFields: {},
      });
      expect(body['@type']).toBe('IntentSpecification');
      expect(body['@baseType']).toBe('EntitySpecification');
    });
  });

  describe('Negative cases', () => {
    test('missing KB template (null) returns a minimal but valid body — does not crash', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'load-balancer',
        specTemplate: null,
        nlpExtractedFields: { specKey: 'application-load-balancer-spec', name: 'Load Balancer Spec' },
      });
      expect(body).toMatchObject({
        specKey: 'application-load-balancer-spec',
        name: 'Load Balancer Spec',
        '@type': 'IntentSpecification',
        '@baseType': 'EntitySpecification',
      });
      expect(body).not.toHaveProperty('expressionSpecification');
      expect(body).not.toHaveProperty('targetEntitySchema');
      expect(body).not.toHaveProperty('specCharacteristic');
      expect(body).not.toHaveProperty('isBundle');
    });

    test('never emits server-managed fields — id, draftId, version, href, _links, lifecycleStatus, timestamps', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: surgicalTemplate,
        nlpExtractedFields: {
          specKey: 'hospital-surgical-slice-spec',
          name: 'Hospital Surgical Slice Intent Specification',
        },
      });
      for (const forbidden of ['id', 'draftId', 'version', 'href', '_links', 'lifecycleStatus', 'creationDate', 'lastUpdate', 'statusChangeDate']) {
        expect(body).not.toHaveProperty(forbidden);
      }
    });

    test('empty nlpExtractedFields and null template still produces the minimum-mandatory fields', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'ran-energy',
        specTemplate: null,
        nlpExtractedFields: {},
      });
      expect(Object.keys(body).sort()).toEqual(['@baseType', '@type', 'name', 'specKey']);
    });

    test('description is omitted (not set to undefined/empty string) when NLP did not extract one and template has none', () => {
      const body = buildSpecificationRequestBody({
        domainKey: 'surgical-connectivity',
        specTemplate: null,
        nlpExtractedFields: {},
      });
      expect(body).not.toHaveProperty('description');
    });
  });
});
