/**
 * Structured OKF metadata filter for knowledge-base search (PRD #108 Milestone 4).
 *
 * Defines the caller-facing filter contract (KnowledgeFilterSchema/KnowledgeFilter)
 * and translates a validated filter into Qdrant FieldCondition clauses
 * (buildOkfFilterClauses). See
 * openspec/specs/okf-metadata-filtered-search/spec.md for the contract, and
 * openspec/changes/archive/2026-09-10-okf-metadata-filtered-search/design.md
 * for the decisions behind this shape (typed object over a Qdrant-native
 * passthrough or a string DSL; AND-only composition; default retired-exclusion).
 */

import { z } from 'zod';

// ── Filter schema ────────────────────────────────────────────────────────────

const keywordValue = z.union([z.string(), z.array(z.string())]);

const rangeOperators = z
  .object({
    gte: z.number().optional(),
    lte: z.number().optional(),
    gt: z.number().optional(),
    lt: z.number().optional(),
  })
  .strict();

export const KnowledgeFilterSchema = z
  .object({
    domain: keywordValue.optional(),
    scope: keywordValue.optional(),
    service: keywordValue.optional(),
    trustLevel: keywordValue.optional(),
    lifecycleState: keywordValue.optional(),
    constraints: z.record(z.string(), rangeOperators).optional(),
  })
  .strict();

export type KnowledgeFilter = z.infer<typeof KnowledgeFilterSchema>;

/**
 * Thrown when a caller-supplied structured filter fails validation. Mirrors
 * FrontmatterParseError's pattern (src/core/frontmatter.ts) of a distinct,
 * named error type a caller can catch before any vector-store call is made.
 */
export class KnowledgeFilterValidationError extends Error {
  constructor(details: string) {
    super(`Invalid knowledge filter: ${details}`);
    this.name = 'KnowledgeFilterValidationError';
  }
}

/**
 * Validates a raw, caller-supplied filter object and returns the typed
 * KnowledgeFilter on success. Throws KnowledgeFilterValidationError on
 * failure — callers must not proceed to build a Qdrant filter or issue a
 * search with an unvalidated input.
 */
export function validateKnowledgeFilter(raw: unknown): KnowledgeFilter {
  const result = KnowledgeFilterSchema.safeParse(raw);
  if (!result.success) {
    throw new KnowledgeFilterValidationError(result.error.issues.map((issue) => issue.message).join('; '));
  }
  return result.data;
}

// ── Qdrant clause translation ────────────────────────────────────────────────

const KEYWORD_FIELDS = ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState'] as const;

interface FieldCondition {
  key: string;
  match?: { value?: string; any?: string[] };
  range?: { gte?: number; lte?: number; gt?: number; lt?: number };
}

/**
 * Translates a validated KnowledgeFilter into Qdrant FieldCondition clauses.
 * Returns `must` (AND-composed positive predicates) and `mustNot` (currently
 * only the default retired-exclusion, per design.md Decision 4).
 */
export function buildOkfFilterClauses(filter: KnowledgeFilter): {
  must: FieldCondition[];
  mustNot: FieldCondition[];
} {
  const must: FieldCondition[] = [];
  const mustNot: FieldCondition[] = [];

  for (const field of KEYWORD_FIELDS) {
    const value = filter[field];
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      must.push({ key: field, match: { any: value } });
    } else {
      must.push({ key: field, match: { value } });
    }
  }

  if (filter.constraints) {
    for (const [constraintKey, operators] of Object.entries(filter.constraints)) {
      const range: FieldCondition['range'] = {};
      if (operators.gte !== undefined) range.gte = operators.gte;
      if (operators.lte !== undefined) range.lte = operators.lte;
      if (operators.gt !== undefined) range.gt = operators.gt;
      if (operators.lt !== undefined) range.lt = operators.lt;
      if (Object.keys(range).length > 0) {
        must.push({ key: `constraints.${constraintKey}`, range });
      }
    }
  }

  if (filter.lifecycleState === undefined) {
    mustNot.push({ key: 'lifecycleState', match: { value: 'retired' } });
  }

  return { must, mustNot };
}
