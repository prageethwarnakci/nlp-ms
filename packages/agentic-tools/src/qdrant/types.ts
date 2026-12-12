/**
 * Qdrant-specific types for the agentic-tools plugin
 *
 * Defines types for vector storage operations.
 */

/**
 * Options for storing a document
 */
export interface StoreOptions {
  /** Wait for write to complete (default: true) */
  wait?: boolean;
}

/**
 * Options for vector similarity search
 */
export interface SearchOptions {
  /** Maximum results to return (default: 10) */
  limit?: number;
  /** Minimum score threshold (default: 0.5) */
  scoreThreshold?: number;
  /** Qdrant filter object for exact filtering */
  filter?: Record<string, unknown>;
}

/**
 * Options for filter-based queries
 */
export interface QueryOptions {
  /** Maximum results to return (default: 100) */
  limit?: number;
}

/**
 * A Qdrant point id: a UUID string, or an unsigned integer for a collection with integer ids
 */
export type PointId = string | number;

/**
 * Options for one page of a filter-based query (GitHub issue #266)
 */
export interface QueryPageOptions {
  /** Maximum results to return (default: 100) */
  limit?: number;
  /** The point id to start the page at (inclusive); `null` or absent for the first page */
  offset?: PointId | null;
}

/**
 * One page of a filter-based query
 */
export interface QueryPage {
  /** The matching documents of this page */
  points: VectorDocument[];
  /** The point id the next page starts at, or `null` when there is no next page */
  nextOffset: PointId | null;
}

/**
 * A guarded filter-based query (GitHub issue #263): the matching documents and the key's current token
 */
export interface GuardedQuery {
  /** The matching documents */
  points: VectorDocument[];
  /** The key's current token, to send with a guarded write */
  token: string;
}

/**
 * A guarded write (GitHub issue #263)
 */
export type GuardedStore =
  /** The token was current: the point was stored, and `token` is the key's new token */
  | { stored: true; token: string }
  /** The token was not current: nothing was written */
  | { stored: false };

/**
 * A guarded payload-only update (GitHub issue #278)
 */
export type GuardedUpdate =
  /**
   * The token was current: the update was made, `updated` says whether the point existed (when it
   * did not, nothing was written or created), and `token` is the key's new token
   */
  | { refused: false; updated: boolean; token: string }
  /** The token was not current: nothing was written and Qdrant was not called */
  | { refused: true };

/**
 * Options for listing documents
 */
export interface ListOptions {
  /** Maximum results to return (default: 10000) */
  limit?: number;
  /** Qdrant filter object for filtering */
  filter?: Record<string, unknown>;
}

/**
 * A document stored in the vector database
 */
export interface VectorDocument {
  /** Unique identifier */
  id: string;
  /** Document payload/metadata */
  payload: Record<string, unknown>;
  /** Optional vector embedding */
  vector?: number[];
}

/**
 * A search result from vector similarity search
 */
export interface SearchResult {
  /** Document identifier */
  id: string;
  /** Similarity score (0-1) */
  score: number;
  /** Document payload/metadata */
  payload: Record<string, unknown>;
}

/**
 * Collection statistics
 */
export interface CollectionStats {
  /** Number of points in the collection */
  pointsCount: number;
  /** Vector dimensions */
  vectorSize: number;
  /** Collection status */
  status: string;
  /** Whether the collection exists */
  exists: boolean;
  /** Qdrant URL (PRD #359) */
  url: string;
}

/**
 * Options for initializing a collection
 */
export interface InitializeCollectionOptions {
  /** Vector dimensions */
  vectorSize: number;
  /** Create text index on searchText field (default: true) */
  createTextIndex?: boolean;
}

/**
 * Options for keyword-based search
 */
export interface KeywordSearchOptions {
  /** Maximum results to return (default: 10) */
  limit?: number;
  /** Qdrant filter object for additional filtering */
  filter?: Record<string, unknown>;
}
