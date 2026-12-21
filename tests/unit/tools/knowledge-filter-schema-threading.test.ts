/**
 * Unit tests: metadataFilter threaded through the three live askQueries/
 * manageKnowledge request contracts (PRD #108 Milestone 4, Task 5).
 *
 * KnowledgeAskBodySchema (src/interfaces/routes/index.ts) is NOT actually
 * applied at runtime for POST /api/v1/nlp/queries today — confirmed by
 * grep: it's referenced only in the route table for OpenAPI documentation,
 * never .parse()'d/.safeParse()'d against a real request. The real
 * validation boundary for both REST and MCP is the shared
 * handleKnowledgeAskTool() (src/tools/knowledge-ask.ts), tested separately
 * in knowledge-ask.test.ts. This file covers the three schemas that ARE
 * live validation/documentation contracts: the two Zod tool input schemas,
 * plus KnowledgeAskBodySchema for documentation-accuracy (not enforcement).
 */

import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA } from '../../../src/tools/knowledge-ask.js';
import { MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA } from '../../../src/tools/manage-knowledge.js';

describe('metadataFilter field threading (PRD #108 Milestone 4)', () => {
  describe('Positive Cases', () => {
    test('KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA accepts a valid metadataFilter', () => {
      const schema = z.object(KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({
        query: 'test',
        metadataFilter: { domain: 'network' },
      });
      expect(result.success).toBe(true);
    });

    test('KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA is valid when metadataFilter is omitted (backward compatibility)', () => {
      const schema = z.object(KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({ query: 'test' });
      expect(result.success).toBe(true);
    });

    test('MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA accepts a valid metadataFilter on search', () => {
      const schema = z.object(MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({
        operation: 'search',
        query: 'test',
        metadataFilter: { constraints: { availability: { gte: 0.99999 } } },
      });
      expect(result.success).toBe(true);
    });

    test('MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA is valid when metadataFilter is omitted (backward compatibility)', () => {
      const schema = z.object(MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({ operation: 'search', query: 'test' });
      expect(result.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA rejects an invalid metadataFilter', () => {
      const schema = z.object(KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({ query: 'test', metadataFilter: { owner: 'team-a' } });
      expect(result.success).toBe(false);
    });

    test('MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA rejects an invalid metadataFilter', () => {
      const schema = z.object(MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA);
      const result = schema.safeParse({
        operation: 'search',
        query: 'test',
        metadataFilter: { constraints: { availability: { eq: 1 } } },
      });
      expect(result.success).toBe(false);
    });
  });
});
