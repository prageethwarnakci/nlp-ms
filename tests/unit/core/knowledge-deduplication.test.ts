import { describe, it, expect } from 'vitest';
import {
  evaluateExactUriMatch,
  evaluateContentSimilarity,
} from '../../../src/core/knowledge-ingestion';

describe('Knowledge Deduplication Logic', () => {
  const SIMILARITY_THRESHOLD = 0.9;

  describe('evaluateExactUriMatch', () => {
    it('should proceed when no document has the same URI', () => {
      const decision = evaluateExactUriMatch({
        uri: 'nlp-kb:mobile',
        isPut: false,
        similarDocs: [{ uri: 'nlp-kb:fixed', score: 0.5 }],
      });
      expect(decision).toEqual({ action: 'proceed' });
    });

    it('should reject a non-PUT ingest with an exact URI match (DUPLICATE_URI)', () => {
      const decision = evaluateExactUriMatch({
        uri: 'nlp-kb:fixed/config',
        isPut: false,
        similarDocs: [{ uri: 'nlp-kb:fixed/config', score: 1.0 }],
      });

      expect(decision.action).toBe('reject');
      if (decision.action === 'reject') {
        expect(decision.code).toBe('DUPLICATE_URI');
        expect(decision.details.existingUri).toBe('nlp-kb:fixed/config');
      }
    });

    it('should upsert a PUT ingest with an exact URI match instead of rejecting', () => {
      const decision = evaluateExactUriMatch({
        uri: 'nlp-kb:fixed/config',
        isPut: true,
        similarDocs: [{ uri: 'nlp-kb:fixed/config', score: 1.0 }],
      });
      expect(decision).toEqual({ action: 'upsert' });
    });
  });

  describe('evaluateContentSimilarity', () => {
    it('should reject when another document exceeds the similarity threshold (DUPLICATE_CONTENT)', () => {
      const decision = evaluateContentSimilarity({
        uri: 'nlp-kb:doc2',
        similarDocs: [{ uri: 'nlp-kb:doc1', score: 0.95, metadata: { ingestedAt: '2026-07-01' } }],
        similarityThreshold: SIMILARITY_THRESHOLD,
      });

      expect(decision.action).toBe('reject');
      if (decision.action === 'reject') {
        expect(decision.code).toBe('DUPLICATE_CONTENT');
        expect(decision.details.similarity).toBe(0.95);
        expect((decision.details.existingDocument as { uri: string }).uri).toBe('nlp-kb:doc1');
      }
    });

    it('should proceed when the highest similarity is below the threshold', () => {
      const decision = evaluateContentSimilarity({
        uri: 'nlp-kb:mobile',
        similarDocs: [{ uri: 'nlp-kb:fixed', score: 0.4 }],
        similarityThreshold: SIMILARITY_THRESHOLD,
      });
      expect(decision).toEqual({ action: 'proceed' });
    });

    it('should proceed when no other documents exist besides the URI itself', () => {
      const decision = evaluateContentSimilarity({
        uri: 'nlp-kb:doc1',
        similarDocs: [{ uri: 'nlp-kb:doc1', score: 1.0 }],
        similarityThreshold: SIMILARITY_THRESHOLD,
      });
      expect(decision).toEqual({ action: 'proceed' });
    });

    it('should treat a missing score as zero similarity, not a match', () => {
      const decision = evaluateContentSimilarity({
        uri: 'nlp-kb:doc2',
        similarDocs: [{ uri: 'nlp-kb:doc1' }],
        similarityThreshold: SIMILARITY_THRESHOLD,
      });
      expect(decision).toEqual({ action: 'proceed' });
    });

    it('should pick the highest-scoring document when several exceed the threshold', () => {
      const decision = evaluateContentSimilarity({
        uri: 'nlp-kb:doc3',
        similarDocs: [
          { uri: 'nlp-kb:doc1', score: 0.92 },
          { uri: 'nlp-kb:doc2', score: 0.99 },
        ],
        similarityThreshold: SIMILARITY_THRESHOLD,
      });

      expect(decision.action).toBe('reject');
      if (decision.action === 'reject') {
        expect(decision.details.similarity).toBe(0.99);
        expect((decision.details.existingDocument as { uri: string }).uri).toBe('nlp-kb:doc2');
      }
    });
  });

  describe('Combined decision flow (exact match + content similarity both run)', () => {
    it('should still check content similarity after a PUT upsert of the exact-match document', () => {
      // Mirrors the real handler's control flow in rest-api.ts: a PUT upsert
      // of the exact-URI match does not short-circuit the content-similarity
      // check against *other* documents.
      const similarDocs = [
        { uri: 'nlp-kb:doc1', score: 1.0 }, // exact match, PUT -> upsert
        { uri: 'nlp-kb:doc2', score: 0.97 }, // still checked for DUPLICATE_CONTENT
      ];

      const exactMatchDecision = evaluateExactUriMatch({ uri: 'nlp-kb:doc1', isPut: true, similarDocs });
      expect(exactMatchDecision).toEqual({ action: 'upsert' });

      const similarityDecision = evaluateContentSimilarity({
        uri: 'nlp-kb:doc1',
        similarDocs,
        similarityThreshold: SIMILARITY_THRESHOLD,
      });
      expect(similarityDecision.action).toBe('reject');
    });
  });
});
