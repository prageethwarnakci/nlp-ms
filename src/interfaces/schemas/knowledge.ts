/**
 * Knowledge Base REST API Response Schemas
 *
 * PRD #356: Knowledge Base System
 * Schemas for HTTP-only endpoints (not exposed via MCP): ingest, list,
 * delete — dashboard/CI-oriented CRUD, RESTful design (GET, POST, DELETE
 * on /knowledge). The Knowledge Ask schemas below are the exception — Ask
 * is also exposed as the `askQueries` MCP tool (src/tools/knowledge-ask.ts,
 * knowledge-ask-mcp PRD, 2026-07-10) since it's a natural-language,
 * agent-relevant action, unlike the CRUD operations.
 */

import { z } from 'zod';
import { createSuccessResponseSchema, ErrorResponseSchema } from './common';

/**
 * Delete by source response data
 */
export const DeleteBySourceDataSchema = z.object({
  sourceIdentifier: z.string().describe('The source identifier that was deleted'),
  chunksDeleted: z.number().describe('Number of chunks deleted'),
});

export type DeleteBySourceData = z.infer<typeof DeleteBySourceDataSchema>;

/**
 * Delete by source success response
 */
export const DeleteBySourceResponseSchema = createSuccessResponseSchema(DeleteBySourceDataSchema);

export type DeleteBySourceResponse = z.infer<typeof DeleteBySourceResponseSchema>;

/**
 * Delete by source error responses
 */
export const DeleteBySourceBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const DeleteBySourcePluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const DeleteBySourceErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('DELETE_SOURCE_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/**
 * Knowledge base document summary
 */
export const KnowledgeDocumentSummarySchema = z.object({
  uri: z.string().describe('Source document URI'),
  chunkCount: z.number().describe('Number of chunks observed for the document'),
  totalChunks: z.number().describe('Total chunk count reported by the source document'),
  ingestedAt: z.string().optional().describe('Most recent ingestion timestamp observed for the document'),
  sourceIdentifier: z.string().optional().describe('Source identifier from chunk metadata, if present'),
  metadata: z.record(z.string(), z.unknown()).describe('Document metadata from the first observed chunk'),
});

export type KnowledgeDocumentSummary = z.infer<typeof KnowledgeDocumentSummarySchema>;

/**
 * Knowledge documents list response data
 */
export const KnowledgeDocumentsDataSchema = z.object({
  documents: z.array(KnowledgeDocumentSummarySchema).describe('Deduplicated documents in the knowledge base'),
  totalDocuments: z.number().describe('Total number of unique documents returned'),
  chunksScanned: z.number().describe('Total number of chunks scanned while building the document list'),
  limit: z.number().describe('Maximum number of chunks scanned from the collection'),
  sourceIdentifier: z.string().optional().describe('Optional source identifier filter applied to the list'),
});

export type KnowledgeDocumentsData = z.infer<typeof KnowledgeDocumentsDataSchema>;

/**
 * Knowledge documents list success response
 */
export const KnowledgeDocumentsResponseSchema = createSuccessResponseSchema(KnowledgeDocumentsDataSchema);

export type KnowledgeDocumentsResponse = z.infer<typeof KnowledgeDocumentsResponseSchema>;

/**
 * Knowledge documents list error responses
 */
export const KnowledgeDocumentsBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeDocumentsPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeDocumentsErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('LIST_DOCUMENTS_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

// ============================================
// Knowledge Ask Schemas (PRD #356)
// AI-synthesized answers — exposed via REST (POST /api/v1/nlp/queries)
// AND the askQueries MCP tool (src/tools/knowledge-ask.ts), sharing one
// pure handler (knowledge-ask-mcp PRD, 2026-07-10).
// ============================================

/**
 * Source reference in knowledge ask response
 */
export const KnowledgeAskSourceSchema = z.object({
  uri: z.string().describe('Source document URI'),
  title: z.string().optional().describe('Document title if available from metadata'),
});

export type KnowledgeAskSource = z.infer<typeof KnowledgeAskSourceSchema>;

/**
 * Chunk in knowledge ask response
 */
export const KnowledgeAskChunkSchema = z.object({
  content: z.string().describe('Chunk text content'),
  uri: z.string().describe('Source document URI'),
  score: z.number().describe('Relevance score from semantic search'),
  chunkIndex: z.number().describe('Position of chunk within source document'),
});

export type KnowledgeAskChunk = z.infer<typeof KnowledgeAskChunkSchema>;

/**
 * Knowledge Ask response data
 */
export const KnowledgeAskDataSchema = z.object({
  answer: z.string().describe('AI-synthesized answer to the question'),
  sources: z.array(KnowledgeAskSourceSchema).describe('Deduplicated source documents used'),
  chunks: z.array(KnowledgeAskChunkSchema).describe('Original chunks for transparency'),
});

export type KnowledgeAskData = z.infer<typeof KnowledgeAskDataSchema>;

/**
 * Knowledge Ask success response
 */
export const KnowledgeAskResponseSchema = createSuccessResponseSchema(KnowledgeAskDataSchema);

export type KnowledgeAskResponse = z.infer<typeof KnowledgeAskResponseSchema>;

/**
 * Knowledge Ask error responses
 */
export const KnowledgeAskBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeAskAIUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('AI_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeAskPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeAskErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.enum(['SEARCH_ERROR', 'SYNTHESIS_ERROR']),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

// ============================================
// Knowledge Ingest Schemas (RESTful POST)
// ============================================

/**
 * Knowledge ingest request body
 * Basic validation only; detailed validation done in REST handler
 */
export const KnowledgeIngestRequestSchema = z.object({
  content: z.string()
    .min(1, 'Content is required')
    .refine(
      (val) => val.trim().length > 0,
      { message: 'Content must not be empty or whitespace only' }
    )
    .describe('Document content to ingest (50+ characters required)'),
  uri: z.string()
    .min(1, 'URI is required')
    .describe('Namespaced document identifier (format: "namespace:path/to/doc")'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Optional metadata to store with chunks'),
});

export type KnowledgeIngestRequest = z.infer<typeof KnowledgeIngestRequestSchema>;

/**
 * Knowledge ingest response data
 */
export const KnowledgeIngestDataSchema = z.object({
  uri: z.string().describe('Document URI that was ingested'),
  chunksCreated: z.number().describe('Number of chunks created'),
  contentLength: z.number().describe('Length of ingested content'),
  message: z.string().describe('Ingestion summary message'),
  unchanged: z
    .literal(true)
    .optional()
    .describe(
      'Present only when nothing was written because the active version already holds this document (GitHub issue #264), or, when no version is active, its retired highest version does (GitHub issue #346)'
    ),
  activeVersion: z.number().int().optional().describe('With unchanged: the active version that holds the document'),
  retiredVersion: z
    .number()
    .int()
    .optional()
    .describe('With unchanged, when no version of the uri is active: the retired version that holds the document, which declares itself retired (GitHub issue #346)'),
});

export type KnowledgeIngestData = z.infer<typeof KnowledgeIngestDataSchema>;

/**
 * Knowledge ingest success response
 */
export const KnowledgeIngestResponseSchema = createSuccessResponseSchema(KnowledgeIngestDataSchema);

export type KnowledgeIngestResponse = z.infer<typeof KnowledgeIngestResponseSchema>;

/**
 * Knowledge ingest error responses
 */
export const KnowledgeIngestBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/**
 * Duplicate URI error (exact match)
 */
export const KnowledgeIngestDuplicateUriErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('DUPLICATE_URI'),
    message: z.string(),
    details: z.object({
      existingUri: z.string().describe('URI that already exists in KB'),
      suggestion: z.string().describe('Recommended action'),
    }).optional(),
  }),
});

export type KnowledgeIngestDuplicateUriError = z.infer<typeof KnowledgeIngestDuplicateUriErrorSchema>;

/**
 * Duplicate content error (similarity detected)
 */
export const KnowledgeIngestDuplicateContentErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('DUPLICATE_CONTENT'),
    message: z.string(),
    details: z.object({
      similarity: z.number().describe('Content similarity score (0-1)'),
      existingDocument: z.object({
        uri: z.string().describe('URI of similar document'),
        ingestedAt: z.string().optional().describe('When document was ingested'),
        metadata: z.record(z.string(), z.unknown()).optional().describe('Existing document metadata'),
      }).describe('Similar document found in KB'),
      suggestion: z.string().describe('Recommended action (delete old, use different URI, etc.)'),
    }).optional(),
  }),
});

export type KnowledgeIngestDuplicateContentError = z.infer<typeof KnowledgeIngestDuplicateContentErrorSchema>;

/**
 * Invalid URI format error
 */
export const KnowledgeIngestInvalidUriErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('INVALID_URI_FORMAT'),
    message: z.string(),
    details: z.object({
      hint: z.string().describe('Format description'),
      example: z.string().describe('Valid URI example'),
    }).optional(),
  }),
});

export type KnowledgeIngestInvalidUriError = z.infer<typeof KnowledgeIngestInvalidUriErrorSchema>;

/**
 * Invalid content error (too short, too long, etc.)
 */
export const KnowledgeIngestInvalidContentErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('INVALID_CONTENT'),
    message: z.string(),
    details: z.object({
      contentLength: z.number().describe('Current content length, in characters'),
      minLength: z.number().optional().describe('Minimum required length, in characters'),
      maxLength: z.number().optional().describe('Maximum allowed length, in characters'),
      contentBytes: z.number().optional().describe("The content's length in UTF-8 bytes as the Job writes it, each $ counted twice (Job mode only): present when the content, or the Job's annotation, is what was refused"),
      metadataBytes: z.number().optional().describe("The metadata's length in UTF-8 bytes of its JSON text, each $ counted twice (Job mode only): present when the metadata is what was refused, next to its own maxBytes"),
      uriBytes: z.number().optional().describe("The uri's length in UTF-8 bytes, each $ counted twice (Job mode only): present when the uri is what was refused, next to its own maxBytes"),
      maxBytes: z.number().optional().describe('The most bytes the refused input may take (Job mode only), for that input only: 131,043 for the content (with contentBytes), 131,042 for the metadata JSON text (with metadataBytes), 131,047 for the uri (with uriBytes)'),
      annotationBytes: z.number().optional().describe("An upper bound of the bytes the Job's last-applied-configuration annotation would take (Job mode only)"),
      maxAnnotationBytes: z.number().optional().describe("The most bytes the cluster takes for an object's annotations: 262,144 (Job mode only)"),
      contentNulIndex: z.number().optional().describe('The position, in characters from 0, of the first U+0000 in the content (Job mode only): present when the content is refused for holding one'),
      uriNulIndex: z.number().optional().describe('The position, in characters from 0, of the first U+0000 in the uri (Job mode only): present when the uri is refused for holding one'),
    }).optional(),
  }),
});

export type KnowledgeIngestInvalidContentError = z.infer<typeof KnowledgeIngestInvalidContentErrorSchema>;

export const KnowledgeIngestPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/**
 * The server is already waiting on the most knowledge ingest Jobs it allows at once (GitHub issue #621, OpenSpec change
 * cap-concurrent-ingest-jobs): 503 with a `Retry-After` header. Nothing was stored and no Job was created, so the ingest can be
 * retried. The message is fixed and holds no part of the request; the details are two whole numbers (the names are those of
 * INGEST_BUSY_DETAIL_KEYS in src/core/knowledge-ingest-conflict.ts, which a unit test compares).
 */
export const KnowledgeIngestBusyErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('INGEST_BUSY'),
    message: z.string(),
    details: z.object({
      maxConcurrent: z.number().describe('The most ingest Jobs one server pod waits on at once (knowledge.ingestionJob.maxConcurrent)'),
      retryAfterSeconds: z.number().describe('The seconds to wait before retrying: the value of the Retry-After header'),
    }).optional(),
  }),
});

export type KnowledgeIngestBusyError = z.infer<typeof KnowledgeIngestBusyErrorSchema>;

export const KnowledgeIngestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('INGEST_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

// ============================================
// Knowledge Search Schemas (RESTful GET)
// ============================================

/**
 * Knowledge search result chunk
 */
export const KnowledgeSearchChunkSchema = z.object({
  id: z.string().describe('Unique chunk identifier'),
  content: z.string().describe('Chunk text content'),
  uri: z.string().describe('Source document URI'),
  score: z.number().describe('Relevance score from semantic search'),
  chunkIndex: z.number().describe('Position of chunk within source document'),
  totalChunks: z.number().describe('Total chunks in the source document'),
  metadata: z.record(z.string(), z.unknown()).describe('Chunk metadata'),
});

export type KnowledgeSearchChunk = z.infer<typeof KnowledgeSearchChunkSchema>;

/**
 * Knowledge search response data
 */
export const KnowledgeSearchDataSchema = z.object({
  chunks: z.array(KnowledgeSearchChunkSchema).describe('Search results'),
  totalMatches: z.number().describe('Total number of matching chunks'),
  limit: z.number().describe('Search limit applied'),
});

export type KnowledgeSearchData = z.infer<typeof KnowledgeSearchDataSchema>;

/**
 * Knowledge search success response
 */
export const KnowledgeSearchResponseSchema = createSuccessResponseSchema(KnowledgeSearchDataSchema);

export type KnowledgeSearchResponse = z.infer<typeof KnowledgeSearchResponseSchema>;

/**
 * Knowledge search error responses
 */
export const KnowledgeSearchBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeSearchPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeSearchErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('SEARCH_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

// ============================================
// Knowledge Delete All Schemas (RESTful DELETE)
// ============================================

/**
 * Knowledge delete response data. Covers both DELETE modes on the same
 * endpoint: delete-all (no `uri`) and delete-by-uri (`uri` present, when the
 * `?uri=` query param is supplied — `confirmation` does not apply there).
 */
export const KnowledgeDeleteAllDataSchema = z.object({
  uri: z.string().optional().describe('Document URI, present only when deleting a single document via ?uri='),
  chunksDeleted: z.number().describe('Number of chunks deleted'),
  message: z.string().describe('Deletion summary message'),
  confirmation: z.string().optional().describe('Confirmation message for deletion (delete-all only)'),
});

export type KnowledgeDeleteAllData = z.infer<typeof KnowledgeDeleteAllDataSchema>;

/**
 * Knowledge delete all success response
 */
export const KnowledgeDeleteAllResponseSchema = createSuccessResponseSchema(KnowledgeDeleteAllDataSchema);

export type KnowledgeDeleteAllResponse = z.infer<typeof KnowledgeDeleteAllResponseSchema>;

/**
 * Knowledge delete all error responses
 */
export const KnowledgeDeleteAllPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeDeleteAllErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('DELETE_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

// ============================================
// Knowledge Version History / Rollback Schemas (PRD #108 Milestone 6)
// ============================================

/**
 * One version of a document, as returned by listVersions.
 */
export const KnowledgeVersionInfoSchema = z.object({
  version: z.number().describe('Version number (monotonically increasing per uri)'),
  lifecycleState: z.enum(['active', 'retired']).describe('Whether this version is the currently active one'),
});

export const KnowledgeVersionsDataSchema = z.object({
  uri: z.string().describe('Document URI'),
  versions: z.array(KnowledgeVersionInfoSchema).describe('Every known version of this document, oldest first'),
  message: z.string().describe('Summary message'),
});

export type KnowledgeVersionsData = z.infer<typeof KnowledgeVersionsDataSchema>;

export const KnowledgeVersionsResponseSchema = createSuccessResponseSchema(KnowledgeVersionsDataSchema);

export type KnowledgeVersionsResponse = z.infer<typeof KnowledgeVersionsResponseSchema>;

export const KnowledgeVersionsBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeVersionsPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeVersionsErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('LIST_VERSIONS_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/**
 * Rollback request body
 */
export const KnowledgeRollbackRequestSchema = z.object({
  uri: z.string().min(1, 'URI is required').describe('Document URI to roll back'),
  version: z.number().int().min(1, 'version must be a positive integer').describe('Version number to restore as active'),
});

export type KnowledgeRollbackRequest = z.infer<typeof KnowledgeRollbackRequestSchema>;

/**
 * Rollback response data.
 */
export const KnowledgeRollbackDataSchema = z.object({
  uri: z.string().describe('Document URI'),
  activeVersion: z.number().describe('The version number that is now active (the rollback target)'),
  previousActiveVersion: z.number().describe('The version number that was active before this rollback'),
  message: z.string().describe('Summary message'),
});

export type KnowledgeRollbackData = z.infer<typeof KnowledgeRollbackDataSchema>;

export const KnowledgeRollbackResponseSchema = createSuccessResponseSchema(KnowledgeRollbackDataSchema);

export type KnowledgeRollbackResponse = z.infer<typeof KnowledgeRollbackResponseSchema>;

export const KnowledgeRollbackBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('BAD_REQUEST'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeRollbackVersionNotFoundErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('VERSION_NOT_FOUND'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeRollbackPluginUnavailableErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('PLUGIN_UNAVAILABLE'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const KnowledgeRollbackErrorSchema = ErrorResponseSchema.extend({
  error: z.object({
    code: z.literal('ROLLBACK_ERROR'),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
