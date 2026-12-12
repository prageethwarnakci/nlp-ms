/**
 * Integration Tests for RESTful Knowledge Management API
 * PRD #360: URI Namespace Format & Hybrid Deduplication
 *
 * Tests the RESTful HTTP API for knowledge management with:
 * - Namespace-based URI format validation (namespace:identifier)
 * - Content length validation (min/max)
 * - Hybrid duplicate detection (exact-URI match + vector similarity)
 * - 409 Conflict responses for duplicates
 *
 * Requires Kind cluster and running MCP server
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import type { RestApiResponse } from '../helpers/http-client.js';

// The chart's default knowledge.validation.maxContentLength (KNOWLEDGE_CONTENT_MAX_LENGTH), in characters.
const MAX_CONTENT_LENGTH = 10_485_760;
// The server's request body cap for that maximum (issue #318): 6 bytes per character plus a 1 MiB envelope.
// Issue #345 sets the chart's ingress proxy-body-size to this number: 63,963,136 bytes.
const SERVER_BODY_CAP_BYTES = 6 * MAX_CONTENT_LENGTH + 1_048_576;
// Fails the namespace:identifier pattern. The REST ingest checks the uri before the content.
const INVALID_URI = 'not-a-namespaced-uri';
const INVALID_URI_MESSAGE = 'URI must follow namespace format: "namespace:identifier"';

/**
 * An ingest body whose JSON.stringify form is exactly `totalBytes` bytes: maximum-length content of U+0001
 * (a 6-byte \u0001 escape each), INVALID_URI, and ASCII metadata padding for the rest.
 */
function escapedContentBodyOfBytes(totalBytes: number): { content: string; uri: string; metadata: { padding: string } } {
  const payload = { content: '\u0001'.repeat(MAX_CONTENT_LENGTH), uri: INVALID_URI, metadata: { padding: '' } };
  payload.metadata.padding = 'p'.repeat(totalBytes - Buffer.byteLength(JSON.stringify(payload)));
  return payload;
}

function answeredWith413(response: RestApiResponse): boolean {
  const code = response.error?.code;
  const message = response.error?.message ?? '';
  return code === 'PAYLOAD_TOO_LARGE' || (code === 'INVALID_JSON' && message.startsWith('HTTP 413:'));
}

describe('RESTful Knowledge Management API Integration', () => {
  const integrationTest = new IntegrationTest();
  const API_BASE = '/api/v1';

  beforeAll(async () => {
    // Clean knowledge base before all tests
    await integrationTest.httpClient.delete(`${API_BASE}/knowledge`);
  }, 120000);

  describe('Ingest Document with URI Namespace Validation (POST /api/v1/knowledge)', () => {
    test('should ingest document with valid namespace:identifier URI format', async () => {
      const payload = {
        content: 'Kubernetes is a container orchestration platform that automates many of the manual processes involved in deploying, managing, and scaling containerized applications.',
        uri: `github:kubernetes/website/docs/pods-${Date.now()}.md`,
        metadata: { source: 'github', project: 'kubernetes' },
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      if (!response.success) {
        console.log('ERROR on first ingest:', JSON.stringify(response, null, 2));
      }

      expect(response).toMatchObject({
        success: true,
        data: expect.objectContaining({
          uri: payload.uri,
          chunksCreated: expect.any(Number),
          contentLength: payload.content.length,
        }),
        meta: expect.objectContaining({
          requestId: expect.any(String),
          version: 'v1',
        }),
      });
    });

    test('should reject URI without namespace prefix', async () => {
      const payload = {
        content: 'This document has invalid URI format without namespace. With sufficient length for content validation.',
        uri: 'docs/guide.md', // Missing namespace prefix
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response).toMatchObject({
        success: false,
        error: expect.objectContaining({
          code: 'INVALID_URI_FORMAT',
          message: expect.stringContaining('namespace:identifier'),
        }),
      });
    });

    test('should reject URI with invalid namespace characters', async () => {
      const payload = {
        content: 'Document with uppercase namespace which is invalid for validation testing purposes here.',
        uri: 'GitHub:docs/guide.md', // Uppercase not allowed in namespace
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response.error.code).toBe('INVALID_URI_FORMAT');
    });

    test('should accept various valid namespace formats', async () => {
      const validUris = [
        { uri: 'github:kubernetes/website/docs.md', content: 'Content about Kubernetes pods and deployments here' },
        { uri: 'gitlab:myorg/project/file.md', content: 'Content about GitLab project structure and management here' },
        { uri: 'internal:company-docs/api-guide.md', content: 'Content about internal company API and documentation guidelines' },
        { uri: 's3:bucket-name/documents/file.md', content: 'Content about S3 bucket storage and document management system' },
      ];

      for (const item of validUris) {
        const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
          content: item.content,
          uri: item.uri,
        });

        expect(response).toMatchObject({
          success: true,
          data: expect.objectContaining({
            uri: item.uri,
          }),
        });
      }
    });

    test('should persist and return metadata on search round-trip', async () => {
      const uri = `github:metadata/round-trip-${Date.now()}.md`;
      const metadata = { source: 'github', project: 'metadata-test', version: '3.14' };
      const content = 'Helm is a package manager for Kubernetes that uses charts to define, install, and upgrade applications.';

      const ingest = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content,
        uri,
        metadata,
      });
      expect(ingest.success).toBe(true);

      // Search and locate the chunk we just ingested, then assert metadata survived
      const search = await integrationTest.httpClient.get(`${API_BASE}/knowledge?q=helm+package+manager+charts`);
      expect(search.success).toBe(true);

      const chunk = (search.data.chunks as any[]).find((c) => c.uri === uri);
      expect(chunk).toBeDefined();
      expect(chunk.metadata).toMatchObject(metadata);
    });
  });

  describe('Content Length Validation', () => {
    test('should reject content below minimum length (50 chars)', async () => {
      const payload = {
        content: 'short', // Only 5 characters
        uri: 'test:short-doc.md',
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response).toMatchObject({
        success: false,
        error: expect.objectContaining({
          code: 'INVALID_CONTENT',
          message: expect.stringContaining('at least'),
        }),
      });
    });

    test('should accept content at minimum length (50 chars)', async () => {
      const content = 'x'.repeat(50); // Exactly 50 chars
      const payload = {
        content,
        uri: 'test:minimum-length.md',
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response.success).toBe(true);
    });

    test('should reject whitespace-only content', async () => {
      const payload = {
        content: '   \n\t  ', // Only whitespace
        uri: 'test:whitespace-only.md',
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response.error.code).toBe('INVALID_REQUEST');
    });

    // Issue #345: the chart's ingress body limit is the server's body cap, so content one character over the
    // maximum reaches the server and gets its 400, not nginx's 413 (which this case pinned before).
    test('should reject content one character above the maximum with the server\'s INVALID_CONTENT, not the ingress 413', async () => {
      const payload = {
        content: 'x'.repeat(MAX_CONTENT_LENGTH + 1),
        uri: `test:too-large-${Date.now()}.md`,
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_CONTENT',
          message: `Content must not exceed ${MAX_CONTENT_LENGTH} characters`,
          details: { contentLength: MAX_CONTENT_LENGTH + 1, maxLength: MAX_CONTENT_LENGTH },
        },
      });
    }, 300000);

    // Issue #345: a maximum-length document reaches the server through the ingress. The uri is checked before the
    // content, so the server's INVALID_URI_FORMAT (and not nginx's 413) is what shows the body got through.
    test('should pass a maximum-length document through the ingress to the server', async () => {
      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: 'x'.repeat(MAX_CONTENT_LENGTH),
        uri: INVALID_URI,
      });

      expect(response).toMatchObject({
        success: false,
        error: { code: 'INVALID_URI_FORMAT', message: INVALID_URI_MESSAGE },
      });
    }, 300000);
  });

  // Issue #345 (design D6): the ingress limit is exactly the server's body cap, 6 × max + 1 MiB bytes, not merely
  // above 10 MiB. Each body carries maximum-length content of U+0001, which JSON.stringify writes as the 6-byte
  // escape \u0001, an invalid uri, and metadata padding that brings the stringified body to the byte count wanted.
  // The client sends the whole body in one write at connect and reads the response before a write error is
  // reported, so an early 413 is not lost; a connection reset before any response rejects the request and fails
  // the case.
  describe('Ingress Body Limit at the Server Cap', () => {
    test('should pass a body of exactly the server cap through the ingress to the server', async () => {
      const payload = escapedContentBodyOfBytes(SERVER_BODY_CAP_BYTES);
      expect({ bodyBytes: Buffer.byteLength(JSON.stringify(payload)) }).toMatchObject({ bodyBytes: SERVER_BODY_CAP_BYTES });

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response).toMatchObject({
        success: false,
        error: { code: 'INVALID_URI_FORMAT', message: INVALID_URI_MESSAGE },
      });
    }, 300000);

    test('should answer a body one byte over the server cap with 413', async () => {
      const payload = escapedContentBodyOfBytes(SERVER_BODY_CAP_BYTES + 1);
      expect({ bodyBytes: Buffer.byteLength(JSON.stringify(payload)) }).toMatchObject({ bodyBytes: SERVER_BODY_CAP_BYTES + 1 });

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      // The client does not expose the status. nginx's 413 is an HTML page, which arrives as INVALID_JSON with a
      // message starting "HTTP 413:"; the server's own 413 is JSON PAYLOAD_TOO_LARGE. Either is a 413.
      expect({
        success: response.success,
        answeredWith413: answeredWith413(response),
        error: { code: response.error?.code, message: response.error?.message?.slice(0, 120) },
      }).toMatchObject({ success: false, answeredWith413: true });
    }, 300000);
  });

  describe('Duplicate Detection - Exact URI Match (409 Conflict)', () => {
    test('should reject ingest of document with URI that already exists', async () => {
      const uri = `test:duplicate-${Date.now()}.md`;
      const content = 'Initial content for duplicate test with sufficient length for processing here.';

      // First ingest
      const firstResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content,
        uri,
      });
      expect(firstResponse.success).toBe(true);

      // Second ingest with same URI
      const secondResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: 'Different content that conflicts with existing URI and should be rejected by system.',
        uri,
      });

      expect(secondResponse.success).toBe(false);
      expect(secondResponse.error.code).toBe('DUPLICATE_URI');
      expect(secondResponse.error.message).toContain('already exists');
    });
  });

  describe('Duplicate Detection - Similar Content (>90% match)', () => {
    test('should detect similar content and return error for high similarity', async () => {
      const baseContent = 'Pod is the smallest deployable unit in Kubernetes. A pod can contain one or more containers. Pods are designed to be ephemeral and disposable. They are created and destroyed dynamically.';

      // Ingest original
      const originalUri = `test:similar-${Date.now()}.md`;
      const originalResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: baseContent,
        uri: originalUri,
      });
      expect(originalResponse.success).toBe(true);

      // Attempt to ingest identical content with a different URI (100% same → >90%)
      const similarUri = `test:similar-copy-${Date.now()}.md`;
      const similarResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: baseContent, // Exactly the same
        uri: similarUri,
      });

      // Deduplication is enabled by default — identical content MUST be rejected
      expect(similarResponse.success).toBe(false);
      expect(similarResponse.error.code).toBe('DUPLICATE_CONTENT');
      expect(similarResponse.error.message).toContain('%');
      expect(similarResponse.error.details).toBeDefined();
      expect(similarResponse.error.details.similarity).toBeGreaterThan(0.9);
      expect(similarResponse.error.details.existingDocument).toBeDefined();
    });

    test('should reject similar content on PUT at a different URI', async () => {
      const baseContent = 'Service mesh provides traffic management, security, and observability for microservices. It uses sidecar proxies to intercept and control all network communication between services.';

      const originalUri = `test:mesh-${Date.now()}.md`;
      const originalResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: baseContent,
        uri: originalUri,
      });
      expect(originalResponse.success).toBe(true);

      // PUT identical content under a NEW URI — content dedup applies to PUT too
      const otherUri = `test:mesh-copy-${Date.now()}.md`;
      const putResponse = await integrationTest.httpClient.put(`${API_BASE}/knowledge`, {
        content: baseContent,
        uri: otherUri,
      });

      expect(putResponse.success).toBe(false);
      expect(putResponse.error.code).toBe('DUPLICATE_CONTENT');
    });
  });

  describe('PUT - Idempotent Update with Similarity Checks', () => {
    test('should allow PUT to update document with same URI', async () => {
      const uri = `test:put-${Date.now()}.md`;
      const originalContent = 'Original document content that will be updated with new information and different data.';
      const updatedContent = 'Updated document content with new and completely different information and details.';

      // First POST
      const postResponse = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        content: originalContent,
        uri,
      });
      expect(postResponse.success).toBe(true);

      // PUT to update (should succeed with same URI)
      const putResponse = await integrationTest.httpClient.put(`${API_BASE}/knowledge`, {
        content: updatedContent,
        uri,
      });

      if (!putResponse.success) {
        console.log('PUT ERROR:', JSON.stringify(putResponse, null, 2));
      }

      expect(putResponse).toMatchObject({
        success: true,
        data: expect.objectContaining({
          uri,
          chunksCreated: expect.any(Number),
        }),
      });
    });

    test('should be idempotent - multiple PUTs with same content produce same result', async () => {
      const uri = `test:idempotent-${Date.now()}.md`;
      const content = 'Idempotent document content that will be PUT multiple times without changing the result.';

      // First PUT
      const put1Response = await integrationTest.httpClient.put(`${API_BASE}/knowledge`, {
        content,
        uri,
      });
      expect(put1Response.success).toBe(true);
      const data1 = put1Response.data as any;

      // Second PUT (same content)
      const put2Response = await integrationTest.httpClient.put(`${API_BASE}/knowledge`, {
        content,
        uri,
      });
      expect(put2Response.success).toBe(true);
      const data2 = put2Response.data as any;

      // GitHub issue #264: the second PUT of the same content writes nothing and says so. The first
      // PUT's version stays the stored, active one (this pinned an equal chunk count, i.e. a second write).
      expect(data2).toMatchObject({ uri: data1.uri, chunksCreated: 0, unchanged: true, activeVersion: 1 });
    });
  });

  describe('Malformed Request Body (BAD_REQUEST)', () => {
    test('should reject POST with a non-object JSON body', async () => {
      // httpClient JSON.stringifies the value, so the server receives a JSON string
      const response = await integrationTest.httpClient.post(
        `${API_BASE}/knowledge`,
        'this is a plain string, not an object'
      );

      expect(response.success).toBe(false);
      expect(response.error.code).toBe('INVALID_REQUEST');
      expect(response.error.message).toContain('Request body must be a JSON object');
    });

    test('should reject PUT with a non-object JSON body', async () => {
      const response = await integrationTest.httpClient.put(
        `${API_BASE}/knowledge`,
        'this is a plain string, not an object'
      );

      expect(response.success).toBe(false);
      expect(response.error.code).toBe('INVALID_REQUEST');
      expect(response.error.message).toContain('Request body must be a JSON object');
    });
  });

  describe('Search Knowledge Base (GET /api/v1/knowledge)', () => {
    beforeAll(async () => {
      const payload = {
        content: 'Pod is the smallest deployable unit in Kubernetes. A pod can contain one or more containers. Pods are designed to be ephemeral and are created and destroyed dynamically throughout the cluster lifecycle.',
        uri: 'kubernetes:concepts/pods.md',
      };

      await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);
    });

    test('should search with query parameter', async () => {
      const response = await integrationTest.httpClient.get(`${API_BASE}/knowledge?q=pod+kubernetes`);

      expect(response).toMatchObject({
        success: true,
        data: expect.objectContaining({
          chunks: expect.any(Array),
          totalMatches: expect.any(Number),
          limit: 20,
        }),
      });
    });

    test('should reject missing query parameter', async () => {
      const response = await integrationTest.httpClient.get(`${API_BASE}/knowledge`);

      expect(response.success).toBe(false);
    });
  });

  describe('Delete Operations', () => {
    test('should delete all documents', async () => {
      const response = await integrationTest.httpClient.delete(`${API_BASE}/knowledge`);

      expect(response).toMatchObject({
        success: true,
        data: expect.objectContaining({
          chunksDeleted: expect.any(Number),
          message: expect.any(String),
        }),
      });
    });

    test('should be idempotent - delete on empty knowledge base returns 0', async () => {
      const response1 = await integrationTest.httpClient.delete(`${API_BASE}/knowledge`);
      expect(response1.success).toBe(true);

      const response2 = await integrationTest.httpClient.delete(`${API_BASE}/knowledge`);
      expect(response2.success).toBe(true);
      const data2 = response2.data as any;
      expect(data2.chunksDeleted).toBe(0);
    });
  });

  describe('Response Format Consistency', () => {
    test('should include consistent metadata in all responses', async () => {
      const payload = {
        content: 'Test document for response format validation with sufficient content length for processing.',
        uri: `test:response-${Date.now()}.md`,
      };

      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, payload);

      expect(response).toMatchObject({
        meta: expect.objectContaining({
          timestamp: expect.any(String),
          requestId: expect.any(String),
          version: 'v1',
        }),
      });

      // Verify timestamp is valid ISO string
      expect(() => new Date(response.meta.timestamp)).not.toThrow();
    });

    test('should maintain consistent error response format for validation errors', async () => {
      const response = await integrationTest.httpClient.post(`${API_BASE}/knowledge`, {
        uri: 'invalid-uri-no-namespace',
      });

      expect(response).toMatchObject({
        success: false,
        error: expect.objectContaining({
          code: expect.any(String),
          message: expect.any(String),
        }),
        meta: expect.objectContaining({
          requestId: expect.any(String),
        }),
      });
    });
  });
});
