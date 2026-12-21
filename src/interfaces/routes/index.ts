/**
 * REST API Route Definitions
 *
 * Central registration of all REST API routes with their Zod schemas.
 * This is the single source of truth for routing, OpenAPI generation, and fixture validation.
 *
 * PRD #354: REST API Route Registry with Auto-Generated OpenAPI and Test Fixtures
 */

import { z } from 'zod';
import { RestRouteRegistry, RouteDefinition } from '../rest-route-registry';
import { MAX_KNOWLEDGE_QUERY_LENGTH, MAX_SESSION_ID_LENGTH } from '../request-limits';
import { KnowledgeFilterSchema } from '../../tools/knowledge-filter';
import {
  // Tool schemas
  ToolDiscoveryResponseSchema,
  ToolExecutionResponseSchema,
  ToolNotFoundErrorSchema,
  InvalidToolRequestErrorSchema,
  ToolExecutionErrorSchema,
  // Knowledge schemas
  DeleteBySourceResponseSchema,
  DeleteBySourcePluginUnavailableErrorSchema,
  DeleteBySourceErrorSchema,
  KnowledgeAskResponseSchema,
  KnowledgeAskBadRequestErrorSchema,
  KnowledgeAskErrorSchema,
  KnowledgeDocumentsResponseSchema,
  KnowledgeDocumentsBadRequestErrorSchema,
  KnowledgeDocumentsPluginUnavailableErrorSchema,
  KnowledgeDocumentsErrorSchema,
  KnowledgeIngestRequestSchema,
  KnowledgeIngestResponseSchema,
  KnowledgeIngestBadRequestErrorSchema,
  KnowledgeIngestDuplicateUriErrorSchema,
  KnowledgeIngestDuplicateContentErrorSchema,
  KnowledgeIngestPluginUnavailableErrorSchema,
  KnowledgeIngestBusyErrorSchema,
  KnowledgeIngestErrorSchema,
  KnowledgeSearchResponseSchema,
  KnowledgeSearchBadRequestErrorSchema,
  KnowledgeSearchPluginUnavailableErrorSchema,
  KnowledgeSearchErrorSchema,
  KnowledgeDeleteAllResponseSchema,
  KnowledgeDeleteAllPluginUnavailableErrorSchema,
  KnowledgeDeleteAllErrorSchema,
  KnowledgeVersionsResponseSchema,
  KnowledgeVersionsBadRequestErrorSchema,
  KnowledgeVersionsPluginUnavailableErrorSchema,
  KnowledgeVersionsErrorSchema,
  KnowledgeRollbackRequestSchema,
  KnowledgeRollbackResponseSchema,
  KnowledgeRollbackBadRequestErrorSchema,
  KnowledgeRollbackVersionNotFoundErrorSchema,
  KnowledgeRollbackPluginUnavailableErrorSchema,
  KnowledgeRollbackErrorSchema,
  ServiceUnavailableErrorSchema,
  // Audit trail schemas (PRD #40)
  AuditResolutionsQuerySchema,
  AuditDispatchesQuerySchema,
  AuditRequestIdParamsSchema,
  AuditResolutionsResponseSchema,
  AuditDispatchesResponseSchema,
  AuditResolutionWithDispatchesResponseSchema,
  AuditBadRequestErrorSchema,
  AuditNotFoundErrorSchema,
  // Common schemas
  InternalServerErrorSchema,
} from '../schemas';

/**
 * Query parameter schemas for various endpoints
 */
const ToolDiscoveryQuerySchema = z.object({
  category: z.string().optional().describe('Filter tools by category'),
  tag: z.string().optional().describe('Filter tools by tag'),
  search: z.string().optional().describe('Search tools by name or description'),
});

/**
 * Path parameter schemas
 */
const SourceIdentifierParamsSchema = z.object({
  sourceIdentifier: z
    .string()
    .describe(
      'Source identifier (e.g., namespace/name of GitKnowledgeSource CR)'
    ),
});

const KnowledgeDocumentsQuerySchema = z.object({
  sourceIdentifier: z.string().optional().describe('Filter by source identifier'),
  limit: z.coerce.number().optional().describe('Maximum documents to return'),
});

// Issue #345: the `maxLength`s on these route schemas document limits the tool handlers enforce. The route schemas are
// documentation only (OpenAPI generation); no request is ever parsed with them.
const KnowledgeAskBodySchema = z.object({
  query: z
    .string()
    .min(1)
    .max(MAX_KNOWLEDGE_QUERY_LENGTH)
    .describe('The question to answer from the knowledge base'),
  limit: z.coerce
    .number()
    .optional()
    .default(20)
    .describe('Maximum chunks to retrieve per search (default: 20)'),
  uriFilter: z
    .string()
    .optional()
    .describe('Optional: filter searches to specific document URI'),
  // Note: this schema is documentation-only for this route (OpenAPI generation
  // via the route table's `body` field) — the actual request is not parsed
  // against it at runtime; runtime validation happens in the shared
  // handleKnowledgeAskTool() (src/tools/knowledge-ask.ts), which both this
  // REST route and the askQueries MCP tool delegate to.
  metadataFilter: KnowledgeFilterSchema.optional().describe(
    'Optional: structured OKF metadata filter (domain/scope/service/trustLevel/lifecycleState exact-or-set match, constraints.* numeric range) — PRD #108 Milestone 4. Carries no trust-level authorization guarantee.'
  ),
});

// GitHub issue #621: a 503 of POST and PUT /api/v1/knowledge is one of two answers, told apart by `error.code`: the plugin system
// is not available (PLUGIN_UNAVAILABLE), or the server is already waiting on the most ingest Jobs it allows (INGEST_BUSY, with a
// `Retry-After` header; nothing was stored). The OpenAPI document of both routes lists both.
const KnowledgeIngestUnavailableErrorSchema = z.union([KnowledgeIngestPluginUnavailableErrorSchema, KnowledgeIngestBusyErrorSchema]);

/**
 * OpenAPI schema placeholder - returns raw OpenAPI spec object
 */
const OpenApiResponseSchema = z
  .object({
    openapi: z.string(),
    info: z.object({
      title: z.string(),
      description: z.string(),
      version: z.string(),
    }),
    paths: z.record(z.string(), z.any()),
  })
  .passthrough();

/**
 * The one path the OpenAPI document is served at. The registry matches a path without parameters exactly, so no other
 * path (a trailing slash, a suffix, a sub-path) serves it. The authentication exemption for the document names this
 * path (issue #345 design D7 H1).
 */
export const OPENAPI_DOCUMENT_PATH = '/api/v1/openapi';

/** A proxy write's refusal: 403 PROXY_WRITES_DISABLED unless the operator turned writes on (GitHub issue #805). */
const PROXY_WRITE_ERRORS = {
  403: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
};

/**
 * All route definitions for the REST API
 */
export const routeDefinitions: RouteDefinition<
  unknown,
  unknown,
  unknown,
  unknown
>[] = [
  // ============================================
  // Tool Discovery Endpoint
  // ============================================
  {
    path: '/api/v1/tools',
    method: 'GET',
    description:
      'Discover available tools with optional filtering by category, tag, or search term',
    tags: ['Tools'],
    query: ToolDiscoveryQuerySchema,
    response: ToolDiscoveryResponseSchema,
    errorResponses: {
      500: InternalServerErrorSchema,
    },
  },

  // ============================================
  // NLP Endpoints
  // ============================================
  {
    path: '/api/v1/nlp/resolutions',
    method: 'POST',
    description: 'Convert natural language intent to a structured IC MS intent request.',
    tags: ['NLP'],
    body: z.object({
      intent: z.string().describe('Natural language intent (can be empty; resolver will return refinement guidance)'),
      submit: z.boolean().optional(),
      sessionId: z.string().max(MAX_SESSION_ID_LENGTH).optional(),
    }).describe('Intent resolution parameters'),
    response: ToolExecutionResponseSchema,
    errorResponses: {
      400: InvalidToolRequestErrorSchema,
      500: ToolExecutionErrorSchema,
    },
  },
  {
    path: '/api/v1/nlp/queries',
    method: 'POST',
    description: 'Ask a question and receive an AI-synthesized answer from the intent domain knowledge base. Uses an agentic approach that can search multiple times with different phrasings for comprehensive answers.',
    tags: ['NLP', 'Knowledge'],
    body: KnowledgeAskBodySchema,
    response: KnowledgeAskResponseSchema,
    errorResponses: {
      400: KnowledgeAskBadRequestErrorSchema,
      503: ServiceUnavailableErrorSchema,
      500: KnowledgeAskErrorSchema,
    },
  },
  {
    path: '/api/v1/nlp/dispatches',
    method: 'POST',
    description: 'Dispatch a resolved intent to the IC MS for execution',
    tags: ['NLP'],
    // An open object, as before, now naming the one field it bounds.
    body: z
      .object({ sessionId: z.string().max(MAX_SESSION_ID_LENGTH).optional() })
      .catchall(z.any())
      .describe('Dispatch intent parameters'),
    response: ToolExecutionResponseSchema,
    errorResponses: {
      400: InvalidToolRequestErrorSchema,
      404: ToolNotFoundErrorSchema,
      500: ToolExecutionErrorSchema,
    },
  },

  // ============================================
  // Audit Trail Endpoints (PRD #40)
  // ============================================
  {
    path: '/api/v1/nlp/audit/resolutions',
    method: 'GET',
    description: 'Query the audit trail of resolveIntent calls — what NLP text was submitted and what it resolved to.',
    tags: ['NLP', 'Audit'],
    query: AuditResolutionsQuerySchema,
    response: AuditResolutionsResponseSchema,
    errorResponses: {
      400: AuditBadRequestErrorSchema,
      500: InternalServerErrorSchema,
    },
  },
  {
    path: '/api/v1/nlp/audit/resolutions/:requestId',
    method: 'GET',
    description: 'Get a single resolution and every dispatch correlated to it — the full trail for one resolveIntent call.',
    tags: ['NLP', 'Audit'],
    params: AuditRequestIdParamsSchema,
    response: AuditResolutionWithDispatchesResponseSchema,
    errorResponses: {
      404: AuditNotFoundErrorSchema,
      500: InternalServerErrorSchema,
    },
  },
  {
    path: '/api/v1/nlp/audit/dispatches',
    method: 'GET',
    description: 'Query the audit trail of dispatchIntent calls — what was actually dispatched and its outcome.',
    tags: ['NLP', 'Audit'],
    query: AuditDispatchesQuerySchema,
    response: AuditDispatchesResponseSchema,
    errorResponses: {
      400: AuditBadRequestErrorSchema,
      500: InternalServerErrorSchema,
    },
  },

  // ============================================
  // Named Tool Endpoints (REST-compliant nouns)
  // ============================================
  {
    path: '/api/v1/version',
    method: 'GET',
    description: 'Get comprehensive system health and version information',
    tags: ['Tools'],
    response: ToolExecutionResponseSchema,
    errorResponses: {
      500: ToolExecutionErrorSchema,
    },
  },
  // ============================================
  // OpenAPI Endpoint
  // ============================================
  {
    path: OPENAPI_DOCUMENT_PATH,
    method: 'GET',
    description: 'Get the OpenAPI 3.0 specification for this API',
    tags: ['Documentation'],
    response: OpenApiResponseSchema,
    errorResponses: {
      500: InternalServerErrorSchema,
    },
  },

  // ============================================
  // Knowledge Base Endpoints (PRD #356)
  // ============================================
  {
    path: '/api/v1/knowledge',
    method: 'POST',
    description:
      'Ingest a document into the knowledge base with semantic chunking and deduplication (exact URI + vector similarity)',
    tags: ['Knowledge'],
    body: KnowledgeIngestRequestSchema,
    response: KnowledgeIngestResponseSchema,
    errorResponses: {
      400: KnowledgeIngestBadRequestErrorSchema,
      409: KnowledgeIngestDuplicateUriErrorSchema,
      503: KnowledgeIngestUnavailableErrorSchema,
      500: KnowledgeIngestErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge',
    method: 'PUT',
    description:
      'Update a document in the knowledge base (upsert semantics with deduplication checks)',
    tags: ['Knowledge'],
    body: KnowledgeIngestRequestSchema,
    response: KnowledgeIngestResponseSchema,
    errorResponses: {
      400: KnowledgeIngestBadRequestErrorSchema,
      409: KnowledgeIngestDuplicateContentErrorSchema,
      503: KnowledgeIngestUnavailableErrorSchema,
      500: KnowledgeIngestErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge',
    method: 'GET',
    description:
      'Search the knowledge base with optional semantic similarity matching',
    tags: ['Knowledge'],
    query: z.object({
      q: z.string().max(MAX_KNOWLEDGE_QUERY_LENGTH).optional().describe('Search query'),
      query: z.string().max(MAX_KNOWLEDGE_QUERY_LENGTH).optional().describe('Alias for "q" parameter'),
      limit: z.coerce.number().optional().describe('Maximum results to return (default: 20)'),
    }),
    response: KnowledgeSearchResponseSchema,
    errorResponses: {
      400: KnowledgeSearchBadRequestErrorSchema,
      503: KnowledgeSearchPluginUnavailableErrorSchema,
      500: KnowledgeSearchErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge',
    method: 'DELETE',
    description:
      'Delete documents from the knowledge base. With no query params, deletes everything. ' +
      'With ?uri=<uri>, deletes only the chunks for that one document.',
    tags: ['Knowledge'],
    query: z.object({
      uri: z.string().optional().describe('Delete only this document\'s chunks instead of everything'),
    }),
    response: KnowledgeDeleteAllResponseSchema,
    errorResponses: {
      503: KnowledgeDeleteAllPluginUnavailableErrorSchema,
      500: KnowledgeDeleteAllErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge/source/:sourceIdentifier',
    method: 'DELETE',
    description:
      'Delete all knowledge base chunks for a source identifier. Used by controller for GitKnowledgeSource cleanup.',
    tags: ['Knowledge'],
    params: SourceIdentifierParamsSchema,
    response: DeleteBySourceResponseSchema,
    errorResponses: {
      503: DeleteBySourcePluginUnavailableErrorSchema,
      500: DeleteBySourceErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge/documents',
    method: 'GET',
    description: 'List deduplicated documents currently stored in the knowledge base.',
    tags: ['Knowledge'],
    query: KnowledgeDocumentsQuerySchema,
    response: KnowledgeDocumentsResponseSchema,
    errorResponses: {
      400: KnowledgeDocumentsBadRequestErrorSchema,
      503: KnowledgeDocumentsPluginUnavailableErrorSchema,
      500: KnowledgeDocumentsErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge/versions',
    method: 'GET',
    description: 'List a document\'s version history (PRD #108 Milestone 6).',
    tags: ['Knowledge'],
    query: z.object({
      uri: z.string().describe('Document URI to list versions for'),
    }),
    response: KnowledgeVersionsResponseSchema,
    errorResponses: {
      400: KnowledgeVersionsBadRequestErrorSchema,
      503: KnowledgeVersionsPluginUnavailableErrorSchema,
      500: KnowledgeVersionsErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge/rollback',
    method: 'POST',
    description:
      'Restore a prior version of a document as the active one, without re-supplying content (PRD #108 Milestone 6).',
    tags: ['Knowledge'],
    body: KnowledgeRollbackRequestSchema,
    response: KnowledgeRollbackResponseSchema,
    errorResponses: {
      400: KnowledgeRollbackBadRequestErrorSchema,
      404: KnowledgeRollbackVersionNotFoundErrorSchema,
      503: KnowledgeRollbackPluginUnavailableErrorSchema,
      500: KnowledgeRollbackErrorSchema,
    },
  },
  {
    path: '/api/v1/knowledge/source/:sourceIdentifier/reingest',
    method: 'POST',
    description:
      'Delete existing documents for a knowledge source. Does NOT yet trigger a new ingestion job (jobStatus:\'not_implemented\' in the response) — re-ingestion must be triggered separately.',
    tags: ['Knowledge'],
    params: z.object({
      sourceIdentifier: z
        .string()
        .min(1)
        .regex(/^[a-zA-Z0-9\-_]+$/)
        .describe('Source identifier (GitKnowledgeSource name or URI prefix)'),
    }),
    response: z.object({
      success: z.boolean(),
      data: z.object({
        sourceId: z.string(),
        jobId: z.string(),
        message: z.string(),
        deletedChunks: z.number(),
        jobStatus: z.enum(['pending', 'running', 'completed', 'failed']),
      }),
    }),
    errorResponses: {
      400: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      401: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      409: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
      503: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
    },
  },
  // /api/v1/nlp/queries handles knowledge "ask" — see NLP Endpoints section above

  // IC-MS proxy routes — forward to IC-MS stub for integration test state verification.
  // Writes are refused unless the operator turns them on (GitHub issue #805, see handleProxyToIms in rest-api.ts).
  { path: '/intentManagement/v5/intent/:id', method: 'GET', description: 'Proxy: get intent from IC-MS', tags: ['Proxy'], response: z.unknown() },
  { path: '/intentManagement/v5/intent/:id', method: 'PUT', description: 'Proxy: full-replace intent in IC-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intent/:id', method: 'POST', description: 'Proxy: conditional update intent in IC-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intent/:id', method: 'DELETE', description: 'Proxy: terminate intent in IC-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  // ID-MS proxy routes — collection POST first, then draft/:id before bare spec/:id to avoid param collision
  { path: '/intentManagement/v5/intentSpecification', method: 'POST', description: 'Proxy: create spec in ID-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intentSpecification/draft/:id', method: 'GET', description: 'Proxy: get spec draft from ID-MS', tags: ['Proxy'], response: z.unknown() },
  { path: '/intentManagement/v5/intentSpecification/draft/:id', method: 'PUT', description: 'Proxy: full-replace spec draft in ID-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intentSpecification/draft/:id', method: 'POST', description: 'Proxy: conditional update spec draft in ID-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intentSpecification/draft/:id', method: 'DELETE', description: 'Proxy: delete spec draft in ID-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
  { path: '/intentManagement/v5/intentSpecification/:id', method: 'GET', description: 'Proxy: get spec from ID-MS', tags: ['Proxy'], response: z.unknown() },
  { path: '/intentManagement/v5/intentSpecification/:id', method: 'DELETE', description: 'Proxy: retire spec in ID-MS (off by default)', tags: ['Proxy'], response: z.unknown(), errorResponses: PROXY_WRITE_ERRORS },
];

/**
 * Register all routes with the provided registry
 */
export function registerAllRoutes(registry: RestRouteRegistry): void {
  for (const route of routeDefinitions) {
    registry.register(route);
  }
}

/**
 * Get route count - useful for validation
 */
export function getRouteCount(): number {
  return routeDefinitions.length;
}
