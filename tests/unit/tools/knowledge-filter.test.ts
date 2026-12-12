/**
 * Unit tests: structured OKF metadata filter (PRD #108 Milestone 4).
 *
 * Covers KnowledgeFilterSchema validation (Task 1) and the Qdrant
 * clause-translation function buildOkfFilterClauses() (Task 2), per
 * openspec/specs/okf-metadata-filtered-search/spec.md.
 */

import { describe, test, expect } from 'vitest';
import {
  KnowledgeFilterSchema,
  KnowledgeFilterValidationError,
  buildOkfFilterClauses,
  type KnowledgeFilter,
} from '../../../src/tools/knowledge-filter.js';

describe('KnowledgeFilterSchema', () => {
  describe('Positive Cases', () => {
    test('accepts a single-value match on each keyword field', () => {
      const result = KnowledgeFilterSchema.safeParse({
        domain: 'network',
        scope: 'internal',
        service: 'surgical-connectivity',
        trustLevel: 'authoritative',
        lifecycleState: 'active',
      });
      expect(result.success).toBe(true);
    });

    test('accepts a set-valued (array) match on each keyword field', () => {
      const result = KnowledgeFilterSchema.safeParse({
        domain: ['network', 'connectivity'],
        service: ['surgical-connectivity', 'load-balancer'],
      });
      expect(result.success).toBe(true);
    });

    test('accepts a constraints range object with any combination of operators', () => {
      const result = KnowledgeFilterSchema.safeParse({
        constraints: {
          availability: { gte: 0.99999 },
          latencyMs: { lte: 5, gt: 0 },
        },
      });
      expect(result.success).toBe(true);
    });

    test('accepts an empty constraints object as valid-but-vacuous', () => {
      const result = KnowledgeFilterSchema.safeParse({ constraints: {} });
      expect(result.success).toBe(true);
    });

    test('accepts an empty filter object', () => {
      const result = KnowledgeFilterSchema.safeParse({});
      expect(result.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('rejects an unknown top-level field', () => {
      const result = KnowledgeFilterSchema.safeParse({ owner: 'team-a' });
      expect(result.success).toBe(false);
    });

    test('rejects a non-numeric range bound', () => {
      const result = KnowledgeFilterSchema.safeParse({
        constraints: { availability: { gte: 'high' } },
      });
      expect(result.success).toBe(false);
    });

    test('rejects an unrecognized operator key inside a constraints entry', () => {
      const result = KnowledgeFilterSchema.safeParse({
        constraints: { availability: { eq: 0.99999 } },
      });
      expect(result.success).toBe(false);
    });

    test('rejects a non-string, non-array value for a keyword field', () => {
      const result = KnowledgeFilterSchema.safeParse({ domain: 42 });
      expect(result.success).toBe(false);
    });
  });
});

describe('buildOkfFilterClauses', () => {
  describe('Positive Cases', () => {
    test('single-value match produces a match.value clause in must', () => {
      const filter: KnowledgeFilter = { trustLevel: 'authoritative' };
      const { must, mustNot } = buildOkfFilterClauses(filter);
      expect(must).toContainEqual({ key: 'trustLevel', match: { value: 'authoritative' } });
      expect(mustNot).toContainEqual({ key: 'lifecycleState', match: { value: 'retired' } });
    });

    test('set-valued match produces a match.any clause', () => {
      const filter: KnowledgeFilter = { domain: ['network', 'connectivity'] };
      const { must } = buildOkfFilterClauses(filter);
      expect(must).toContainEqual({ key: 'domain', match: { any: ['network', 'connectivity'] } });
    });

    test('range predicate on a constraints key produces a range clause on constraints.<key>', () => {
      const filter: KnowledgeFilter = { constraints: { availability: { gte: 0.99999 } } };
      const { must } = buildOkfFilterClauses(filter);
      expect(must).toContainEqual({ key: 'constraints.availability', range: { gte: 0.99999 } });
    });

    test('combined multi-predicate filter produces one must entry per predicate (AND)', () => {
      const filter: KnowledgeFilter = {
        domain: 'network',
        constraints: { availability: { gte: 0.99999 } },
      };
      const { must } = buildOkfFilterClauses(filter);
      expect(must).toContainEqual({ key: 'domain', match: { value: 'network' } });
      expect(must).toContainEqual({ key: 'constraints.availability', range: { gte: 0.99999 } });
    });

    test('default retired-exclusion must_not clause appears when lifecycleState is omitted', () => {
      const { mustNot } = buildOkfFilterClauses({});
      expect(mustNot).toContainEqual({ key: 'lifecycleState', match: { value: 'retired' } });
    });

    test('no default must_not clause when lifecycleState is explicitly provided', () => {
      const { mustNot } = buildOkfFilterClauses({ lifecycleState: 'retired' });
      expect(mustNot).toEqual([]);
    });

    test('an empty constraints object produces no clauses', () => {
      const { must } = buildOkfFilterClauses({ constraints: {} });
      expect(must).toEqual([]);
    });
  });
});
