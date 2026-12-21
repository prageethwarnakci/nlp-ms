/**
 * Knowledge Base Management Tool
 *
 * MCP tool for managing the knowledge base: ingest documents, search, delete, and retrieve chunks.
 * Documents are chunked (via plugin), embedded, and stored in Qdrant for semantic search.
 *
 * PRD #356: Knowledge Base System
 */

import { z } from 'zod';
import { Logger } from '../core/error-handling';
import { NlpMs } from '../core/index';
import { invokePluginTool, isPluginInitialized } from '../core/plugin-registry';
import { getCurrentCallerId } from '../interfaces/request-context';
import { EmbeddingService } from '../core/embedding-service';
import {
  deleteChunksByUri,
  ingestKnowledgeDocument,
  isVersionComplete,
  KnowledgeUriReadCappedError,
  queryChunksByUri,
  queryChunksByUriGuarded,
  setChunksLifecycleState,
  URI_QUERY_LIMIT,
  uriReadCappedResponse,
} from '../core/knowledge-ingestion';
import {
  LifecycleChunkMissingError,
  LifecycleGuardUnsupportedError,
  LifecyclePayloadUpdateUnsupportedError,
  LifecycleWriteConflictError,
  MAX_LIFECYCLE_ATTEMPTS,
  PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE,
  UNGUARDED_PLUGIN_MESSAGE,
} from '../core/knowledge-lifecycle-guard';
import { runKnowledgeIngestionJob } from '../core/knowledge-ingestion-job';
import {
  KnowledgeIngestionBusyError,
  KnowledgeIngestionJobError,
  KnowledgeIngestionRequestRefusedError,
  KnowledgeIngestionRequestTooLargeError,
} from '../core/knowledge-ingestion-job-error';
import {
  boundedUri,
  ingestRefusalLogFields,
  ingestRefusalLogMessage,
  invalidFrontmatterMessage,
  isJobIngestionMode,
} from '../core/knowledge-ingestion-limits';
import { KnowledgeIngestionConflictError, narrowIngestConflict, narrowIngestConflictResult } from '../core/knowledge-ingest-conflict';
import { FrontmatterParseError, splitFrontmatter, validateFrontmatter } from '../core/frontmatter';
import {
  KnowledgeSearchResponse,
  KnowledgeSearchResultItem,
  DeleteByUriResponse,
  DeleteAllKnowledgeResponse,
  ListVersionsResponse,
  RollbackResponse,
  KnowledgeVersionInfo,
} from '../core/knowledge-types';
import {
  KnowledgeFilterSchema,
  KnowledgeFilterValidationError,
  validateKnowledgeFilter,
  buildOkfFilterClauses,
  type KnowledgeFilter,
} from './knowledge-filter';
import { rerankCandidates, RERANK_CANDIDATE_CAP, type RerankCandidate } from './knowledge-rerank';
import { checkKnowledgeIngestRequest, MAX_KNOWLEDGE_QUERY_LENGTH } from '../interfaces/request-limits';
import { logUnexpectedError, unexpectedErrorMessage } from '../core/unexpected-error';

/**
 * Collection name for knowledge base chunks in Qdrant
 */
const KNOWLEDGE_COLLECTION = 'knowledge-base';

// Tool metadata for MCP registration
export const MANAGE_KNOWLEDGE_TOOL_NAME = 'manageKnowledge';
export const MANAGE_KNOWLEDGE_TOOL_DESCRIPTION =
  'Manage the knowledge base: ingest documents, search with natural language, or delete chunks. ' +
  'Use "ingest" to store organizational documentation, "search" to find relevant content semantically, ' +
  '"deleteByUri" to remove all chunks for a document, "deleteAll" to clear the entire knowledge base, ' +
  '"listVersions" to see a document\'s version history, or "rollback" to restore a prior version as active. ' +
  'TIP: For complex questions, you can call search multiple times with different phrasings to gather ' +
  'comprehensive information before synthesizing your answer.';

// Input schema using Zod
export const MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA = {
  operation: z
    .enum(['ingest', 'search', 'deleteByUri', 'deleteAll', 'listVersions', 'rollback'])
    .describe(
      'Operation to perform: "ingest" to add documents, "search" for semantic search, "deleteByUri" to remove all chunks for a document, "deleteAll" to clear the entire knowledge base, "listVersions" to see a document\'s version history, or "rollback" to restore a prior version as the active one.'
    ),
  content: z
    .string()
    .optional()
    .describe('Document content to ingest (required for ingest operation).'),
  uri: z
    .string()
    .optional()
    .describe(
      'Full URL identifying the document (required for ingest, deleteByUri, listVersions, and rollback). ' +
        'E.g., https://github.com/org/repo/blob/main/docs/guide.md'
    ),
  version: z
    .number()
    .optional()
    .describe('Target version number to roll back to (required for rollback operation).'),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional metadata to store with chunks'),
  query: z
    .string()
    .optional()
    .describe('Natural language search query (required for search operation).'),
  limit: z
    .number()
    .optional()
    .describe('Maximum number of results to return for search (default: 20).'),
  uriFilter: z
    .string()
    .optional()
    .describe('Optional exact URI to filter search results to a single document (e.g., "https://github.com/org/repo/blob/main/docs/guide.md").'),
  metadataFilter: KnowledgeFilterSchema.optional().describe(
    'Optional: structured OKF metadata filter for search (domain/scope/service/trustLevel/lifecycleState exact-or-set match, constraints.* numeric range) — PRD #108 Milestone 4. Carries no trust-level authorization guarantee.'
  ),
  interaction_id: z.string().optional().describe('INTERNAL ONLY - Do not populate.'),
};

/**
 * Input type for knowledge management tool
 */
export interface ManageKnowledgeInput {
  operation: 'ingest' | 'search' | 'deleteByUri' | 'deleteAll' | 'listVersions' | 'rollback';
  content?: string;
  uri?: string;
  version?: number;
  metadata?: Record<string, unknown>;
  query?: string;
  limit?: number;
  uriFilter?: string;
  metadataFilter?: KnowledgeFilter;
  interaction_id?: string;
}

/**
 * Plugin name for agentic-tools
 */
const PLUGIN_NAME = 'agentic-tools';

function isCollectionNotFoundError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('not found') ||
    (normalized.includes('collection') &&
      (normalized.includes('does not exist') || normalized.includes('not exist')))
  );
}

/**
 * Create error response matching other tool patterns
 */
function createErrorResponse(message: string, details?: Record<string, unknown>) {
  return {
    success: false,
    error: { message, ...details },
  };
}

/**
 * An operation's answer to an exception it did not expect (GitHub issue #375), or to a dependency's text it was handed as
 * data, such as the plugin's error text in a failed search (GitHub issue #385): its fixed message and the operation, as
 * before, and in `error.error` (which the REST routes forward as `details.error`) a fixed text naming the requestId where the
 * exception's or the dependency's text used to be. The shape is unchanged (review CR-003); the text is logged only.
 */
function unexpectedFailure(
  logger: Logger,
  error: unknown,
  failure: { operation: string; message: string; logMessage: string; action: string },
  logData: { requestId: string } & Record<string, unknown>
) {
  logUnexpectedError(logger, failure.logMessage, error, logData);
  return createErrorResponse(failure.message, {
    operation: failure.operation,
    error: unexpectedErrorMessage(failure.action, logData.requestId),
  });
}

/**
 * Handle the ingest operation
 */
async function handleIngestOperation(
  args: ManageKnowledgeInput,
  logger: Logger,
  requestId: string
): Promise<unknown> {
  const { content, uri, metadata } = args;

  // Validate required parameters
  if (!content) {
    return createErrorResponse('Missing required parameter: content', {
      operation: 'ingest',
      hint: 'Provide the document content to ingest',
    });
  }

  if (!uri) {
    return createErrorResponse('Missing required parameter: uri', {
      operation: 'ingest',
      hint: 'Provide the full URL identifying the document (e.g., https://github.com/org/repo/blob/main/docs/guide.md)',
    });
  }

  // Issue #345: the checks REST applies, from the one shared function (design D1), before the plugin check, the frontmatter
  // check and either ingestion mode, so a refused request is never embedded, stored or submitted as a job.
  const requestError = checkKnowledgeIngestRequest(uri, content);
  if (requestError) {
    // The uri is cut to its first 2,048 characters in the line (GitHub issue #617, audit AU-001): it has no length of its own.
    logger.warn(
      ingestRefusalLogMessage(requestError.details),
      ingestRefusalLogFields(requestId, uri, requestError.details)
    );
    return createErrorResponse(requestError.message, {
      code: requestError.code,
      operation: 'ingest',
      ...requestError.details,
    });
  }

  // Check plugin availability
  if (!isPluginInitialized()) {
    return createErrorResponse('Plugin system not available', {
      operation: 'ingest',
      hint: 'The agentic-tools plugin must be running for knowledge base operations',
    });
  }

  // Every log line of the ingest writes this, never `uri` (GitHub issue #633): a uri has no length of its own.
  const logUri = boundedUri(uri);

  if (isJobIngestionMode()) {
    // Validate frontmatter synchronously, before ever submitting the Kubernetes
    // Job. The Job worker (knowledge-ingest-worker.ts) runs this same check via
    // ingestKnowledgeDocument(), but a rejection there only exits the pod
    // process -- runKnowledgeIngestionJob() polls the Job's conditions, so the
    // wait ends once the Job reports Failed (after its one retry; normally
    // within one poll interval of the failure, and after the pod diagnostics),
    // but the caller would get a generic "did not complete" error only then,
    // after a Job was submitted, instead of the immediate, specific error
    // returned here without submitting a Job (CR-003).
    try {
      const { frontmatter } = splitFrontmatter(content);
      if (frontmatter) {
        const validationErrors = validateFrontmatter(frontmatter);
        if (validationErrors.length > 0) {
          const message = invalidFrontmatterMessage(uri, validationErrors);
          logger.error('Frontmatter failed OKF schema validation', new Error(message), {
            requestId,
            uri: logUri,
            validationErrors,
          });
          return createErrorResponse(message, { operation: 'ingest', validationErrors, error: message });
        }
      }
    } catch (error) {
      if (error instanceof FrontmatterParseError) {
        const message = invalidFrontmatterMessage(uri);
        logger.error('Invalid frontmatter in document', new Error(message), { requestId, uri: logUri });
        return createErrorResponse(message, { operation: 'ingest', error: message });
      }
      throw error;
    }

    logger.info('Submitting knowledge ingestion as Kubernetes Job', {
      requestId,
      uri: logUri,
      contentSize: Buffer.byteLength(content, 'utf8'),
      hasMetadata: !!metadata,
    });

    try {
      const response = await runKnowledgeIngestionJob(
        { content, uri, metadata, requestId },
        logger
      );

      logger.info('Knowledge ingestion job completed', {
        requestId,
        caller: getCurrentCallerId(),
        uri: logUri,
        chunksCreated: response.chunksCreated,
      });

      return response;
    } catch (error) {
      if (error instanceof KnowledgeIngestionConflictError) {
        // A controlled conflict of two concurrent ingests of one uri (GitHub issue #246): return
        // it with its code and details, as direct mode does, so the REST layer answers 409. The error is narrowed
        // here as well as where the runner builds it (idempotent), so a conflict error built with a worker's raw
        // error object reaches the caller with the fixed message and the allow-listed fields only (GitHub issue
        // #480). The code and the versions go in the log line. The logger writes an error's message and stack, so it
        // is given a fresh error with the fixed message, not `error`, whose own message is whatever it was built with.
        const conflict = narrowIngestConflict(error.code, error.details);
        logger.error('Knowledge ingestion job failed', new Error(conflict.message), { requestId, uri: logUri, code: error.code, details: conflict.details });
        return createErrorResponse(conflict.message, {
          ...conflict.details,
          operation: 'ingest',
          error: conflict.message,
        });
      }
      if (error instanceof KnowledgeIngestionRequestRefusedError) {
        // The runner refused a request a Job cannot carry, before it submitted anything (GitHub issues #617, #629): the uri,
        // the content or the metadata over one environment value, or the Job over the annotation limit (a U+0000 was already
        // refused above; the runner's own rule for it stays for any other caller). It is returned in the shape of the check
        // above, so a caller handles one error for both, and REST answers 400. The log line holds the numbers only, never the content or
        // the metadata; it is the only line written for the refusal (the error is not passed to the unexpected-error log,
        // which writes its message and stack). The uri is cut to its first 2,048 characters, and a refusal because the uri is
        // too large holds `uriBytes` and no uri (audit AU-001).
        logger.warn(
          error instanceof KnowledgeIngestionRequestTooLargeError
            ? 'Knowledge ingest rejected: job request too large'
            : 'Knowledge ingest rejected: uri holds U+0000',
          ingestRefusalLogFields(requestId, uri, error.details)
        );
        return createErrorResponse(error.message, { code: error.code, operation: 'ingest', ...error.details });
      }
      if (error instanceof KnowledgeIngestionBusyError) {
        // The server process is already waiting on the most ingest Jobs it allows (GitHub issue #621, OpenSpec change
        // cap-concurrent-ingest-jobs, design D4). The runner refused it before any Job was created or anything stored, and the caller
        // can retry. It is returned in the shape of the refusals above, flat inside `error`, so REST answers 503 with `Retry-After`.
        // It is the one line written for the refusal (the counter logs none, and the error is not passed to the unexpected-error log,
        // which writes its message and stack): the request id and the two numbers, never the uri or the content. It must come before
        // the branch below, which this error extends.
        logger.warn('Knowledge ingest rejected: ingest Job limit reached', {
          requestId,
          maxConcurrent: error.details.maxConcurrent,
          retryAfterSeconds: error.details.retryAfterSeconds,
        });
        return createErrorResponse(error.message, { code: error.code, operation: 'ingest', ...error.details });
      }
      if (error instanceof KnowledgeIngestionJobError) {
        // The runner's or the worker's own message (a Job that reported Failed or timed out, with its pod diagnostics; the
        // worker's result): the caller's to see, as before. The diagnostics hold the pod summary and, when the failed pod
        // printed a failure result, that result bounded to one line and redacted; its log tail is written to the server log
        // by the runner and is never in the message (#400). The log line here is bounded and redacted like any other (#385
        // review CR-001).
        logUnexpectedError(logger, 'Knowledge ingestion job failed', error, { requestId, uri: logUri });
        return createErrorResponse(error.message, {
          operation: 'ingest',
          error: error.message,
        });
      }
      // GitHub issue #385: anything else is plugin or kubectl text (a failed submit, status query or log read, an
      // unparsable result line) or an exception's: logged only. Both places that held it hold a fixed text naming the
      // requestId, so the shape is unchanged.
      logUnexpectedError(logger, 'Knowledge ingestion job failed', error, { requestId, uri: logUri });
      const message = unexpectedErrorMessage('ingesting the document', requestId);
      return createErrorResponse(message, {
        operation: 'ingest',
        error: message,
      });
    }
  }

  // A conflict leaves with the same payload as in job mode: the fixed message and the allow-listed fields (GitHub issue #480).
  return narrowIngestConflictResult(await ingestKnowledgeDocument({ content, uri, metadata }, logger, requestId));
}

/**
 * Default limit for search results
 */
const DEFAULT_SEARCH_LIMIT = 20;

/**
 * Result type for the reusable search function
 */
export interface SearchKnowledgeBaseResult {
  success: boolean;
  chunks: KnowledgeSearchResultItem[];
  totalMatches: number;
  /**
   * Why the search failed: this function's own reason ("Plugin system not available", "Embedding service not available:
   * ..."), or, when `errorFromPlugin` is set, the plugin's own text.
   */
  error?: string;
  /**
   * `error` is the plugin's text (a Qdrant error, an upstream body), which is for the server log, not for a caller (GitHub
   * issue #385): an answer to a caller logs it with logUnexpectedError and says a fixed text naming the requestId instead.
   */
  errorFromPlugin?: true;
}

/**
 * Knowledge base document summary returned by the list helper
 */
export interface KnowledgeDocumentSummary {
  uri: string;
  chunkCount: number;
  totalChunks: number;
  ingestedAt?: string;
  sourceIdentifier?: string;
  metadata: Record<string, unknown>;
}

/**
 * Result type for the reusable document list function
 */
export interface ListKnowledgeDocumentsResult {
  success: boolean;
  documents: KnowledgeDocumentSummary[];
  totalDocuments: number;
  chunksScanned: number;
  limit: number;
  sourceIdentifier?: string;
  /** Why the list failed: this function's own reason, or, when `errorFromPlugin` is set, the plugin's own text. */
  error?: string;
  /** `error` is the plugin's text, for the server log and not for a caller (see SearchKnowledgeBaseResult, issue #385). */
  errorFromPlugin?: true;
}

/**
 * Reusable knowledge base search function.
 * Can be called from MCP tool handler or HTTP endpoints.
 *
 * @param params Search parameters
 * @returns Search results with chunks or error
 */
export async function searchKnowledgeBase(params: {
  query: string;
  limit?: number;
  uriFilter?: string;
  metadataFilter?: KnowledgeFilter;
  /**
   * Whether to rerank the candidate set with the AI provider (PRD #108
   * Milestone 5). Defaults to true so askQueries and manageKnowledge search
   * keep design Decision 1's uniform behaviour. Only resolveIntent's AI
   * tool loop passes false (issue #145 follow-up): it hands every chunk to
   * the model and never reads rerankScore, and once reranking actually
   * succeeded on gpt-5-mini its 7-30s per call, 3-4 calls per resolution,
   * doubled resolve latency (49s -> 124s in CI's audit-trail-e2e).
   */
  rerank?: boolean;
}): Promise<SearchKnowledgeBaseResult> {
  const { query, limit = DEFAULT_SEARCH_LIMIT, uriFilter, metadataFilter, rerank = true } = params;

  // Validate the structured filter (if any) before any plugin-tool call —
  // PRD #108 Milestone 4: an invalid filter must never reach the vector
  // store. Runs even when metadataFilter is undefined so the default
  // retired-exclusion (below) can still apply universally.
  const validatedFilter = validateKnowledgeFilter(metadataFilter ?? {});

  // Check plugin availability
  if (!isPluginInitialized()) {
    return {
      success: false,
      chunks: [],
      totalMatches: 0,
      error: 'Plugin system not available',
    };
  }

  // Check embedding service availability
  const embeddingService = new EmbeddingService();
  if (!embeddingService.isAvailable()) {
    const status = embeddingService.getStatus();
    return {
      success: false,
      chunks: [],
      totalMatches: 0,
      error: `Embedding service not available: ${status.reason}`,
    };
  }

  // Generate embedding for the search query
  const queryEmbedding = await embeddingService.generateEmbedding(query);

  // Build the Qdrant filter: uriFilter (existing) plus the structured OKF
  // metadata filter (PRD #108 Milestone 4) in the same `must` array, plus
  // the default retired-exclusion `must_not` — see design.md Decision 4.
  const { must, mustNot } = buildOkfFilterClauses(validatedFilter);
  if (uriFilter) {
    must.push({ key: 'uri', match: { value: uriFilter } });
  }
  const filter: Record<string, unknown> = { must, must_not: mustNot };

  // Call vector_search plugin tool
  const searchResponse = await invokePluginTool(PLUGIN_NAME, 'vector_search', {
    collection: KNOWLEDGE_COLLECTION,
    embedding: queryEmbedding,
    limit,
    filter,
    scoreThreshold: 0, // Return all results up to limit, let consumer filter by score
  });

  if (!searchResponse.success) {
    const error = searchResponse.error as { message?: string; error?: string } | undefined;
    const errorMessage = error?.message || error?.error || 'Search failed';

    // If collection doesn't exist (Not Found), return empty result (not error)
    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      return {
        success: true,
        chunks: [],
        totalMatches: 0,
      };
    }

    return {
      success: false,
      chunks: [],
      totalMatches: 0,
      error: errorMessage,
      errorFromPlugin: true,
    };
  }

  // Extract results from plugin response
  const searchResult = searchResponse.result as {
    success: boolean;
    data?: Array<{
      id: string;
      score: number;
      payload: Record<string, unknown>;
    }>;
    error?: string;
    message: string;
  };

  if (!searchResult.success) {
    const errorMessage = searchResult.error || searchResult.message;

    // If collection doesn't exist, return empty result (not error)
    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      return {
        success: true,
        chunks: [],
        totalMatches: 0,
      };
    }

    return {
      success: false,
      chunks: [],
      totalMatches: 0,
      error: errorMessage,
      errorFromPlugin: true,
    };
  }

  // Transform results to KnowledgeSearchResultItem format
  const results = searchResult.data || [];
  const chunks: KnowledgeSearchResultItem[] = results.map((result) => ({
    id: result.id,
    content: result.payload.content as string,
    score: result.score,
    matchType: 'semantic' as const, // Dense vector search only (BM25 deferred)
    uri: result.payload.uri as string,
    metadata: (result.payload.metadata as Record<string, unknown>) || {},
    chunkIndex: result.payload.chunkIndex as number,
    totalChunks: result.payload.totalChunks as number,
    extractedPolicies: undefined, // Populated by PRD #357
  }));

  // Rerank the candidate set against the original query (PRD #108
  // Milestone 5, design.md Decision 1) -- after the Qdrant vector_search
  // call, before returning. Only when `limit` is within
  // RERANK_CANDIDATE_CAP (design.md Decision 5): a caller requesting more
  // candidates than the cap gets no AI provider call at all, and keeps the
  // existing vector-similarity order. rerankCandidates() itself already
  // short-circuits (no AI call) for 0-1 candidates, but the length check
  // here also avoids an unnecessary AIProvider instantiation. A caller that
  // passed `rerank: false` skips this block entirely, same as an over-cap
  // limit: no AI call, vector order, no rerankScore on any chunk.
  if (rerank && limit <= RERANK_CANDIDATE_CAP && chunks.length > 1) {
    const { createAIProvider } = await import('../core/ai-provider-factory');
    const aiProvider = createAIProvider();
    const rerankInput: RerankCandidate[] = chunks.map((chunk) => ({
      id: chunk.id,
      content: chunk.content,
    }));

    const scores = await rerankCandidates(query, rerankInput, aiProvider);
    if (scores) {
      // On success, every chunk in this response gets a rerankScore
      // (design.md Decision 3's "fully reranked or not at all" contract --
      // scores is validated to cover the exact candidate ID set).
      for (const chunk of chunks) {
        chunk.rerankScore = scores.get(chunk.id);
      }
      chunks.sort((a, b) => (b.rerankScore as number) - (a.rerankScore as number));
    }
    // On null (failure/timeout/malformed response), leave rerankScore
    // unset on every chunk and keep the original vector-similarity order.
  }

  return {
    success: true,
    chunks,
    totalMatches: chunks.length,
  };
}

const DEFAULT_LIST_LIMIT = 10000;

/**
 * Reusable knowledge base document listing function.
 * Can be called from REST endpoints.
 */
export async function listKnowledgeBaseDocuments(params: {
  limit?: number;
  sourceIdentifier?: string;
}): Promise<ListKnowledgeDocumentsResult> {
  const { limit = DEFAULT_LIST_LIMIT, sourceIdentifier } = params;

  if (!isPluginInitialized()) {
    return {
      success: false,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit,
      sourceIdentifier,
      error: 'Plugin system not available',
    };
  }

  const filter = sourceIdentifier
    ? {
        must: [
          {
            key: 'metadata.sourceIdentifier',
            match: {
              value: sourceIdentifier,
            },
          },
        ],
      }
    : undefined;

  const listResponse = await invokePluginTool(PLUGIN_NAME, 'vector_list', {
    collection: KNOWLEDGE_COLLECTION,
    limit,
    filter,
  });

  if (!listResponse.success) {
    const error = listResponse.error as { message?: string; error?: string } | undefined;
    const errorMessage = error?.message || error?.error || 'List failed';

    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      return {
        success: true,
        documents: [],
        totalDocuments: 0,
        chunksScanned: 0,
        limit,
        sourceIdentifier,
      };
    }

    return {
      success: false,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit,
      sourceIdentifier,
      error: errorMessage,
      errorFromPlugin: true,
    };
  }

  const listResult = listResponse.result as {
    success: boolean;
    data?: Array<{
      id: string;
      payload: Record<string, unknown>;
    }>;
    error?: string;
    message: string;
  };

  if (!listResult.success) {
    const errorMessage = listResult.error || listResult.message;

    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      return {
        success: true,
        documents: [],
        totalDocuments: 0,
        chunksScanned: 0,
        limit,
        sourceIdentifier,
      };
    }

    return {
      success: false,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit,
      sourceIdentifier,
      error: errorMessage,
      errorFromPlugin: true,
    };
  }

  const chunks = listResult.data || [];
  const documentsByUri = new Map<string, KnowledgeDocumentSummary>();

  for (const chunk of chunks) {
    const uri = chunk.payload.uri as string | undefined;
    if (!uri) {
      continue;
    }

    const metadata = (chunk.payload.metadata as Record<string, unknown>) || {};
    const chunkCount = documentsByUri.get(uri)?.chunkCount ?? 0;
    const ingestedAt = chunk.payload.ingestedAt as string | undefined;
    const existing = documentsByUri.get(uri);
    const sourceId = (metadata.sourceIdentifier as string | undefined) || existing?.sourceIdentifier;

    documentsByUri.set(uri, {
      uri,
      chunkCount: chunkCount + 1,
      totalChunks: Math.max(
        existing?.totalChunks ?? 0,
        Number(chunk.payload.totalChunks) || 0
      ),
      ingestedAt: existing?.ingestedAt && ingestedAt
        ? (ingestedAt > existing.ingestedAt ? ingestedAt : existing.ingestedAt)
        : (existing?.ingestedAt || ingestedAt),
      sourceIdentifier: sourceId,
      metadata: existing?.metadata && Object.keys(existing.metadata).length > 0
        ? existing.metadata
        : metadata,
    });
  }

  const documents = Array.from(documentsByUri.values()).sort((left, right) =>
    left.uri.localeCompare(right.uri)
  );

  return {
    success: true,
    documents,
    totalDocuments: documents.length,
    chunksScanned: chunks.length,
    limit,
    sourceIdentifier,
  };
}

/**
 * Handle the search operation (MCP tool handler)
 */
async function handleSearchOperation(
  args: ManageKnowledgeInput,
  logger: Logger,
  requestId: string
): Promise<unknown> {
  const { query, limit = DEFAULT_SEARCH_LIMIT, uriFilter, metadataFilter } = args;

  // Validate required parameters
  if (!query) {
    return createErrorResponse('Missing required parameter: query', {
      operation: 'search',
      hint: 'Provide a natural language search query',
    });
  }

  // Issue #345 (design D5): a caller's query is at most 2,000 characters as received, refused before it is embedded or
  // logged. Here, not in searchKnowledgeBase: the service's own searches call that directly and are not bounded by it.
  if (typeof query === 'string' && query.length > MAX_KNOWLEDGE_QUERY_LENGTH) {
    logger.warn('Knowledge search rejected: query too long', { requestId, queryLength: query.length, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH });
    return createErrorResponse(
      `The query is ${query.length} characters long; at most ${MAX_KNOWLEDGE_QUERY_LENGTH} are accepted. Please shorten it.`,
      { code: 'QUERY_TOO_LONG', operation: 'search', queryLength: query.length, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH }
    );
  }

  logger.info('Starting knowledge base search', {
    requestId,
    queryLength: query.length,
    limit,
    hasUriFilter: !!uriFilter,
    hasMetadataFilter: !!metadataFilter,
  });

  try {
    // Use the reusable search function
    const searchResult = await searchKnowledgeBase({ query, limit, uriFilter, metadataFilter });

    if (!searchResult.success) {
      if (searchResult.errorFromPlugin) {
        // GitHub issue #385: the plugin's text is logged only; `error.error` keeps its place, as a fixed text naming the
        // requestId. A reason of searchKnowledgeBase's own (no plugin, no embeddings) is still answered as it is.
        return unexpectedFailure(
          logger,
          searchResult.error,
          { operation: 'search', message: 'Search failed', logMessage: 'Knowledge base search failed', action: 'searching the knowledge base' },
          { requestId }
        );
      }
      logger.error('Knowledge base search failed', new Error(searchResult.error), { requestId });
      return createErrorResponse('Search failed', {
        operation: 'search',
        error: searchResult.error,
      });
    }

    logger.info('Knowledge base search completed', {
      requestId,
      query: query.substring(0, 50) + (query.length > 50 ? '...' : ''),
      resultsFound: searchResult.chunks.length,
    });

    const response: KnowledgeSearchResponse = {
      success: true,
      operation: 'search',
      chunks: searchResult.chunks,
      totalMatches: searchResult.totalMatches,
      query,
      message:
        searchResult.chunks.length > 0
          ? `Found ${searchResult.chunks.length} matching chunks`
          : 'No matching documents found',
      agentInstructions: searchResult.chunks.length > 0
        ? `Use the chunks as source material to answer the user's question:
1. Extract and combine only the relevant information from the chunks
2. Synthesize a coherent answer that directly addresses the user's query
3. Discard irrelevant text - chunks may contain both relevant and irrelevant content
4. At the end, include a "Sources:" section listing the unique source URIs as clickable markdown links
5. Do NOT show raw chunks, scores, or chunk metadata to the user`
        : undefined,
    };

    return response;
  } catch (error) {
    if (error instanceof KnowledgeFilterValidationError) {
      // The caller's invalid metadataFilter: a validation message, not an exception's text, so it is still returned.
      logger.error('Knowledge base search failed', error, { requestId });
      return createErrorResponse('Search failed', { operation: 'search', error: error.message });
    }
    return unexpectedFailure(logger, error, { operation: 'search', message: 'Search failed', logMessage: 'Knowledge base search failed', action: 'searching the knowledge base' }, { requestId });
  }
}

/**
 * Handle the deleteByUri operation
 */
async function handleDeleteByUriOperation(
  args: ManageKnowledgeInput,
  logger: Logger,
  requestId: string
): Promise<unknown> {
  const { uri } = args;

  // Validate required parameters
  if (!uri) {
    return createErrorResponse('Missing required parameter: uri', {
      operation: 'deleteByUri',
      hint: 'Provide the URI of the document to delete all chunks for',
    });
  }

  // Check plugin availability
  if (!isPluginInitialized()) {
    return createErrorResponse('Plugin system not available', {
      operation: 'deleteByUri',
      hint: 'The agentic-tools plugin must be running for knowledge base operations',
    });
  }

  logger.info('Starting deleteByUri operation', { requestId, uri });

  try {
    const deletedCount = await deleteChunksByUri(uri, logger, requestId);

    logger.info('DeleteByUri operation completed', {
      requestId,
      caller: getCurrentCallerId(),
      uri,
      chunksDeleted: deletedCount,
    });

    const response: DeleteByUriResponse = {
      success: true,
      operation: 'deleteByUri',
      uri,
      chunksDeleted: deletedCount,
      message: deletedCount > 0
        ? `Successfully deleted ${deletedCount} chunks for URI`
        : 'No chunks found for URI',
    };

    return response;
  } catch (error) {
    return unexpectedFailure(
      logger,
      error,
      { operation: 'deleteByUri', message: 'Delete operation failed', logMessage: 'DeleteByUri operation failed', action: "deleting the document's chunks" },
      { requestId, uri }
    );
  }
}

/**
 * Resolve a chunk's version number, treating an absent `version` field as 1
 * (design.md Decision 4 — a point written before Milestone 6 has no version
 * field at all).
 */
function chunkVersion(chunk: { payload: Record<string, unknown> }): number {
  return (chunk.payload.version as number | undefined) ?? 1;
}

/**
 * Resolve a chunk's effective lifecycle state, treating an absent field as
 * "active" (design.md Decision 4).
 */
function chunkLifecycleState(chunk: { payload: Record<string, unknown> }): 'active' | 'retired' {
  return ((chunk.payload.lifecycleState as string | undefined) ?? 'active') === 'retired' ? 'retired' : 'active';
}

/**
 * Shared "plugin must be running" guard for the listVersions/rollback
 * operations (PRD #108 Milestone 6) -- both otherwise repeated this exact
 * check. Returns the error response to return immediately, or `null` when
 * the plugin is available.
 */
function requirePluginInitializedFor(operation: string): ReturnType<typeof createErrorResponse> | null {
  if (isPluginInitialized()) return null;
  return createErrorResponse('Plugin system not available', {
    operation,
    hint: 'The agentic-tools plugin must be running for knowledge base operations',
  });
}

/**
 * Handle the listVersions operation (PRD #108 Milestone 6, design.md
 * Decision 2/4). Groups every existing chunk for `uri` by version number and
 * reports each version's lifecycle state -- "active" if any of that
 * version's chunks are active, "retired" otherwise.
 */
async function handleListVersionsOperation(
  args: ManageKnowledgeInput,
  logger: Logger,
  requestId: string
): Promise<ListVersionsResponse | ReturnType<typeof createErrorResponse>> {
  const { uri } = args;

  if (!uri) {
    return createErrorResponse('Missing required parameter: uri', {
      operation: 'listVersions',
      hint: 'Provide the URI of the document to list versions for',
    });
  }

  const pluginError = requirePluginInitializedFor('listVersions');
  if (pluginError) return pluginError;

  logger.info('Starting listVersions operation', { requestId, uri });

  try {
    const chunks = await queryChunksByUri(uri, logger, requestId);

    // A version is "active" if ANY of its chunks are active -- a
    // partially-retired version (from a failed retirement) still counts as
    // active, since some of its content is still being served. Once a
    // version is marked active, a later-seen retired chunk of the same
    // version must not downgrade it back.
    const versionStates = new Map<number, 'active' | 'retired'>();
    for (const chunk of chunks) {
      const version = chunkVersion(chunk);
      const state = chunkLifecycleState(chunk);
      if (state === 'active') {
        versionStates.set(version, 'active');
      } else if (!versionStates.has(version)) {
        versionStates.set(version, 'retired');
      }
    }

    const versions: KnowledgeVersionInfo[] = [...versionStates.entries()]
      .sort(([a], [b]) => a - b)
      .map(([version, lifecycleState]) => ({ version, lifecycleState }));

    logger.info('ListVersions operation completed', { requestId, uri, versionCount: versions.length });

    return {
      success: true,
      operation: 'listVersions',
      uri,
      versions,
      message:
        versions.length > 0
          ? `Found ${versions.length} version(s) for URI`
          : 'No chunks found for URI',
    };
  } catch (error) {
    if (error instanceof KnowledgeUriReadCappedError) {
      // GitHub issue #264: a capped read would list only some of the versions, so none are listed.
      logger.warn('ListVersions operation refused: the read of the uri reached its limit', { requestId, uri, readLimit: URI_QUERY_LIMIT, reason: error.message });
      return uriReadCappedResponse(error, 'listVersions', 'Its versions cannot all be read, so none are listed.');
    }
    return unexpectedFailure(
      logger,
      error,
      { operation: 'listVersions', message: 'List versions operation failed', logMessage: 'ListVersions operation failed', action: "listing the document's versions" },
      { requestId, uri }
    );
  }
}

/**
 * Handle the rollback operation (PRD #108 Milestone 6, design.md Decision
 * 3). Restores `args.version` as the active version of `uri` without
 * requiring the caller to re-supply document content: the target version's
 * chunks (already stored in Qdrant, vectors and all) are flipped to
 * "active", and whatever was previously active is flipped to "retired" --
 * the same payload-flip mechanism ingestion's cutover uses, just applied to
 * an existing older version instead of a freshly-ingested one.
 *
 * GitHub issue #263 (OpenSpec change make-kb-lifecycle-flips-conditional,
 * design D3): the read and every flip go through the plugin's write guard
 * for the uri, so a flip is refused once another lifecycle operation (a
 * rollback, an ingest cutover, the cutover reconciler) has written the uri
 * since the read. The rollback then reads again and restores the version
 * again from that read, at most MAX_LIFECYCLE_ATTEMPTS times. Against a
 * plugin that cannot guard it fails closed and writes nothing.
 *
 * GitHub issue #278 (OpenSpec change stop-lifecycle-flips-recreating-deleted-
 * chunks, design D3): every flip is a payload-only update that never brings
 * back a chunk deleted after the read. A chunk of the target version found
 * deleted means the version is no longer whole, so the rollback reads again
 * (within the same attempts) and, if the version is gone, answers that it
 * does not exist; a retire of a deleted chunk is nothing to do. Against a
 * plugin without the payload-only update it fails closed and says whether
 * anything was written.
 */
async function handleRollbackOperation(
  args: ManageKnowledgeInput,
  logger: Logger,
  requestId: string
): Promise<RollbackResponse | ReturnType<typeof createErrorResponse>> {
  const { uri, version: targetVersion } = args;

  if (!uri) {
    return createErrorResponse('Missing required parameter: uri', {
      operation: 'rollback',
      hint: 'Provide the URI of the document to roll back',
    });
  }

  if (targetVersion === undefined || targetVersion === null) {
    return createErrorResponse('Missing required parameter: version', {
      operation: 'rollback',
      hint: 'Provide the version number to roll back to',
    });
  }

  const pluginError = requirePluginInitializedFor('rollback');
  if (pluginError) return pluginError;

  logger.info('Starting rollback operation', { requestId, uri, targetVersion });

  const rollbackFailed = (reason: string, error?: Error) => {
    logger.error('Rollback operation failed', error ?? new Error(reason), { requestId, uri, targetVersion });
    return createErrorResponse('Rollback operation failed', { operation: 'rollback', error: reason });
  };

  // Whether any flip of this rollback was written, in any attempt: what a stop can say about it.
  let wrote = false;
  // Whether a chunk of the target was found deleted (GitHub issue #278): from then on the target must be whole.
  let targetChunkDeleted = false;
  const onUpdated = () => {
    wrote = true;
  };
  const partlyApplied = 'The rollback stopped part way and may be partly applied; run it again once the plugin is updated.';

  try {
    for (let attempt = 1; attempt <= MAX_LIFECYCLE_ATTEMPTS; attempt++) {
      const { chunks, guard } = await queryChunksByUriGuarded(uri, logger, requestId);

      const targetChunks = chunks.filter((chunk) => chunkVersion(chunk) === targetVersion);
      if (targetChunks.length === 0) {
        return createErrorResponse(`Version ${targetVersion} does not exist for this URI`, {
          operation: 'rollback',
          uri,
          version: targetVersion,
        });
      }
      // A delete of the uri that is still running (it deletes one point at a time) has removed part of the
      // target: restoring the rest would report a version that is no longer whole as restored.
      if (targetChunkDeleted && !isVersionComplete(targetChunks)) {
        logger.warn('The version being restored lost chunks to a delete of the uri while the rollback ran; stopping', {
          requestId,
          uri,
          targetVersion,
          chunksLeft: targetChunks.length,
        });
        return createErrorResponse(
          `Version ${targetVersion} does not exist whole for this URI any more: chunks of it were deleted while the rollback ran. ` +
            (wrote ? 'The rollback stopped part way and may be partly applied.' : 'Nothing was written.'),
          { operation: 'rollback', uri, version: targetVersion }
        );
      }

      // A plugin older than the server returns no guard token: writing anyway would be the
      // unguarded flip of issue #263, so nothing is written (design D5).
      if (!guard) {
        return rollbackFailed(`${UNGUARDED_PLUGIN_MESSAGE}. ${wrote ? partlyApplied : 'Nothing was written.'}`);
      }

      const activeChunks = chunks.filter(
        (chunk) => chunkLifecycleState(chunk) === 'active' && chunkVersion(chunk) !== targetVersion
      );
      const previousActiveVersion = activeChunks.length > 0 ? chunkVersion(activeChunks[0]) : targetVersion;

      // Activate the target version FIRST, then retire whatever was active --
      // same ordering rationale as ingestion's cutover (design.md Decision 2):
      // never a window with zero active chunks. Both flips use
      // throwOnFailure -- unlike ingestion's post-success retirement, a
      // rollback that only half-completes should surface as a definitive
      // failure, not a silently-accepted "brief window." Both carry the guard
      // of the read above, which each write moves on.
      try {
        await setChunksLifecycleState(targetChunks, 'active', logger, requestId, { throwOnFailure: true, guard, onUpdated });
        if (activeChunks.length > 0) {
          // A chunk deleted after the read is not brought back, and is not a failure: it is not active.
          await setChunksLifecycleState(activeChunks, 'retired', logger, requestId, { throwOnFailure: true, guard, onUpdated });
        }
      } catch (error) {
        if (error instanceof LifecycleWriteConflictError) {
          logger.info('A rollback write was refused: another lifecycle operation wrote the uri after it was read; reading it again', {
            requestId,
            uri,
            targetVersion,
            attempt,
          });
          continue;
        }
        if (error instanceof LifecycleChunkMissingError) {
          targetChunkDeleted = true;
          logger.info('A chunk of the version being restored was deleted after it was read; reading the uri again', {
            requestId,
            uri,
            targetVersion,
            chunkId: error.chunkId,
            attempt,
          });
          continue;
        }
        if (error instanceof LifecyclePayloadUpdateUnsupportedError) {
          return rollbackFailed(`${PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE}. ${wrote ? partlyApplied : 'Nothing was written.'}`, error);
        }
        if (error instanceof LifecycleGuardUnsupportedError) {
          return rollbackFailed(
            `${UNGUARDED_PLUGIN_MESSAGE}. The plugin made a write without the guard, so the rollback stopped and may be partly applied; run it again once the plugin is updated.`,
            error
          );
        }
        throw error;
      }

      logger.info('Rollback operation completed', { requestId, caller: getCurrentCallerId(), uri, activeVersion: targetVersion, previousActiveVersion, attempts: attempt });

      return {
        success: true,
        operation: 'rollback',
        uri,
        activeVersion: targetVersion,
        previousActiveVersion,
        message: `Rolled back to version ${targetVersion}`,
      };
    }

    return rollbackFailed(
      `The uri kept changing: other operations (an ingest, a delete, another rollback or the cutover reconciler) changed it ` +
        `during each of ${MAX_LIFECYCLE_ATTEMPTS} attempts. The rollback may be partly applied; run it again.`
    );
  } catch (error) {
    if (error instanceof KnowledgeUriReadCappedError) {
      // GitHub issue #264: a capped read can miss the target or the active version, so nothing is flipped from it.
      logger.warn('Rollback operation refused: the read of the uri reached its limit', { requestId, uri, targetVersion, readLimit: URI_QUERY_LIMIT, reason: error.message });
      return uriReadCappedResponse(error, 'rollback', wrote ? 'The rollback stopped part way and may be partly applied.' : 'Nothing was written.');
    }
    return unexpectedFailure(
      logger,
      error,
      { operation: 'rollback', message: 'Rollback operation failed', logMessage: 'Rollback operation failed', action: 'rolling back the document' },
      { requestId, uri, targetVersion }
    );
  }
}

async function getKnowledgeBaseChunkCount(
  logger: Logger,
  requestId: string
): Promise<number> {
  const statsResponse = await invokePluginTool(PLUGIN_NAME, 'collection_stats', {
    collection: KNOWLEDGE_COLLECTION,
  });

  if (!statsResponse.success) {
    const error = statsResponse.error as { message?: string; error?: string } | undefined;
    const errorMessage = error?.message || error?.error || 'Failed to get collection stats';
    if (isCollectionNotFoundError(errorMessage)) {
      logger.debug('Knowledge base collection not found while counting chunks', { requestId });
      return 0;
    }
    throw new Error(errorMessage);
  }

  const statsResult = statsResponse.result as {
    success?: boolean;
    data?: { pointsCount?: number };
    error?: string;
    message?: string;
  };

  if (statsResult.success === false) {
    const errorMessage = statsResult.error || statsResult.message || 'Failed to get collection stats';
    if (isCollectionNotFoundError(errorMessage)) {
      logger.debug('Knowledge base collection not found while counting chunks', { requestId });
      return 0;
    }
    throw new Error(errorMessage);
  }

  return statsResult.data?.pointsCount ?? 0;
}

async function handleDeleteAllOperation(
  logger: Logger,
  requestId: string
): Promise<DeleteAllKnowledgeResponse | ReturnType<typeof createErrorResponse>> {
  if (!isPluginInitialized()) {
    return createErrorResponse('Plugin system not available', {
      operation: 'deleteAll',
      hint: 'The agentic-tools plugin must be running for knowledge base operations',
    });
  }

  logger.info('Starting deleteAll knowledge base operation', { requestId });

  try {
    const totalChunks = await getKnowledgeBaseChunkCount(logger, requestId);

    if (totalChunks === 0) {
      logger.info('No knowledge base chunks found to delete', { requestId });
      return {
        success: true,
        operation: 'deleteAll',
        chunksDeleted: 0,
        message: 'No knowledge base chunks found to delete',
      };
    }

    const deleteResponse = await invokePluginTool(PLUGIN_NAME, 'vector_delete_all', {
      collection: KNOWLEDGE_COLLECTION,
    });

    if (!deleteResponse.success) {
      const error = deleteResponse.error as { message?: string; error?: string } | undefined;
      const errorMessage = error?.message || error?.error || 'Delete all failed';
      throw new Error(errorMessage);
    }

    const deleteResult = deleteResponse.result as {
      success?: boolean;
      error?: string;
      message?: string;
    };

    if (deleteResult.success === false) {
      throw new Error(deleteResult.error || deleteResult.message || 'Delete all failed');
    }

    logger.info('DeleteAll knowledge base operation completed', {
      requestId,
      caller: getCurrentCallerId(),
      chunksDeleted: totalChunks,
      method: 'collection recreation',
    });

    return {
      success: true,
      operation: 'deleteAll',
      chunksDeleted: totalChunks,
      message: `Successfully deleted all ${totalChunks} knowledge base chunks`,
      confirmation: 'All knowledge base chunks have been permanently removed from the Vector DB',
      method: 'Efficient collection-wide deletion',
    };
  } catch (error) {
    return unexpectedFailure(
      logger,
      error,
      { operation: 'deleteAll', message: 'Delete all operation failed', logMessage: 'DeleteAll knowledge base operation failed', action: 'deleting all knowledge base chunks' },
      { requestId }
    );
  }
}

/**
 * MCP response format with content array
 */
interface McpToolResponse {
  content: Array<{ type: 'text'; text: string }>;
}

/**
 * Wrap response in MCP content format
 */
function wrapMcpResponse(response: unknown): McpToolResponse {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(response, null, 2),
      },
    ],
  };
}

/**
 * Main tool handler - routes to appropriate operation handler
 */
export async function handleManageKnowledgeTool(
  args: ManageKnowledgeInput,
  _nlpMs: NlpMs | null,
  logger: Logger,
  requestId: string
): Promise<McpToolResponse> {
  logger.info('Processing manageKnowledge tool request', {
    requestId,
    operation: args.operation,
    caller: getCurrentCallerId(),
  });

  // Route to appropriate handler based on operation
  let response: unknown;
  switch (args.operation) {
    case 'ingest':
      response = await handleIngestOperation(args, logger, requestId);
      break;

    case 'search':
      response = await handleSearchOperation(args, logger, requestId);
      break;

    case 'deleteByUri':
      response = await handleDeleteByUriOperation(args, logger, requestId);
      break;

    case 'deleteAll':
      response = await handleDeleteAllOperation(logger, requestId);
      break;

    case 'listVersions':
      response = await handleListVersionsOperation(args, logger, requestId);
      break;

    case 'rollback':
      response = await handleRollbackOperation(args, logger, requestId);
      break;

    default:
      response = createErrorResponse(`Unsupported operation: ${args.operation}`, {
        supportedOperations: ['ingest', 'search', 'deleteByUri', 'deleteAll', 'listVersions', 'rollback'],
        hint: 'Use "ingest" to add documents, "search" for semantic search, "deleteByUri" to remove all chunks for a document, "deleteAll" to clear the entire knowledge base, "listVersions" to see a document\'s version history, or "rollback" to restore a prior version as active',
      });
  }

  // Wrap response in MCP content format
  return wrapMcpResponse(response);
}
