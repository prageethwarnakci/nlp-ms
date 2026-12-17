import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA } from '../../../src/tools/knowledge-ask.js';
import type { KnowledgeAskResult } from '../../../src/tools/knowledge-ask.js';

const schema = z.object(KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA);

describe('KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA', () => {
  describe('Positive Cases', () => {
    test('validates a full success result (answer + sources + chunks)', async () => {
      const result: KnowledgeAskResult = {
        success: true,
        answer: 'The availability target is 99.99%.',
        sources: [{ uri: 'https://x/surgical-slice/spec.md', title: 'Spec' }],
        chunks: [{ content: 'Availability target is 99.99%.', uri: 'https://x/surgical-slice/spec.md', score: 0.9, chunkIndex: 0 }],
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a minimal success result (only success: true)', async () => {
      const parsed = await schema.safeParseAsync({ success: true });
      expect(parsed.success).toBe(true);
    });

    test('validates a source without an optional title', async () => {
      const result: KnowledgeAskResult = { success: true, sources: [{ uri: 'https://x/doc.md' }] };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates an error result with structured error object', async () => {
      const result: KnowledgeAskResult = {
        success: false,
        error: { code: 'BAD_REQUEST', message: 'Missing or empty required parameter: query' },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates an error result with unstructured details (permissive z.unknown())', async () => {
      const result: KnowledgeAskResult = {
        success: false,
        error: { code: 'SYNTHESIS_ERROR', message: 'Failed to process knowledge ask request', details: { error: 'AI provider timed out', nested: { arbitrary: [1, 2, 3] } } },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('rejects a result missing the required "success" field', async () => {
      const parsed = await schema.safeParseAsync({ answer: 'x' });
      expect(parsed.success).toBe(false);
    });

    test('rejects a chunk with a non-numeric score', async () => {
      const result = { success: true, chunks: [{ content: 'x', uri: 'https://x', score: 'high', chunkIndex: 0 }] };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects a chunk missing a required field (chunkIndex)', async () => {
      const result = { success: true, chunks: [{ content: 'x', uri: 'https://x', score: 0.5 }] };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects a source that is not an object', async () => {
      const result = { success: true, sources: ['https://x/doc.md'] };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });

    test('rejects an error object missing the required "message" field', async () => {
      const result = { success: false, error: { code: 'BAD_REQUEST' } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(false);
    });
  });
});
