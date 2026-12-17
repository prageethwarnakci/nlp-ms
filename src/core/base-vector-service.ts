/**
 * Base Vector Service
 *
 * Generic vector operations that can be extended for different data types
 * (patterns, capabilities, dependencies, etc.)
 *
 * PRD #359: Now calls plugin directly instead of going through VectorDBService.
 */

import { EmbeddingService } from './embedding-service';
import { ConsoleLogger } from './error-handling';
import { invokePluginTool, isPluginInitialized } from './plugin-registry';
import { safeErrorText } from './safe-error-text';
import { boundedErrorClass, MAX_LOGGED_ERROR_NAME_LENGTH } from './unexpected-error';

const PLUGIN_NAME = 'agentic-tools';

const logger = new ConsoleLogger('BaseVectorService');

/** The same logged health-check diagnostic is logged at most once per window. */
const HEALTH_WARN_WINDOW_MS = 60_000;

/** The de-duplication table holds at most this many diagnostics. */
const HEALTH_WARN_MAX_ENTRIES = 100;

/** error.code, error.cause.code, error.cause.cause.code: no deeper. */
const MAX_ERROR_CODE_DEPTH = 3;

/**
 * De-duplication state for the health-check WARN, keyed by the diagnostic that
 * is logged (collection, error name, error code and sanitised message). It is
 * module-level because the version tool builds a new service per request.
 * Insertion order is the eviction order: the oldest key is dropped when full.
 */
const healthWarnState = new Map<
  string,
  { lastLoggedAt: number; suppressed: number }
>();

/**
 * Clears the health-check WARN de-duplication state.
 * @internal Test-only: lets each case start from a clean slate.
 */
export function resetHealthCheckWarnDedupe(): void {
  healthWarnState.clear();
}

/**
 * The first string `code` on the error or its cause chain, at most
 * MAX_ERROR_CODE_DEPTH levels deep (Node and undici put codes such as
 * ECONNRESET and UND_ERR_SOCKET there). The depth bound also ends a cyclic
 * cause chain.
 */
function errorCodeOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_CODE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    // `code` and `cause` are read one at a time: a revoked proxy, or a getter that throws, ends the walk with what was
    // found before it instead of throwing out of the diagnostic (issue #534).
    try {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string') {
        return code;
      }
      current = (current as { cause?: unknown }).cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Logs why a health check failed, at most once per window per distinct logged
 * diagnostic; repeats are counted and reported with the next line. A clock that
 * steps backwards (negative elapsed time) is outside the window: the failure
 * logs again at once and the window restarts from the new time.
 */
function logHealthCheckFailure(collection: string, error: unknown): void {
  // error.name is writable (and `instanceof` throws on a revoked proxy): the logged name, and so the dedup key built
  // from it, is the bounded, redacted one (issue #520). Two names equal after that are one logged diagnostic.
  const errorName = boundedErrorClass(error);
  // The code is as hostile as the name and the text (a wrapper can put a message in `code`): bounded, on one line and
  // redacted in the line and in the dedup key (issue #534). safeErrorText never throws.
  const rawCode = errorCodeOf(error);
  const errorCode = rawCode === undefined ? undefined : safeErrorText(rawCode, MAX_LOGGED_ERROR_NAME_LENGTH);
  const message = safeErrorText(error);
  const key = [collection, errorName, errorCode ?? '', message].join('\u0000');
  const now = Date.now();

  const previous = healthWarnState.get(key);
  if (previous) {
    const elapsed = now - previous.lastLoggedAt;
    if (elapsed >= 0 && elapsed < HEALTH_WARN_WINDOW_MS) {
      previous.suppressed += 1;
      return;
    }
  }

  const suppressed = previous?.suppressed ?? 0;
  healthWarnState.delete(key);
  if (healthWarnState.size >= HEALTH_WARN_MAX_ENTRIES) {
    const oldest = healthWarnState.keys().next().value;
    if (oldest !== undefined) {
      healthWarnState.delete(oldest);
    }
  }
  healthWarnState.set(key, { lastLoggedAt: now, suppressed: 0 });

  logger.warn('Vector DB health check failed', {
    collection,
    errorName,
    ...(errorCode !== undefined ? { errorCode } : {}),
    message,
    ...(suppressed > 0 ? { suppressed } : {}),
  });
}

export interface BaseSearchOptions {
  limit?: number;
  scoreThreshold?: number;
  keywordWeight?: number; // Weight for keyword vs semantic search
  filter?: Record<string, unknown>; // Qdrant filter object for exact filtering
}

export interface BaseSearchResult<T> {
  data: T;
  score: number;
  matchType: 'keyword' | 'semantic' | 'hybrid';
}

export interface SearchMode {
  semantic: boolean;
  provider?: string;
  reason?: string;
}

/**
 * Document stored in vector database
 */
export interface VectorDocument {
  id: string;
  payload: Record<string, unknown>;
  vector?: number[];
}

/**
 * Search result from vector similarity search
 */
interface SearchResult {
  id: string;
  score: number;
  payload: Record<string, unknown>;
}

/**
 * Collection statistics from plugin
 */
interface CollectionStats {
  pointsCount: number;
  vectorSize: number;
  status: string;
  exists: boolean;
  url: string;
}

/**
 * Abstract base class for vector-based data services
 */
export abstract class BaseVectorService<T> {
  protected embeddingService: EmbeddingService;
  protected collectionName: string;

  constructor(collectionName: string, embeddingService?: EmbeddingService) {
    this.collectionName = collectionName;
    this.embeddingService = embeddingService || new EmbeddingService();
  }

  /**
   * Invoke a plugin tool and extract the result
   * @throws Error if plugin returns an error response
   */
  private async invokePlugin<R>(
    tool: string,
    args: Record<string, unknown>
  ): Promise<R> {
    const response = await invokePluginTool(PLUGIN_NAME, tool, args);

    if (!response.success) {
      const error = response.error as { message?: string } | string | undefined;
      const message =
        typeof error === 'object' && error?.message
          ? error.message
          : String(error || `Plugin tool ${tool} failed`);
      throw new Error(message);
    }

    // Plugin tools return ToolResult: { success, data, message, error? }
    // We need to extract the data field, and check for tool-level errors
    const toolResult = response.result as
      | { success?: boolean; data?: R; error?: string; message?: string }
      | null
      | undefined;

    // Handle missing or malformed result
    if (!toolResult || typeof toolResult !== 'object') {
      throw new Error(`Plugin tool ${tool} returned invalid result`);
    }

    // Check for tool-level errors (use strict equality to handle undefined gracefully)
    if (toolResult.success === false) {
      throw new Error(
        toolResult.error || toolResult.message || `Plugin tool ${tool} failed`
      );
    }

    return toolResult.data as R;
  }

  /**
   * Initialize the collection
   */
  async initialize(): Promise<void> {
    // Use embedding dimensions if available, otherwise default to 1536 (OpenAI default)
    const dimensions = this.embeddingService.isAvailable()
      ? this.embeddingService.getDimensions()
      : 1536;

    await this.invokePlugin<void>('collection_initialize', {
      collection: this.collectionName,
      vectorSize: dimensions,
      createTextIndex: true,
    });
  }

  /**
   * Check if collection exists without creating it
   */
  async collectionExists(): Promise<boolean> {
    try {
      const stats = await this.invokePlugin<CollectionStats>(
        'collection_stats',
        {
          collection: this.collectionName,
        }
      );
      return stats.exists;
    } catch {
      return false;
    }
  }

  /**
   * Health check for Vector DB connection
   */
  async healthCheck(): Promise<boolean> {
    if (!isPluginInitialized()) {
      return false;
    }

    try {
      await this.invokePlugin<CollectionStats>('collection_stats', {
        collection: this.collectionName,
      });
      return true;
    } catch (error) {
      try {
        logHealthCheckFailure(this.collectionName, error);
      } catch {
        // A diagnostic must never change the health result.
      }
      return false;
    }
  }

  /**
   * Store data in Vector DB with semantic embedding
   */
  async storeData(data: T): Promise<void> {
    const searchText = this.createSearchText(data);
    const id = this.extractId(data);

    // Generate embedding - required for vector storage
    let embedding: number[];
    if (this.embeddingService.isAvailable()) {
      try {
        embedding = await this.embeddingService.generateEmbedding(searchText);
      } catch (error) {
        // Fail immediately with clear error about embedding generation
        throw new Error(
          `Embedding generation failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    } else {
      // Embedding service not available - fail with clear error
      throw new Error(
        'Embedding service not available - cannot store data in vector collection'
      );
    }

    await this.invokePlugin<void>('vector_store', {
      collection: this.collectionName,
      id,
      embedding,
      payload: {
        ...this.createPayload(data),
        searchText: searchText,
        hasEmbedding: true,
      },
    });
  }

  /**
   * Search for data using hybrid semantic + keyword matching
   */
  async searchData(
    query: string,
    options: BaseSearchOptions = {}
  ): Promise<BaseSearchResult<T>[]> {
    // Fail immediately if embedding service not available - no graceful fallback
    if (!this.embeddingService.isAvailable()) {
      throw new Error(
        'Embedding service not available - cannot perform semantic search'
      );
    }

    // Extract keywords for keyword search
    const queryKeywords = this.extractKeywords(query);

    if (queryKeywords.length === 0) {
      return [];
    }

    const limit = options.limit || 10;
    const scoreThreshold = options.scoreThreshold || 0.01;

    // Perform hybrid search (semantic + keyword)
    try {
      return await this.hybridSearch(query, queryKeywords, {
        limit,
        scoreThreshold,
        filter: options.filter,
      });
    } catch (error) {
      // Fail immediately - no fallback to keyword-only search
      throw new Error(
        `Semantic search failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Get data by ID
   */
  async getData(id: string): Promise<T | null> {
    const document = await this.invokePlugin<VectorDocument | null>(
      'vector_get',
      {
        collection: this.collectionName,
        id,
      }
    );

    if (!document) {
      return null;
    }
    const data = this.payloadToData(document.payload);
    // Set the ID from the document
    (data as T & { id: string }).id = document.id;
    return data;
  }

  /**
   * Delete data by ID
   */
  async deleteData(id: string): Promise<void> {
    await this.invokePlugin<void>('vector_delete', {
      collection: this.collectionName,
      id,
    });
  }

  /**
   * Delete all data (preserves collection structure)
   */
  async deleteAllData(): Promise<void> {
    await this.invokePlugin<void>('vector_delete_all', {
      collection: this.collectionName,
    });
  }

  /**
   * Query data with Qdrant filter (no semantic search)
   * @param filter - Qdrant filter object constructed by AI
   * @param limit - Maximum results to return
   */
  async queryWithFilter(
    filter: Record<string, unknown>,
    limit: number = 100
  ): Promise<T[]> {
    const documents = await this.invokePlugin<VectorDocument[]>(
      'vector_query',
      {
        collection: this.collectionName,
        filter,
        limit,
      }
    );

    return documents.map(doc => {
      const data = this.payloadToData(doc.payload);
      (data as T & { id: string }).id = doc.id;
      return data;
    });
  }

  /**
   * Get all data (limited)
   */
  async getAllData(limit?: number): Promise<T[]> {
    const documents = await this.invokePlugin<VectorDocument[]>('vector_list', {
      collection: this.collectionName,
      limit: limit ?? 10000,
    });

    return documents.map(doc => {
      const data = this.payloadToData(doc.payload);
      (data as T & { id: string }).id = doc.id;
      return data;
    });
  }

  /**
   * Get total count of data items
   */
  async getDataCount(): Promise<number> {
    try {
      const stats = await this.invokePlugin<CollectionStats>(
        'collection_stats',
        {
          collection: this.collectionName,
        }
      );
      return stats.pointsCount || 0;
    } catch {
      // Fallback: get all and count
      const data = await this.getAllData();
      return data.length;
    }
  }

  /**
   * Get current search mode (semantic vs keyword-only)
   */
  getSearchMode(): SearchMode {
    const status = this.embeddingService.getStatus();
    return {
      semantic: status.available,
      provider: status.provider || undefined,
      reason:
        status.reason ||
        (status.available ? 'Embedding service available' : undefined),
    };
  }

  // Abstract methods that must be implemented by subclasses
  protected abstract createSearchText(data: T): string;
  protected abstract extractId(data: T): string;
  protected abstract createPayload(data: T): Record<string, unknown>;
  protected abstract payloadToData(payload: Record<string, unknown>): T;

  // Virtual methods that can be overridden by subclasses
  protected extractKeywords(query: string): string[] {
    return query
      .toLowerCase()
      .split(/\s+/)
      .filter(word => word.length > 2);
  }

  /**
   * Hybrid search combining semantic and keyword matching
   */
  private async hybridSearch(
    query: string,
    queryKeywords: string[],
    options: {
      limit: number;
      scoreThreshold: number;
      filter?: Record<string, unknown>;
    }
  ): Promise<BaseSearchResult<T>[]> {
    // Generate query embedding - required for semantic search
    const queryEmbedding = await this.embeddingService.generateEmbedding(query);
    if (!queryEmbedding) {
      throw new Error('Failed to generate query embedding for semantic search');
    }

    // Semantic search using vector similarity
    const semanticResults = await this.invokePlugin<SearchResult[]>(
      'vector_search',
      {
        collection: this.collectionName,
        embedding: queryEmbedding,
        limit: options.limit * 2, // Get more candidates for hybrid ranking
        scoreThreshold: 0.1, // Very permissive threshold for single-word queries
        filter: options.filter,
      }
    );

    // Keyword search
    const keywordResults = await this.invokePlugin<SearchResult[]>(
      'vector_search_keywords',
      {
        collection: this.collectionName,
        keywords: queryKeywords,
        limit: options.limit * 2,
        filter: options.filter,
      }
    );

    // Combine and rank results
    return this.combineHybridResults(
      semanticResults,
      keywordResults,
      queryKeywords,
      options
    );
  }

  /**
   * Combine semantic and keyword results with hybrid ranking
   * Keyword matches are prioritized for exact term matches
   */
  private combineHybridResults(
    semanticResults: SearchResult[],
    keywordResults: SearchResult[],
    queryKeywords: string[],
    options: { limit: number; scoreThreshold: number }
  ): BaseSearchResult<T>[] {
    const combinedResults = new Map<string, BaseSearchResult<T>>();

    // Add semantic results with weighted score
    for (const result of semanticResults) {
      const data = this.payloadToData(result.payload);
      (data as T & { id: string }).id = result.id;
      combinedResults.set(result.id, {
        data,
        score: result.score * 0.5, // Semantic gets 50% weight
        matchType: 'semantic',
      });
    }

    // Add or boost keyword results
    for (const result of keywordResults) {
      const existing = combinedResults.get(result.id);
      if (existing) {
        // Hybrid match: ADD keyword score to semantic score (capped at 1.0)
        // This ensures exact keyword matches rank higher
        existing.score = Math.min(1.0, existing.score + result.score * 0.5);
        existing.matchType = 'hybrid';
      } else {
        const data = this.payloadToData(result.payload);
        (data as T & { id: string }).id = result.id;
        combinedResults.set(result.id, {
          data,
          score: result.score * 0.5, // Keyword-only gets 50% weight
          matchType: 'keyword',
        });
      }
    }

    // Sort by score and apply limits
    return Array.from(combinedResults.values())
      .filter(result => result.score >= options.scoreThreshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit);
  }
}
