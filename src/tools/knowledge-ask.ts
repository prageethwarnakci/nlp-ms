/**
 * Knowledge Ask Tool
 *
 * Ask a natural-language question and receive an AI-synthesized answer from
 * the knowledge base, using an agentic tool-loop that can search multiple
 * times with different phrasings for a comprehensive answer.
 *
 * Extracted from rest-api.ts's handleKnowledgeAsk (PRD #356) as a
 * behavior-preserving move, following the same pure-handler pattern as
 * intent-resolution.ts/dispatch-intent.ts, so the same logic can be reached
 * from both REST (POST /api/v1/nlp/queries) and MCP (askQueries tool) —
 * see .taskmaster/docs/knowledge-ask-mcp-prd.txt. MCP tool name renamed
 * from "knowledgeAsk" to "askQueries" (2026-07-22) to match the REST
 * endpoint's "queries" naming; internal identifiers (file name, function
 * names) were intentionally left as-is — only the externally-visible MCP
 * tool name changed.
 */

import { z } from 'zod';
import type { Logger } from '../core/error-handling';
import type { NlpMs } from '../core/index';
import { loadPrompt } from '../core/shared-prompt-loader';
import { searchKnowledgeBase, type SearchKnowledgeBaseResult } from './manage-knowledge';
import { isPluginInitialized } from '../core/plugin-registry';
import type { AITool, ToolExecutor } from '../core/ai-provider.interface';
import { toolLoopWithRetry } from '../core/tool-loop-retry';
import { logUnexpectedError, unexpectedErrorMessage } from '../core/unexpected-error';
import { MAX_KNOWLEDGE_QUERY_LENGTH } from '../interfaces/request-limits';
import {
  KnowledgeFilterSchema,
  KnowledgeFilterValidationError,
  validateKnowledgeFilter,
  type KnowledgeFilter,
} from './knowledge-filter';

// ── Tool Metadata ────────────────────────────────────────────────────────────

export const KNOWLEDGE_ASK_TOOL_NAME = 'askQueries';
export const KNOWLEDGE_ASK_TOOL_DESCRIPTION =
  'Ask a question and receive an AI-synthesized answer from the intent domain knowledge base. ' +
  'Uses an agentic approach that can search multiple times with different phrasings for comprehensive answers.';

// Plain ZodRawShape — matches how the MCP/REST tool registry consumes
// inputSchema (see registerTool in src/interfaces/mcp.ts).
export const KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA = {
  query: z.string().describe('The question to ask the intent domain knowledge base'),
  limit: z.number().optional().describe('Maximum chunks to retrieve per search (default: 20)'),
  uriFilter: z.string().optional().describe('Optional: filter search to a specific document URI'),
  metadataFilter: KnowledgeFilterSchema.optional().describe(
    'Optional: structured OKF metadata filter (domain/scope/service/trustLevel/lifecycleState exact-or-set match, constraints.* numeric range) — PRD #108 Milestone 4. Carries no trust-level authorization guarantee.'
  ),
};

export interface KnowledgeAskInput {
  query: string;
  limit?: number;
  uriFilter?: string;
  metadataFilter?: KnowledgeFilter;
}

export interface KnowledgeAskSource {
  uri: string;
  title?: string;
}

export interface KnowledgeAskChunk {
  content: string;
  uri: string;
  score: number;
  chunkIndex: number;
}

export interface KnowledgeAskResult {
  success: boolean;
  answer?: string;
  sources?: KnowledgeAskSource[];
  chunks?: KnowledgeAskChunk[];
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// MCP structured-output schema (ToolSchema.outputSchema) mirroring
// KnowledgeAskResult exactly. `error.details` stays z.unknown() — it's
// genuinely dynamic (see SYNTHESIS_ERROR in handleKnowledgeAskTool).
// Once outputSchema is registered, the SDK requires structuredContent
// on every result (success AND error) and validates it against this
// schema via safeParseAsync (see mcp-structured-output-prd.txt).
export const KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA = {
  success: z.boolean(),
  answer: z.string().optional(),
  sources: z.array(z.object({ uri: z.string(), title: z.string().optional() })).optional(),
  chunks: z.array(z.object({
    content: z.string(),
    uri: z.string(),
    score: z.number(),
    chunkIndex: z.number(),
  })).optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }).optional(),
};

// ── Tool Handler ─────────────────────────────────────────────────────────────

export async function handleKnowledgeAskTool(
  input: KnowledgeAskInput,
  nlpMs: NlpMs | null,
  logger: Logger,
  requestId: string
): Promise<KnowledgeAskResult> {
  const { query, limit = 20, uriFilter, metadataFilter } = input ?? {};

  // Validate limit parameter (must be positive integer) — checked before
  // query, matching the original REST handler's order exactly.
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    return {
      success: false,
      error: { code: 'INVALID_PARAMETER', message: 'The "limit" parameter must be a positive integer' },
    };
  }

  // Validate required query parameter
  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    return {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'Missing or empty required parameter: query' },
    };
  }

  // Issue #345 (design D5): a caller's query is at most 2,000 characters as received, refused before it is logged, sent
  // to the AI or embedded. The AI's own sub-queries below call searchKnowledgeBase directly and are not bounded by it.
  if (query.length > MAX_KNOWLEDGE_QUERY_LENGTH) {
    logger.warn('Knowledge ask rejected: query too long', { requestId, queryLength: query.length, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH });
    return {
      success: false,
      error: {
        code: 'QUERY_TOO_LONG',
        message: `The query is ${query.length} characters long; at most ${MAX_KNOWLEDGE_QUERY_LENGTH} are accepted. Please shorten it.`,
        details: { queryLength: query.length, maxLength: MAX_KNOWLEDGE_QUERY_LENGTH },
      },
    };
  }

  // Validate the structured metadata filter (PRD #108 Milestone 4), before
  // any AI/search call is made — this is the actual REST+MCP shared
  // validation boundary (the REST route's KnowledgeAskBodySchema is
  // documentation-only, never applied at request time).
  try {
    validateKnowledgeFilter(metadataFilter ?? {});
  } catch (error) {
    if (error instanceof KnowledgeFilterValidationError) {
      return { success: false, error: { code: 'INVALID_FILTER', message: error.message } };
    }
    throw error;
  }

  logger.info('Processing knowledge ask request', {
    requestId,
    queryLength: query.length,
    limit,
    hasUriFilter: !!uriFilter,
  });

  // Check plugin availability (needed for search)
  if (!isPluginInitialized()) {
    return {
      success: false,
      error: { code: 'PLUGIN_UNAVAILABLE', message: 'Plugin system not initialized' },
    };
  }

  // Check AI provider availability
  if (!nlpMs?.ai || !nlpMs.ai.isInitialized()) {
    return {
      success: false,
      error: { code: 'AI_NOT_CONFIGURED', message: 'AI provider not configured. Set ANTHROPIC_API_KEY or another provider API key.' },
    };
  }

  try {
    // Define the search tool for the AI
    const searchTool: AITool = {
      name: 'search_knowledge_base',
      description:
        'Search the knowledge base for relevant information. Returns chunks of text from documents that match the query semantically.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query - can be a question or keywords',
          },
        },
        required: ['query'],
      },
    };

    // Collect all chunks from search results across iterations
    const allChunks: KnowledgeAskChunk[] = [];

    // Tool executor that calls searchKnowledgeBase
    const toolExecutor: ToolExecutor = async (toolName: string, toolInput: unknown): Promise<unknown> => {
      if (toolName !== 'search_knowledge_base') {
        return { success: false, error: `Unknown tool: ${toolName}` };
      }

      const searchInput = toolInput as { query: string };
      const result: SearchKnowledgeBaseResult = await searchKnowledgeBase({
        query: searchInput.query,
        limit,
        uriFilter,
        metadataFilter,
      });

      if (!result.success) {
        if (result.errorFromPlugin) {
          // GitHub issue #385: the AI is not handed the plugin's text, which it could repeat in its answer; it is logged.
          logUnexpectedError(logger, 'Knowledge ask search failed', result.error, { requestId });
          return { success: false, error: unexpectedErrorMessage('searching the knowledge base', requestId), message: 'Search failed' };
        }
        return { success: false, error: result.error, message: 'Search failed' };
      }

      // Collect chunks for the response (avoid duplicates by uri+chunkIndex)
      for (const chunk of result.chunks) {
        if (!allChunks.some((c) => c.uri === chunk.uri && c.chunkIndex === chunk.chunkIndex)) {
          allChunks.push({ content: chunk.content, uri: chunk.uri, score: chunk.score, chunkIndex: chunk.chunkIndex });
        }
      }

      if (result.chunks.length === 0) {
        return { success: true, message: 'No matching documents found in the knowledge base.', chunks: [] };
      }

      return {
        success: true,
        message: `Found ${result.chunks.length} relevant chunks.`,
        chunks: result.chunks.map((c) => ({ content: c.content, uri: c.uri, score: c.score })),
      };
    };

    // Load system prompt
    const systemPrompt = loadPrompt('knowledge-ask');

    logger.info('Starting knowledge ask tool loop', { requestId });

    // Retries on a transient failure (2026-09-14): confirmed live the same
    // "403 Forbidden" transient-upstream symptom already fixed for
    // resolveIntent's own toolLoop call (PR #131) also hits this call site
    // (CI run 34761349296, base-group-1: "ai answer synthesis failed
    // (error during investigation: forbidden)") -- same shared helper.
    const result = await toolLoopWithRetry(nlpMs, {
      systemPrompt,
      userMessage: query,
      tools: [searchTool],
      toolExecutor,
      maxIterations: 5,
      operation: 'knowledge-ask',
      evaluationContext: { user_intent: query },
    }, logger, requestId);

    logger.info('Knowledge ask tool loop completed', {
      requestId,
      iterations: result.iterations,
      chunksCollected: allChunks.length,
      toolCallsCount: result.toolCallsExecuted.length,
    });

    // Deduplicate sources from collected chunks
    const sourceMap = new Map<string, KnowledgeAskSource>();
    for (const chunk of allChunks) {
      if (!sourceMap.has(chunk.uri)) {
        sourceMap.set(chunk.uri, { uri: chunk.uri });
      }
    }
    const sources = Array.from(sourceMap.values());

    // vercel-provider.ts's toolLoop catches its own internal errors (e.g. an
    // AI SDK APICallError from a live 403/429) rather than letting the
    // promise reject — it returns a *resolved* AgenticResult with
    // status:'failed' and finalMessage "Error during investigation:
    // <message>" instead (only completion path that ever sets
    // status:'failed'). The search itself already succeeded independently
    // of this — degrade gracefully by still returning the collected chunks/
    // sources, with `answer` reflecting the real synthesis failure instead
    // of silently passing the raw error string through as if it were a
    // genuine answer. GitHub issue #385: the provider's text in finalMessage
    // is logged only; the answer names the requestId in its place.
    if (result.status === 'failed') {
      logUnexpectedError(logger, 'Knowledge ask AI synthesis failed — returning search chunks without a synthesized answer', result.finalMessage, { requestId });
      return {
        success: true,
        answer: `AI answer synthesis failed (${unexpectedErrorMessage('synthesizing the answer', requestId)}). Returning matched knowledge base chunks below.`,
        sources,
        chunks: allChunks,
      };
    }

    return {
      success: true,
      answer: result.finalMessage,
      sources,
      chunks: allChunks,
    };
  } catch (error) {
    // Issue #375: the exception's text is logged only. `details.error` (which the REST adapter forwards as is) keeps its
    // place, as a fixed text naming the requestId, so the caller can name the failure without seeing it.
    logUnexpectedError(logger, 'Knowledge ask request failed', error, { requestId });
    return {
      success: false,
      error: {
        code: 'SYNTHESIS_ERROR',
        message: 'Failed to process knowledge ask request',
        details: { error: unexpectedErrorMessage('answering the question', requestId) },
      },
    };
  }
}
