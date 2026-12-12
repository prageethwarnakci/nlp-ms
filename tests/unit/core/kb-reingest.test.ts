import { describe, it, expect } from 'vitest';
import { validateSourceId, buildKnowledgeReingestResponse } from '../../../src/core/knowledge-ingestion';

describe('KB Re-ingestion Core Logic', () => {
  describe('validateSourceId', () => {
    it('should accept a valid sourceId (alphanumeric with hyphens)', () => {
      expect(validateSourceId('company-standards')).toEqual({ valid: true });
    });

    it('should accept a sourceId with underscores', () => {
      expect(validateSourceId('my_source_123')).toEqual({ valid: true });
    });

    it('should reject an empty sourceId', () => {
      const result = validateSourceId('');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('sourceId must be alphanumeric with hyphens and underscores only');
    });

    it('should reject a whitespace-only sourceId', () => {
      const result = validateSourceId('   ');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('sourceId must be alphanumeric with hyphens and underscores only');
    });

    it('should reject a sourceId with invalid characters', () => {
      const result = validateSourceId('invalid@#$source');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('alphanumeric');
    });

    it('should reject a sourceId containing a path separator (e.g. an undecoded GitHub URL)', () => {
      const result = validateSourceId('https://github.com/org/repo');
      expect(result.valid).toBe(false);
    });
  });

  describe('buildKnowledgeReingestResponse', () => {
    it('should report the deleted chunk count and the not-yet-implemented job status', () => {
      const response = buildKnowledgeReingestResponse('company-standards', 42);

      expect(response).toEqual({
        sourceId: 'company-standards',
        jobStatus: 'not_implemented',
        deletedChunks: 42,
        message:
          'KB chunks for this source were deleted. Re-ingestion job creation is not yet implemented — ' +
          'trigger re-ingestion separately (e.g. via the knowledgeSync CronJob or a manual ingest call).',
      });
    });

    it('should report zero deleted chunks when no matching chunks existed', () => {
      const response = buildKnowledgeReingestResponse('unknown-source', 0);
      expect(response.deletedChunks).toBe(0);
      expect(response.sourceId).toBe('unknown-source');
    });
  });
});
