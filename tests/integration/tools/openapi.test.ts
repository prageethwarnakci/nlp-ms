/**
 * Integration Test: OpenAPI Specification Endpoint
 *
 * Tests the OpenAPI specification endpoint via REST API.
 * Validates that:
 * - The endpoint is readable (GET) WITHOUT authentication (public documentation);
 *   any other method still needs the bearer token, and so does any GET whose normalized path is not the OpenAPI
 *   route (issue #345 design D7, audits M1 and H1)
 * - The OpenAPI schema has the correct structure
 * - All registered tools are documented
 *
 * NOTE: This test specifically validates that the OpenAPI endpoint bypasses
 * authentication to allow public API documentation access.
 */

import { describe, test, expect } from 'vitest';
import { HttpRestApiClient } from '../helpers/http-client.js';
import { IntegrationTest } from '../helpers/test-base.js';

describe.concurrent('OpenAPI Specification Integration', () => {
  // Create an HTTP client WITHOUT authentication headers
  // This validates that the OpenAPI endpoint is publicly accessible
  const unauthenticatedClient = new HttpRestApiClient({
    // Explicitly don't pass auth headers - this is the key test
  });

  // Also test with authenticated client for comparison
  const integrationTest = new IntegrationTest();

  // Helper to extract OpenAPI spec from wrapped response
  // The HTTP client wraps raw JSON responses in { success: true, data: <response> }
  const getOpenApiSpec = (response: any) => response.data || response;

  describe('Public Access (No Authentication)', () => {
    test('should return OpenAPI specification without authentication', async () => {
      // This is the key test: OpenAPI endpoint should work WITHOUT auth
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      // Should succeed without authentication
      expect(spec).toMatchObject({
        openapi: '3.0.0',
        info: expect.objectContaining({
          title: expect.any(String),
          description: expect.any(String),
          version: expect.any(String),
        }),
        servers: expect.arrayContaining([
          expect.objectContaining({
            url: expect.any(String),
            description: expect.any(String),
          }),
        ]),
        paths: expect.any(Object),
        components: expect.objectContaining({
          schemas: expect.any(Object),
        }),
        tags: expect.any(Array),
      });
    });

    test('should include all registered MCP tools in paths', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      // Verify essential tool endpoints exist
      const paths = spec.paths as Record<string, any>;

      // Check for tool discovery endpoint
      expect(paths).toHaveProperty('/api/v1/tools');
      expect(paths['/api/v1/tools']).toHaveProperty('get');

      // Check for OpenAPI endpoint itself
      expect(paths).toHaveProperty('/api/v1/openapi');
      expect(paths['/api/v1/openapi']).toHaveProperty('get');

      // Check for MCP protocol endpoints
      expect(paths).toHaveProperty('/');
      expect(paths['/']).toHaveProperty('get'); // SSE stream
      expect(paths['/']).toHaveProperty('post'); // JSON-RPC

      // Check for known dedicated tool endpoints (sample validation). The
      // generic /api/v1/tools/{toolName} catch-all (and its per-tool synthetic
      // OpenAPI documentation) was removed — every tool now has its own
      // dedicated route documented via the route registry instead.
      expect(paths).toHaveProperty('/api/v1/version');
      expect(paths['/api/v1/version']).toHaveProperty('get');

      expect(paths).toHaveProperty('/api/v1/nlp/resolutions');
      expect(paths['/api/v1/nlp/resolutions']).toHaveProperty('post');

      expect(paths).toHaveProperty('/api/v1/knowledge');
      expect(paths['/api/v1/knowledge']).toHaveProperty('post');
    });

    test('should include proper component schemas', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      const schemas = spec.components?.schemas as Record<string, any>;

      // Verify base response schemas exist
      expect(schemas).toHaveProperty('RestApiResponse');
      expect(schemas).toHaveProperty('ToolExecutionResponse');
      expect(schemas).toHaveProperty('ToolDiscoveryResponse');
      expect(schemas).toHaveProperty('ToolInfo');
      expect(schemas).toHaveProperty('ErrorResponse');

      // Verify MCP JSON-RPC schemas exist
      expect(schemas).toHaveProperty('McpJsonRpcRequest');
      expect(schemas).toHaveProperty('McpJsonRpcResponse');
      expect(schemas).toHaveProperty('McpJsonRpcError');

      // Verify route request schemas exist AND contain actual property definitions
      // (not empty objects — regression guard for Zod v4 / zod-to-json-schema incompatibility).
      // Schema names come from the route registry (path+method), not from the
      // now-removed per-tool `${tool.name}Request` synthetic schemas.
      expect(schemas.NlpResolutionsPostRequest).toMatchObject({
        type: 'object',
        properties: expect.objectContaining({
          intent: expect.objectContaining({ type: 'string' }),
        }),
        required: expect.arrayContaining(['intent']),
      });

      expect(schemas.KnowledgePostRequest).toMatchObject({
        type: 'object',
        properties: expect.objectContaining({
          uri: expect.objectContaining({ type: 'string' }),
        }),
        required: expect.arrayContaining(['uri']),
      });
    });

    test('should include proper tags for grouping', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      const tags = spec.tags as Array<{ name: string; description: string }>;

      // Verify expected tags exist
      const tagNames = tags.map(t => t.name);

      expect(tagNames).toContain('MCP Protocol');
      expect(tagNames).toContain('Tool Discovery');
      expect(tagNames).toContain('Documentation');
    });
  });

  describe('Schema Validation', () => {
    test('should have valid OpenAPI 3.0 info section', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      expect(spec.info).toMatchObject({
        title: 'nlp-ms REST API',
        description: expect.stringContaining('REST API gateway'),
        version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        contact: {
          name: expect.any(String),
          url: expect.any(String),
          email: expect.stringContaining('@'),
        },
        license: {
          name: 'MIT',
          url: expect.stringContaining('LICENSE'),
        },
      });
    });

    test('should have valid path definitions with proper HTTP methods', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      const paths = spec.paths as Record<string, any>;

      // Tool execution endpoints should only accept POST
      const nlpResolutionsPath = paths['/api/v1/nlp/resolutions'];
      expect(nlpResolutionsPath).toHaveProperty('post');
      expect(nlpResolutionsPath).not.toHaveProperty('get');
      expect(nlpResolutionsPath).not.toHaveProperty('put');
      expect(nlpResolutionsPath).not.toHaveProperty('delete');

      // version is a dedicated no-body GET endpoint
      const versionPath = paths['/api/v1/version'];
      expect(versionPath).toHaveProperty('get');
      expect(versionPath).not.toHaveProperty('post');

      // Tool discovery endpoint should only accept GET
      const toolsPath = paths['/api/v1/tools'];
      expect(toolsPath).toHaveProperty('get');
      expect(toolsPath).not.toHaveProperty('post');

      // OpenAPI endpoint should only accept GET
      const openApiPath = paths['/api/v1/openapi'];
      expect(openApiPath).toHaveProperty('get');
      expect(openApiPath).not.toHaveProperty('post');
    });

    test('should have proper request/response schemas for tools', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);

      const paths = spec.paths as Record<string, any>;
      const nlpResolutionsEndpoint = paths['/api/v1/nlp/resolutions']?.post;

      // Verify request body schema reference
      expect(nlpResolutionsEndpoint).toHaveProperty('requestBody');
      expect(nlpResolutionsEndpoint.requestBody).toMatchObject({
        required: true,
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/NlpResolutionsPostRequest',
            },
          },
        },
      });

      // Verify response schema reference
      expect(nlpResolutionsEndpoint).toHaveProperty('responses');
      expect(nlpResolutionsEndpoint.responses).toHaveProperty('200');
      expect(
        nlpResolutionsEndpoint.responses['200'].content['application/json'].schema
      ).toMatchObject({
        $ref: '#/components/schemas/NlpResolutionsPostResponse',
      });
    });
  });

  describe('Authenticated Access Comparison', () => {
    test('should return same OpenAPI spec with or without authentication', async () => {
      // Get spec without auth
      const unauthResponse = await unauthenticatedClient.get('/api/v1/openapi');
      const unauthSpec = getOpenApiSpec(unauthResponse);

      // Get spec with auth (using the authenticated client from IntegrationTest)
      const authResponse =
        await integrationTest.httpClient.get('/api/v1/openapi');
      const authSpec = getOpenApiSpec(authResponse);

      // Both should return the same OpenAPI spec structure
      expect(unauthSpec.openapi).toBe(authSpec.openapi);
      expect(unauthSpec.info.title).toBe(authSpec.info.title);
      expect(Object.keys(unauthSpec.paths)).toEqual(
        Object.keys(authSpec.paths)
      );
    });
  });

  describe('Error Handling', () => {
    // Issue #345 design D7 (audit M1): the auth exemption covers reads (GET/HEAD) only. A POST body is read before
    // routing, so an unauthenticated POST is refused with 401 first, never parsed. The WWW-Authenticate header is
    // sent only with that 401.
    test('should require authentication for POST on OpenAPI endpoint', async () => {
      const response = await unauthenticatedClient.post('/api/v1/openapi', {});

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('Authentication required'),
        },
        headers: expect.objectContaining({
          'www-authenticate': expect.stringContaining('Bearer resource_metadata='),
        }),
      });
    });

    // Issue #345 design D7 (audit H1): the exemption applies only when the NORMALIZED path the router serves is the
    // OpenAPI route. The router resolves `..` and `%2e%2e`, so a raw path that merely starts with /api/v1/openapi
    // must not skip authentication: the dot-segment paths below resolve to the dispatch audit list, a protected GET
    // route. They are sent with getRawPath because the client's other methods build a WHATWG URL, which resolves
    // both forms of dot segment before sending: the server would see /api/v1/nlp/audit/dispatches and the case
    // would not exercise the exemption at all. ingress-nginx may forward the raw URI or a normalized one; either
    // way no protected data may come back without a token, so the 401 is asserted and nothing about the proxy.
    test.each([
      { rawPath: '/api/v1/openapi/../nlp/audit/dispatches', form: '`..` dot segments to the dispatch audit list' },
      { rawPath: '/api/v1/openapi/%2e%2e/nlp/audit/dispatches', form: '`%2e%2e` dot segments to the dispatch audit list' },
      { rawPath: '/api/v1/openapiX', form: 'a path that only starts with the OpenAPI route' },
    ])('should require authentication for GET $rawPath ($form)', async ({ rawPath }) => {
      const response = await unauthenticatedClient.getRawPath(rawPath);

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('Authentication required'),
        },
        headers: expect.objectContaining({
          'www-authenticate': expect.stringContaining('Bearer resource_metadata='),
        }),
      });
    });

    test('should reject authenticated POST method on OpenAPI endpoint', async () => {
      // OpenAPI endpoint should only accept GET, not POST
      const response = await integrationTest.httpClient.post('/api/v1/openapi', {});

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: expect.stringContaining('GET'),
        },
      });
    });
  });

  /**
   * PRD #354: Route Registry Integration
   * Validates that OpenAPI generator correctly integrates with RestRouteRegistry.
   * Uses minimal representative examples - individual endpoint functionality is
   * tested in their respective integration tests.
   */
  describe('Route Registry Integration (PRD #354)', () => {
    test('should generate OpenAPI paths from route registry with proper structure', async () => {
      const response = await unauthenticatedClient.get('/api/v1/openapi');
      const spec = getOpenApiSpec(response);
      const paths = spec.paths as Record<string, any>;

      // Verify parameterized route converts :param to {param} format
      expect(paths).toHaveProperty('/api/v1/knowledge/source/{sourceIdentifier}');
      const sourceEndpoint = paths['/api/v1/knowledge/source/{sourceIdentifier}']?.delete;
      expect(sourceEndpoint).toBeDefined();

      // Verify path parameter is documented
      expect(sourceEndpoint.parameters).toBeDefined();
      const sourceIdParam = sourceEndpoint.parameters.find(
        (p: any) => p.name === 'sourceIdentifier' && p.in === 'path'
      );
      expect(sourceIdParam).toMatchObject({
        name: 'sourceIdentifier',
        in: 'path',
        required: true,
      });

      // Verify response schema reference exists
      expect(
        sourceEndpoint.responses['200'].content['application/json'].schema.$ref
      ).toBeDefined();

      // Verify error responses are documented
      expect(sourceEndpoint.responses).toHaveProperty('503');

      // Verify tags from route registry are included
      expect(sourceEndpoint.tags).toContain('Knowledge');
    });
  });
});
