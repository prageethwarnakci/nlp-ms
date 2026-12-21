/**
 * Knowledge Base Type Definitions
 *
 * Types for the knowledge base system including chunks, ingestion requests/responses,
 * and search results.
 *
 * PRD #356: Knowledge Base System
 */

/**
 * Knowledge Chunk - stored in Qdrant "knowledge-base" collection
 *
 * Each chunk represents a portion of a source document with its embedding.
 * Chunks are identified by a deterministic UUID v5 based on URI + chunk index.
 */
export interface KnowledgeChunk {
  /** Deterministic UUID v5 from uri#chunkIndex */
  id: string;

  /** Chunk text content */
  content: string;

  /** Full URL identifying the source document (e.g., 'https://github.com/org/repo/blob/main/docs/guide.md') */
  uri: string;

  /** Optional source-specific metadata */
  metadata: Record<string, unknown>;

  /** SHA-256 hash of content for change detection */
  checksum: string;

  /** ISO 8601 timestamp when chunk was ingested */
  ingestedAt: string;

  /** Zero-based index of this chunk within the source document */
  chunkIndex: number;

  /** Total number of chunks from the source document */
  totalChunks: number;

  /** IDs of policies extracted from this chunk (populated by PRD #357) */
  extractedPolicyIds?: string[];
}

/**
 * Result from the plugin's knowledge_chunk tool
 */
export interface PluginChunkResult {
  id: string;
  content: string;
  checksum: string;
  chunkIndex: number;
  totalChunks: number;
}

/**
 * Response from the plugin's knowledge_chunk tool
 */
export interface PluginChunkResponse {
  success: boolean;
  data?: {
    chunks: PluginChunkResult[];
    totalChunks: number;
    uri: string;
  };
  error?: string;
  message: string;
}

/**
 * Ingest operation response
 */
export interface IngestResponse {
  success: boolean;
  operation: 'ingest';
  chunksCreated: number;
  chunkIds: string[];
  uri: string;
  message: string;
  /**
   * Present, `true`, only when nothing was written because the active version already holds this
   * document (GitHub issue #264, OpenSpec change skip-unchanged-kb-ingest-and-fail-at-cap, design D1),
   * or, when no version is active, the retired highest version holds it (GitHub issue #346).
   */
  unchanged?: true;
  /** With `unchanged`: the active version that holds the document. */
  activeVersion?: number;
  /**
   * With `unchanged`, in place of `activeVersion` when no version of the uri is active: the retired
   * version that holds the document, one whose frontmatter declares it retired (GitHub issue #346,
   * OpenSpec change skip-unchanged-pre-retired-kb-ingest, design D3).
   */
  retiredVersion?: number;
}

/**
 * Search result for a single chunk
 */
export interface KnowledgeSearchResultItem {
  id: string;
  content: string;
  score: number;
  matchType: 'semantic' | 'keyword' | 'hybrid';
  uri: string;
  metadata: Record<string, unknown>;
  chunkIndex: number;
  totalChunks: number;
  /** Policies extracted from this chunk (populated by PRD #357) */
  extractedPolicies?: Array<{
    id: string;
    description: string;
  }>;
  /**
   * LLM-assigned relevance score in `[0, 1]` from PRD #108 Milestone 5
   * reranking (see openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking).
   * Present (and the chunk list sorted descending by it) only when
   * reranking actually ran and succeeded for this response; omitted
   * entirely -- never a copy of `score` -- when reranking failed, timed
   * out, or was skipped because `limit` exceeded `RERANK_CANDIDATE_CAP`.
   */
  rerankScore?: number;
}

/**
 * Search operation response
 */
export interface KnowledgeSearchResponse {
  success: boolean;
  operation: 'search';
  chunks: KnowledgeSearchResultItem[];
  totalMatches: number;
  query: string;
  message: string;
  /** Instructions for how the AI agent should present results to the user */
  agentInstructions?: string;
}

/**
 * DeleteByUri operation response
 */
export interface DeleteByUriResponse {
  success: boolean;
  operation: 'deleteByUri';
  uri: string;
  chunksDeleted: number;
  message: string;
}

/**
 * DeleteAll operation response
 */
export interface DeleteAllKnowledgeResponse {
  success: boolean;
  operation: 'deleteAll';
  chunksDeleted: number;
  message: string;
  confirmation?: string;
  method?: string;
}

/**
 * One version of a document, as returned by the listVersions operation
 * (PRD #108 Milestone 6). `lifecycleState` is "active" if any chunk of this
 * version is currently active, "retired" otherwise -- normally exactly one
 * version is active at a time, but a version can transiently show as
 * "active" alongside a newer one during the brief cutover window design.md
 * accepts as a risk, not a bug.
 */
export interface KnowledgeVersionInfo {
  version: number;
  lifecycleState: 'active' | 'retired';
}

/**
 * ListVersions operation response
 */
export interface ListVersionsResponse {
  success: boolean;
  operation: 'listVersions';
  uri: string;
  versions: KnowledgeVersionInfo[];
  message: string;
}

/**
 * Rollback operation response
 */
export interface RollbackResponse {
  success: boolean;
  operation: 'rollback';
  uri: string;
  activeVersion: number;
  previousActiveVersion: number;
  message: string;
}

/**
 * Union type for all manageKnowledge operation responses
 */
export type ManageKnowledgeResponse =
  | IngestResponse
  | KnowledgeSearchResponse
  | DeleteByUriResponse
  | DeleteAllKnowledgeResponse
  | ListVersionsResponse
  | RollbackResponse;
