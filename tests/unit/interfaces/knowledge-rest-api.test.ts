/**
 * Unit Tests for RESTful Knowledge Management API Schemas and Validation
 * PRD #356: Knowledge Base System with RESTful Design
 *
 * Tests for:
 * - POST /api/v1/knowledge (Ingest) - Request/Response validation
 * - GET /api/v1/knowledge (Search) - Response validation
 * - DELETE /api/v1/knowledge (Delete All) - Response validation
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  KnowledgeIngestRequestSchema,
  KnowledgeIngestResponseSchema,
  KnowledgeSearchResponseSchema,
  KnowledgeDeleteAllResponseSchema,
} from '../../../src/interfaces/schemas';
import { unchangedIngestFields } from '../../../src/core/knowledge-ingestion';

describe('RESTful Knowledge Management API - Schema Validation', () => {
  describe('Knowledge Ingest - Request Schema (POST /api/v1/knowledge)', () => {
    it('should validate valid ingest request', () => {
      const validRequest = {
        content: 'Document content here',
        uri: 'https://github.com/org/repo/blob/main/README.md',
        metadata: { source: 'github' },
      };

      const result = KnowledgeIngestRequestSchema.safeParse(validRequest);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.content).toBe(validRequest.content);
        expect(result.data.uri).toBe(validRequest.uri);
      }
    });

    it('should require content field', () => {
      const missingContent = {
        uri: 'https://github.com/org/repo/blob/main/README.md',
      };

      const result = KnowledgeIngestRequestSchema.safeParse(missingContent);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(i => i.path.includes('content'))).toBe(true);
      }
    });

    it('should require uri field', () => {
      const missingUri = {
        content: 'Document content here',
      };

      const result = KnowledgeIngestRequestSchema.safeParse(missingUri);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(i => i.path.includes('uri'))).toBe(true);
      }
    });

    it('should require non-empty content', () => {
      const emptyContent = {
        content: '   ',
        uri: 'https://github.com/org/repo/blob/main/README.md',
      };

      const result = KnowledgeIngestRequestSchema.safeParse(emptyContent);
      expect(result.success).toBe(false);
    });

    it('should reject empty URI', () => {
      const emptyUri = {
        content: 'Document content',
        uri: '',
      };

      const result = KnowledgeIngestRequestSchema.safeParse(emptyUri);
      expect(result.success).toBe(false);
    });

    it('should accept optional metadata', () => {
      const withMetadata = {
        content: 'Document content',
        uri: 'https://example.com/doc.md',
        metadata: {
          tags: ['example', 'test'],
          version: '1.0',
          author: 'test-user',
        },
      };

      const result = KnowledgeIngestRequestSchema.safeParse(withMetadata);
      expect(result.success).toBe(true);
    });
  });

  describe('Knowledge Ingest - Response Schema (POST /api/v1/knowledge)', () => {
    it('should validate successful ingest response', () => {
      const successResponse = {
        success: true,
        data: {
          uri: 'https://github.com/org/repo/blob/main/README.md',
          chunksCreated: 5,
          contentLength: 1234,
          message: 'Document ingested successfully',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-123',
          version: 'v1',
        },
      };

      const result = KnowledgeIngestResponseSchema.safeParse(successResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.success).toBe(true);
        expect(result.data.data.uri).toBeDefined();
        expect(result.data.data.chunksCreated).toBeGreaterThan(0);
      }
    });

    it('accepts the optional unchanged and activeVersion of an ingest that wrote nothing (GitHub issue #264), and builds them only for such an ingest', () => {
      const unchanged = { success: true, operation: 'ingest', chunksCreated: 0, chunkIds: [], uri: 'u', unchanged: true, activeVersion: 2, message: 'm' };
      const written = { success: true, operation: 'ingest', chunksCreated: 3, chunkIds: ['a', 'b', 'c'], uri: 'u', message: 'm' };

      expect(unchangedIngestFields(unchanged)).toEqual({ unchanged: true, activeVersion: 2 });
      expect(unchangedIngestFields(written)).toEqual({});
      expect(unchangedIngestFields({ unchanged: 'yes', activeVersion: 2 })).toEqual({});

      const response = {
        success: true,
        data: { uri: 'u', chunksCreated: 0, contentLength: 18, message: 'm', ...unchangedIngestFields(unchanged) },
        meta: { timestamp: new Date().toISOString(), requestId: 'r', version: 'v1' },
      };
      expect(KnowledgeIngestResponseSchema.parse(response).data).toMatchObject({ unchanged: true, activeVersion: 2 });
    });

    it('accepts the optional retiredVersion of an unchanged pre-retired ingest (GitHub issue #346), and builds it without activeVersion', () => {
      const unchanged = { success: true, operation: 'ingest', chunksCreated: 0, chunkIds: [], uri: 'u', unchanged: true, retiredVersion: 3, message: 'm' };

      expect(unchangedIngestFields(unchanged)).toEqual({ unchanged: true, retiredVersion: 3 });
      expect(unchangedIngestFields({ unchanged: true })).toEqual({});
      expect(unchangedIngestFields({ unchanged: true, retiredVersion: '3' })).toEqual({});
      expect(unchangedIngestFields({ retiredVersion: 3 })).toEqual({});

      const response = {
        success: true,
        data: { uri: 'u', chunksCreated: 0, contentLength: 18, message: 'm', ...unchangedIngestFields(unchanged) },
        meta: { timestamp: new Date().toISOString(), requestId: 'r', version: 'v1' },
      };
      const data = KnowledgeIngestResponseSchema.parse(response).data;
      expect(data).toMatchObject({ unchanged: true, retiredVersion: 3 });
      expect(data).not.toHaveProperty('activeVersion');
    });

    it('should validate required response fields', () => {
      const incompleteResponse = {
        success: true,
        data: {
          uri: 'https://github.com/org/repo/blob/main/README.md',
          // missing chunksCreated and contentLength
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-123',
          version: 'v1',
        },
      };

      const result = KnowledgeIngestResponseSchema.safeParse(incompleteResponse);
      expect(result.success).toBe(false);
    });
  });

  describe('Knowledge Search - Response Schema (GET /api/v1/knowledge)', () => {
    it('should validate successful search response', () => {
      const successResponse = {
        success: true,
        data: {
          chunks: [
            {
              id: 'chunk-1',
              content: 'Kubernetes is a container orchestration platform',
              uri: 'https://example.com/k8s.md',
              score: 0.95,
              chunkIndex: 0,
              totalChunks: 3,
              metadata: { source: 'docs' },
            },
          ],
          totalMatches: 1,
          limit: 20,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-456',
          version: 'v1',
        },
      };

      const result = KnowledgeSearchResponseSchema.safeParse(successResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunks).toHaveLength(1);
        expect(result.data.data.chunks[0].score).toBe(0.95);
      }
    });

    it('should validate empty search results', () => {
      const emptyResponse = {
        success: true,
        data: {
          chunks: [],
          totalMatches: 0,
          limit: 20,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-456',
          version: 'v1',
        },
      };

      const result = KnowledgeSearchResponseSchema.safeParse(emptyResponse);
      expect(result.success).toBe(true);
    });

    it('should validate chunk fields', () => {
      const responseWithMultipleChunks = {
        success: true,
        data: {
          chunks: [
            {
              id: 'chunk-1',
              content: 'Kubernetes concept 1',
              uri: 'https://example.com/k8s.md',
              score: 0.95,
              chunkIndex: 0,
              totalChunks: 3,
              metadata: {},
            },
            {
              id: 'chunk-2',
              content: 'Kubernetes concept 2',
              uri: 'https://example.com/k8s.md',
              score: 0.87,
              chunkIndex: 1,
              totalChunks: 3,
              metadata: {},
            },
          ],
          totalMatches: 2,
          limit: 20,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-456',
          version: 'v1',
        },
      };

      const result = KnowledgeSearchResponseSchema.safeParse(responseWithMultipleChunks);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunks).toHaveLength(2);
        expect(result.data.data.totalMatches).toBe(2);
      }
    });

    it('should require limit field', () => {
      const missingLimit = {
        success: true,
        data: {
          chunks: [],
          totalMatches: 0,
          // missing limit
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-456',
          version: 'v1',
        },
      };

      const result = KnowledgeSearchResponseSchema.safeParse(missingLimit);
      expect(result.success).toBe(false);
    });
  });

  describe('Knowledge Delete All - Response Schema (DELETE /api/v1/knowledge)', () => {
    it('should validate successful deletion response', () => {
      const successResponse = {
        success: true,
        data: {
          chunksDeleted: 42,
          message: 'Successfully deleted all 42 knowledge base chunks',
          confirmation: 'All knowledge base chunks have been permanently removed',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-789',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(successResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunksDeleted).toBe(42);
        expect(result.data.data.confirmation).toBeDefined();
      }
    });

    it('should validate deletion of empty knowledge base', () => {
      const emptyResponse = {
        success: true,
        data: {
          chunksDeleted: 0,
          message: 'No chunks to delete',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-789',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(emptyResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunksDeleted).toBe(0);
      }
    });

    it('should require message field', () => {
      const missingMessage = {
        success: true,
        data: {
          chunksDeleted: 10,
          // missing message
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-789',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(missingMessage);
      expect(result.success).toBe(false);
    });

    it('should require chunksDeleted field', () => {
      const missingCount = {
        success: true,
        data: {
          message: 'Deletion completed',
          // missing chunksDeleted
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-789',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(missingCount);
      expect(result.success).toBe(false);
    });
  });

  describe('Knowledge Delete By URI - Response Schema (DELETE /api/v1/knowledge?uri=...)', () => {
    it('should validate a delete-by-uri response (uri present, no confirmation)', () => {
      const deleteByUriResponse = {
        success: true,
        data: {
          uri: 'https://github.com/org/repo/blob/main/README.md',
          chunksDeleted: 3,
          message: 'Successfully deleted 3 chunks for URI',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-uri-delete',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(deleteByUriResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.uri).toBe(deleteByUriResponse.data.uri);
        expect(result.data.data.confirmation).toBeUndefined();
      }
    });

    it('should validate a delete-all response (no uri, confirmation present) on the same schema', () => {
      const deleteAllResponse = {
        success: true,
        data: {
          chunksDeleted: 10,
          message: 'All knowledge base chunks deleted',
          confirmation: 'All knowledge base chunks have been permanently removed',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-all-delete',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(deleteAllResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.uri).toBeUndefined();
        expect(result.data.data.confirmation).toBeDefined();
      }
    });

    it('should return 0 chunksDeleted for a non-existent uri without erroring', () => {
      const notFoundResponse = {
        success: true,
        data: {
          uri: 'https://github.com/org/repo/blob/main/never-existed.md',
          chunksDeleted: 0,
          message: 'No chunks found for URI',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test-request-uri-notfound',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(notFoundResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunksDeleted).toBe(0);
      }
    });
  });

  describe('Common Response Properties', () => {
    it('should validate metadata in all responses', () => {
      const responseWithMeta = {
        success: true,
        data: { chunksDeleted: 0, message: 'Done' },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'req-12345',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(responseWithMeta);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.meta.version).toBe('v1');
        expect(result.data.meta.requestId).toBeDefined();
        // Verify timestamp is ISO 8601
        expect(new Date(result.data.meta.timestamp).toISOString()).toBeDefined();
      }
    });

    it('should store timestamp as string (format validation is runtime responsibility)', () => {
      const validTimestamp = {
        success: true,
        data: { chunksDeleted: 0, message: 'Done' },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'req-12345',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(validTimestamp);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(typeof result.data.meta.timestamp).toBe('string');
      }
    });
  });

  describe('HTTP Status Code Semantics', () => {
    it('POST should return 200 on success, 400 on validation error', () => {
      // This is semantic validation - schema validation ensures structure
      // Actual HTTP codes are tested in integration tests
      const validRequest = {
        content: 'Document',
        uri: 'https://example.com/doc.md',
      };

      const result = KnowledgeIngestRequestSchema.safeParse(validRequest);
      // If schema validates, handler should return 200
      expect(result.success).toBe(true);

      const invalidRequest = {
        uri: 'https://example.com/doc.md',
        // missing content
      };

      const invalidResult = KnowledgeIngestRequestSchema.safeParse(invalidRequest);
      // If schema fails, handler should return 400
      expect(invalidResult.success).toBe(false);
    });

    it('GET should return empty array on no matches', () => {
      const noResultsResponse = {
        success: true,
        data: {
          chunks: [],
          totalMatches: 0,
          limit: 20,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test',
          version: 'v1',
        },
      };

      const result = KnowledgeSearchResponseSchema.safeParse(noResultsResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.data.chunks.length).toBe(0);
      }
    });

    it('DELETE should be idempotent (0 chunks deleted is valid)', () => {
      const idempotentResponse = {
        success: true,
        data: {
          chunksDeleted: 0,
          message: 'No chunks to delete',
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId: 'test',
          version: 'v1',
        },
      };

      const result = KnowledgeDeleteAllResponseSchema.safeParse(idempotentResponse);
      expect(result.success).toBe(true);
      if (result.success) {
        // 0 deletions is still a successful response
        expect(result.data.success).toBe(true);
      }
    });
  });
});
