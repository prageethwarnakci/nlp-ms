/**
 * Qdrant Operations
 *
 * Shared internal functions for Qdrant vector database operations.
 * These are NOT exposed as tools directly - domain tools call these functions.
 */

import { getQdrantClient, getQdrantConfig } from './client';
import { KNOWLEDGE_BASE_COLLECTION } from './collections';
import { isPointId } from './point-id';
import { getWriteGuard } from './write-guard';
import type {
  VectorDocument,
  SearchResult,
  SearchOptions,
  QueryOptions,
  PointId,
  QueryPage,
  QueryPageOptions,
  GuardedQuery,
  GuardedStore,
  GuardedUpdate,
  ListOptions,
  StoreOptions,
  CollectionStats,
  InitializeCollectionOptions,
} from './types';

/**
 * Store a document with its vector embedding
 *
 * @param collection - Collection name
 * @param id - Document ID
 * @param embedding - Vector embedding
 * @param payload - Document payload/metadata
 * @param options - Store options
 */
export async function store(
  collection: string,
  id: string,
  embedding: number[],
  payload: Record<string, unknown>,
  options: StoreOptions = {}
): Promise<void> {
  const client = getQdrantClient();
  const wait = options.wait !== false; // Default to true

  if (!embedding || embedding.length === 0) {
    throw new Error('Vector embedding is required for storage');
  }

  await client.upsert(collection, {
    wait,
    points: [
      {
        id,
        vector: embedding,
        payload,
      },
    ],
  });
}

/**
 * Tails of the per-point queues `storeIfAbsent` uses, keyed by collection and id.
 * An entry exists only while at least one call for that key is queued or running.
 */
const storeIfAbsentQueues = new Map<string, Promise<unknown>>();

/**
 * Store a document only if no point with its ID exists yet (GitHub issue #246,
 * OpenSpec change guard-concurrent-kb-ingest-versions, design D1/D5).
 *
 * A Qdrant upsert on v1.15.5, the version the chart pins, is atomic per point
 * but has no insert-only mode and does not say whether it created the point,
 * so "check, then write" is made atomic here by running it under an
 * in-process queue keyed by collection and id: of any
 * number of overlapping calls for one key, the first checks and writes, and
 * every later one runs its check after that write is visible, finds the point
 * and writes nothing. Calls for different keys never wait for each other. The
 * next call in a queue starts whether the call ahead of it succeeded or failed.
 *
 * Atomic within THIS process only. Every ingestion path reaches Qdrant through
 * this one plugin process (the chart runs a single replica), which is what
 * makes it the arbiter; it does not hold across two plugin processes (a scaled
 * out plugin, or the overlap of a rolling update). Closing that needs a
 * database-side insert-only write, and that alone is not enough. PR #298
 * measured Qdrant 1.17.1 (openspec/changes/archive/2026-12-04-reconciler-dry-run-totals/design.md,
 * rows N1 to N8): `update_mode: "insert_only"` inserts a missing point and
 * leaves an existing one unchanged, atomically across connections, but its
 * response is the same whether or not it inserted the point. So this function
 * would still need a read-back that tells its own write from another
 * writer's, and the payload something that identifies the call; that design
 * is an open question of guard-concurrent-kb-ingest-versions.
 *
 * @returns true if the point was created, false if a point with that ID already existed (and nothing was written)
 */
export async function storeIfAbsent(
  collection: string,
  id: string,
  embedding: number[],
  payload: Record<string, unknown>,
  options: StoreOptions = {}
): Promise<boolean> {
  if (!embedding || embedding.length === 0) {
    throw new Error('Vector embedding is required for storage');
  }

  const key = `${collection}\u0000${id}`;
  const ahead = storeIfAbsentQueues.get(key) ?? Promise.resolve();

  // `ahead` is a previous call's `tail`, which never rejects, so a failed call does not stop the one behind it.
  const run = ahead.then(() => createIfMissing(collection, id, embedding, payload, options));
  // Whatever `run` settles with, the key's queue continues and is dropped once nothing is queued behind it.
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  storeIfAbsentQueues.set(key, tail);
  void tail.then(() => {
    if (storeIfAbsentQueues.get(key) === tail) {
      storeIfAbsentQueues.delete(key);
    }
  });

  return run;
}

async function createIfMissing(
  collection: string,
  id: string,
  embedding: number[],
  payload: Record<string, unknown>,
  options: StoreOptions
): Promise<boolean> {
  const client = getQdrantClient();

  const existing = await client.retrieve(collection, {
    ids: [id],
    with_payload: false,
    with_vector: false,
  });
  if (existing.length > 0) {
    return false;
  }

  await client.upsert(collection, {
    wait: options.wait !== false,
    points: [{ id, vector: embedding, payload }],
  });
  return true;
}

/**
 * Search for similar documents using vector similarity
 *
 * @param collection - Collection name
 * @param embedding - Query vector embedding
 * @param options - Search options
 * @returns Array of search results with scores
 */
export async function search(
  collection: string,
  embedding: number[],
  options: SearchOptions = {}
): Promise<SearchResult[]> {
  const client = getQdrantClient();
  const limit = options.limit ?? 10;
  const scoreThreshold = options.scoreThreshold ?? 0.5;

  // The Query API (Qdrant server 1.10+). @qdrant/js-client-rest 1.19 removed the older `search`
  // call; a dense vector as `query` is the same nearest-neighbour search (GitHub issue #379).
  const queryResult = await client.query(collection, {
    query: embedding,
    limit,
    score_threshold: scoreThreshold,
    with_payload: true,
    ...(options.filter && { filter: options.filter }),
  });

  return queryResult.points.map(result => ({
    id: result.id.toString(),
    score: result.score,
    payload: (result.payload as Record<string, unknown>) || {},
  }));
}

/**
 * Query documents using Qdrant filter (no vector search)
 *
 * @param collection - Collection name
 * @param filter - Qdrant filter object
 * @param options - Query options
 * @returns Array of matching documents
 */
export async function query(
  collection: string,
  filter: Record<string, unknown>,
  options: QueryOptions = {}
): Promise<VectorDocument[]> {
  const client = getQdrantClient();
  const limit = options.limit ?? 100;

  const scrollResult = await client.scroll(collection, {
    filter,
    limit,
    with_payload: true,
    with_vector: false,
  });

  return scrollResult.points.map(point => ({
    id: point.id.toString(),
    payload: (point.payload as Record<string, unknown>) || {},
  }));
}

/**
 * A guarded read (GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional, design D2):
 * the read `query` makes, and the current token of `key` (scoped by the collection), both taken
 * while no guarded write of that key is in progress in this process. A read does not replace the
 * token. See write-guard.ts for what the guard does and does not cover.
 *
 * @param collection - Collection name
 * @param filter - Qdrant filter object
 * @param options - Query options
 * @param key - The guard key (the server passes a knowledge-base uri)
 * @returns The matching documents and the key's current token
 */
export async function queryGuarded(
  collection: string,
  filter: Record<string, unknown>,
  options: QueryOptions,
  key: string
): Promise<GuardedQuery> {
  return getWriteGuard().run(collection, key, async handle => {
    const points = await query(collection, filter, options);
    return { points, token: handle.current() };
  });
}

/**
 * A guarded write (GitHub issue #263, design D2): the upsert `store` makes, made only if
 * `guard.token` is the current token of `guard.key`, and then the key gets a new token. The check,
 * the write and the new token are one step against every other guarded call of the key in this
 * process. When the upsert fails the key still gets a new token, because a failed upsert (a
 * timeout) may have been applied: every holder of the old token must read again.
 *
 * @returns `{ stored: true, token }` with the key's new token, or `{ stored: false }` when the token
 * was not current and nothing was written
 */
export async function storeGuarded(
  collection: string,
  id: string,
  embedding: number[],
  payload: Record<string, unknown>,
  guard: { key: string; token: string },
  options: StoreOptions = {}
): Promise<GuardedStore> {
  if (!embedding || embedding.length === 0) {
    throw new Error('Vector embedding is required for storage');
  }

  return getWriteGuard().run(collection, guard.key, async handle => {
    if (guard.token !== handle.current()) {
      return { stored: false };
    }
    try {
      await store(collection, id, embedding, payload, options);
    } finally {
      handle.replace();
    }
    return { stored: true, token: handle.current() };
  });
}

/**
 * Whether a Qdrant client error is Qdrant's HTTP 404. On the overwrite-payload endpoint Qdrant
 * answers 404 only for a point id that does not exist ("No point with id ... found") or a collection
 * that does not exist; in both cases nothing was written and nothing was created (measured on
 * v1.15.5, OpenSpec change stop-lifecycle-flips-recreating-deleted-chunks, design N2 to N5). The
 * js-client throws an error that carries the HTTP `status` (N4), so the status is read, not the text.
 */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;
}

/**
 * Replace the whole payload of the point `id`, keeping its vector, without ever creating a point
 * (GitHub issue #278): Qdrant's overwrite payload by id, which answers 404 for a point that does not
 * exist. Whether it exists is decided by Qdrant when it applies the update, in the order of its write
 * log, so a delete of the point that is applied first leaves it deleted whoever sent the delete.
 *
 * @returns `true` when the point existed and its payload was replaced, `false` when there is no such
 * point (or no such collection) and nothing was written. Any other failure is thrown.
 */
export async function updatePayload(
  collection: string,
  id: string,
  payload: Record<string, unknown>,
  options: StoreOptions = {}
): Promise<boolean> {
  const client = getQdrantClient();
  const wait = options.wait !== false; // Default to true

  try {
    await client.overwritePayload(collection, { wait, points: [id], payload });
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * A guarded payload-only update (GitHub issue #278): the update `updatePayload` makes, made only if
 * `guard.token` is the current token of `guard.key`, under the same per-key lock and tokens as
 * `storeGuarded`, so a guarded store and a guarded update of one key are ordered against each other
 * and each invalidates the other's tokens. When the token was current the key gets a new token
 * whatever the update's outcome: an update (the uri was written), no such point (the uri was changed
 * under every holder of the token, by a delete), or a failure (a timeout may have been applied).
 *
 * @returns `{ refused: false, updated, token }` with the key's new token, or `{ refused: true }` when
 * the token was not current: nothing was written and Qdrant was not called
 */
export async function updatePayloadGuarded(
  collection: string,
  id: string,
  payload: Record<string, unknown>,
  guard: { key: string; token: string },
  options: StoreOptions = {}
): Promise<GuardedUpdate> {
  return getWriteGuard().run(collection, guard.key, async handle => {
    if (guard.token !== handle.current()) {
      return { refused: true };
    }
    let updated: boolean;
    try {
      updated = await updatePayload(collection, id, payload, options);
    } finally {
      handle.replace();
    }
    return { refused: false, updated, token: handle.current() };
  });
}

/**
 * The cursor of the next page from Qdrant's `next_page_offset`: a point id, or `null` when there
 * is no next page. Anything else is an error, not "no next page", so a surprising answer cannot end
 * a caller's paged read silently, nor hand the caller a cursor it cannot send back.
 */
function toNextOffset(value: unknown): PointId | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (isPointId(value)) {
    return value;
  }
  throw new Error(
    `Qdrant returned a next_page_offset that is not a point id: ${JSON.stringify(value)}`
  );
}

/**
 * One page of a filter-based query, continued with Qdrant's own scroll cursor (GitHub issue #266,
 * OpenSpec change page-the-cutover-reconciler-scan, design D1).
 *
 * Qdrant scrolls in point-id order: `offset` is the id the page starts at (inclusive; absent or
 * null for the first page) and `next_page_offset` is the id the next page starts at, or null when
 * there is none (measured on Qdrant v1.15.5). `query` above is the same read without the cursor and
 * is left as it is, so a caller that does not page is not affected.
 *
 * @param collection - Collection name
 * @param filter - Qdrant filter object
 * @param options - Page size and the cursor to start at
 * @returns The page's documents and the cursor of the next page
 */
export async function queryPage(
  collection: string,
  filter: Record<string, unknown>,
  options: QueryPageOptions = {}
): Promise<QueryPage> {
  const client = getQdrantClient();
  const limit = options.limit ?? 100;
  const offset = options.offset ?? null;

  const scrollResult = await client.scroll(collection, {
    filter,
    limit,
    ...(offset !== null && { offset }),
    with_payload: true,
    with_vector: false,
  });

  return {
    points: scrollResult.points.map(point => ({
      id: point.id.toString(),
      payload: (point.payload as Record<string, unknown>) || {},
    })),
    nextOffset: toNextOffset(scrollResult.next_page_offset),
  };
}

/**
 * Get a document by ID
 *
 * @param collection - Collection name
 * @param id - Document ID
 * @returns Document or null if not found
 */
export async function get(
  collection: string,
  id: string
): Promise<VectorDocument | null> {
  const client = getQdrantClient();

  const result = await client.retrieve(collection, {
    ids: [id],
    with_payload: true,
    with_vector: true,
  });

  if (result.length === 0) {
    return null;
  }

  const point = result[0];
  return {
    id: point.id.toString(),
    payload: (point.payload as Record<string, unknown>) || {},
    vector: (point.vector as number[]) || undefined,
  };
}

/**
 * Delete a document by ID
 *
 * @param collection - Collection name
 * @param id - Document ID
 */
export async function remove(collection: string, id: string): Promise<void> {
  const client = getQdrantClient();

  await client.delete(collection, {
    wait: true,
    points: [id],
  });

  // Brief delay for Qdrant internal segment synchronization
  // Ensures consistency for immediate read-after-delete operations
  await new Promise(resolve => setTimeout(resolve, 100));
}

/**
 * Delete all documents from a collection (preserves collection structure)
 *
 * @param collection - Collection name
 */
export async function removeAll(collection: string): Promise<void> {
  const client = getQdrantClient();

  // Check if collection exists first
  const collections = await client.getCollections();
  const collectionExists = collections.collections.some(
    col => col.name === collection
  );

  if (!collectionExists) {
    return; // Nothing to delete
  }

  // Delete all points (empty must array matches all)
  await client.delete(collection, {
    filter: {
      must: [],
    },
    wait: true,
  });
}

/**
 * List documents from a collection
 *
 * @param collection - Collection name
 * @param options - List options
 * @returns Array of documents
 */
export async function list(
  collection: string,
  options: ListOptions = {}
): Promise<VectorDocument[]> {
  const client = getQdrantClient();
  const limit = options.limit ?? 10000;

  // Check if collection exists first
  const collections = await client.getCollections();
  const collectionExists = collections.collections.some(
    col => col.name === collection
  );

  if (!collectionExists) {
    throw new Error(
      `Collection '${collection}' does not exist. No data has been stored yet.`
    );
  }

  const scrollResult = await client.scroll(collection, {
    limit,
    with_payload: true,
    with_vector: false,
    ...(options.filter && { filter: options.filter }),
  });

  return scrollResult.points.map(point => ({
    id: point.id.toString(),
    payload: (point.payload as Record<string, unknown>) || {},
  }));
}

/**
 * Initialize a collection (create if not exists, verify dimensions if exists)
 *
 * @param collection - Collection name
 * @param options - Initialization options
 */
export async function initializeCollection(
  collection: string,
  options: InitializeCollectionOptions
): Promise<void> {
  const client = getQdrantClient();
  const { vectorSize, createTextIndex = true } = options;

  // Check if collection exists
  const collections = await client.getCollections();
  const collectionExists = collections.collections.some(
    col => col.name === collection
  );

  if (collectionExists) {
    // Verify existing collection has correct vector dimensions
    const collectionInfo = await client.getCollection(collection);
    const vectorsConfig = collectionInfo.config?.params?.vectors;
    let existingVectorSize: number | undefined;
    if (typeof vectorsConfig === 'number') {
      existingVectorSize = vectorsConfig;
    } else if (
      vectorsConfig &&
      typeof vectorsConfig === 'object' &&
      'size' in vectorsConfig
    ) {
      existingVectorSize = (vectorsConfig as { size: number }).size;
    }

    if (existingVectorSize && existingVectorSize !== vectorSize) {
      // Dimension mismatch - recreate collection (embedding model likely changed)
      console.warn(
        `Collection '${collection}' has vector size ${existingVectorSize}, but ${vectorSize} requested. ` +
          `Recreating collection (embedding model likely changed).`
      );
      await client.deleteCollection(collection);
      await createCollection(collection, vectorSize, createTextIndex);
    } else {
      if (createTextIndex) {
        // Ensure text index exists (transparent upgrade)
        await ensureTextIndex(collection);
      }
      // OKF keyword indexes are independent of the searchText text index
      // (createTextIndex only scopes `searchText` -- packages/agentic-tools/
      // src/tools/vector.ts:384-388) and self-guard to the knowledge-base
      // collection, so they must be created regardless of createTextIndex.
      await ensureOkfFieldIndexes(collection);
    }
  } else {
    // Create new collection
    await createCollection(collection, vectorSize, createTextIndex);
  }
}

/**
 * Create a new collection
 */
async function createCollection(
  collection: string,
  vectorSize: number,
  createTextIndex: boolean
): Promise<void> {
  const client = getQdrantClient();

  try {
    await client.createCollection(collection, {
      vectors: {
        size: vectorSize,
        distance: 'Cosine',
        on_disk: true, // Enable on-disk storage for better performance with large collections
      },
      optimizers_config: {
        default_segment_number: 2,
      },
    });

    if (createTextIndex) {
      await ensureTextIndex(collection);
    }
    // OKF keyword indexes are independent of the searchText text index and
    // self-guard to the knowledge-base collection -- see the comment in
    // initializeCollection() above.
    await ensureOkfFieldIndexes(collection);
  } catch (error) {
    // Handle race condition where collection was created between check and create
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (
      errorMessage.toLowerCase().includes('conflict') ||
      errorMessage.toLowerCase().includes('already exists')
    ) {
      // Collection exists - this is fine (race condition or restart)
      if (createTextIndex) {
        await ensureTextIndex(collection);
      }
      await ensureOkfFieldIndexes(collection);
      return;
    }
    throw error;
  }
}

/**
 * Ensure text index exists on searchText field
 */
async function ensureTextIndex(collection: string): Promise<void> {
  const client = getQdrantClient();

  try {
    // Check if index already exists
    const collectionInfo = await client.getCollection(collection);
    const payloadSchema = collectionInfo.payload_schema || {};

    // Check if searchText already has a text index
    const searchTextIndex = payloadSchema['searchText'];
    if (searchTextIndex && searchTextIndex.data_type === 'text') {
      return; // Index already exists
    }

    // Create text index on searchText field
    await client.createPayloadIndex(collection, {
      field_name: 'searchText',
      field_schema: 'text',
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isAlreadyExists =
      errorMessage.toLowerCase().includes('already exists') ||
      errorMessage.toLowerCase().includes('conflict');
    if (!isAlreadyExists) {
      // Log but don't throw - text index is an optimization, not critical
      console.warn(
        `Failed to create text index on ${collection}: ${errorMessage}`
      );
    }
  }
}

// Top-level OKF payload fields (PRD #108 Milestone 3) that get a keyword
// index for exact-match filtering. `constraints` is deliberately excluded --
// see openspec/changes/archive/2026-09-10-okf-qdrant-payload-metadata/design.md Decision 3.
const OKF_KEYWORD_INDEX_FIELDS = ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState'] as const;

// OKF frontmatter-derived payload fields only exist on knowledge-base chunks
// (src/core/knowledge-ingestion.ts's buildOkfPayloadFields()). initializeCollection()
// is a shared primitive called with createTextIndex: true for every
// BaseVectorService collection (patterns/policies/capabilities/resources too --
// src/core/base-vector-service.ts), so ensureOkfFieldIndexes() must gate on
// this collection name or it creates five unrelated indexes on every one of
// them (review finding CR-001).

/**
 * Ensure keyword payload indexes exist on the OKF frontmatter-derived
 * top-level fields (domain/scope/service/trustLevel/lifecycleState).
 * Mirrors ensureTextIndex()'s "check payload_schema, create if absent"
 * idempotency pattern, one field at a time. Gated to the knowledge-base
 * collection (KNOWLEDGE_BASE_COLLECTION, ./collections).
 */
async function ensureOkfFieldIndexes(collection: string): Promise<void> {
  if (collection !== KNOWLEDGE_BASE_COLLECTION) {
    return;
  }

  const client = getQdrantClient();

  let payloadSchema: Record<string, { data_type?: string } | undefined> = {};
  try {
    const collectionInfo = await client.getCollection(collection);
    payloadSchema = collectionInfo.payload_schema || {};
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.warn(`Failed to create OKF field indexes on ${collection}: ${errorMessage}`);
    return;
  }

  for (const field of OKF_KEYWORD_INDEX_FIELDS) {
    const existingIndex = payloadSchema[field];
    if (existingIndex && existingIndex.data_type === 'keyword') {
      continue; // Index already exists
    }

    try {
      await client.createPayloadIndex(collection, {
        field_name: field,
        field_schema: 'keyword',
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isAlreadyExists =
        errorMessage.toLowerCase().includes('already exists') ||
        errorMessage.toLowerCase().includes('conflict');
      if (!isAlreadyExists) {
        // Log but don't throw - OKF field indexes are an optimization, not critical
        console.warn(
          `Failed to create OKF field index '${field}' on ${collection}: ${errorMessage}`
        );
      }
    }
  }
}

/**
 * Get collection statistics
 *
 * @param collection - Collection name
 * @returns Collection statistics
 */
export async function getCollectionStats(
  collection: string
): Promise<CollectionStats> {
  const client = getQdrantClient();
  const { url } = getQdrantConfig();

  // Check if collection exists
  const collections = await client.getCollections();
  const collectionExists = collections.collections.some(
    col => col.name === collection
  );

  if (!collectionExists) {
    return {
      pointsCount: 0,
      vectorSize: 0,
      status: 'not_found',
      exists: false,
      url: url || 'unknown',
    };
  }

  const info = await client.getCollection(collection);

  // Handle vectors config which can be a number or an object with size property
  const vectorsConfig = info.config?.params?.vectors;
  let vectorSize = 0;
  if (typeof vectorsConfig === 'number') {
    vectorSize = vectorsConfig;
  } else if (
    vectorsConfig &&
    typeof vectorsConfig === 'object' &&
    'size' in vectorsConfig
  ) {
    vectorSize = (vectorsConfig as { size: number }).size || 0;
  }

  return {
    pointsCount: info.points_count || 0,
    vectorSize,
    status: info.status || 'unknown',
    exists: true,
    url: url || 'unknown',
  };
}

/**
 * Check if Qdrant is available and responsive
 *
 * @returns true if healthy, false otherwise
 */
export async function healthCheck(): Promise<boolean> {
  try {
    const client = getQdrantClient();
    await client.getCollections();
    return true;
  } catch {
    return false;
  }
}

/**
 * Escape special regex characters to prevent ReDoS attacks
 */
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Search for documents using keyword matching with scoring
 *
 * Uses Qdrant's native text index for efficient server-side filtering,
 * then scores results based on keyword matches in searchText and triggers fields.
 *
 * @param collection - Collection name
 * @param keywords - Keywords to search for
 * @param options - Search options
 * @returns Array of search results with scores
 */
export async function searchByKeywords(
  collection: string,
  keywords: string[],
  options: { limit?: number; filter?: Record<string, unknown> } = {}
): Promise<SearchResult[]> {
  if (keywords.length === 0) {
    return [];
  }

  const client = getQdrantClient();
  const limit = options.limit ?? 10;

  // Build Qdrant filter for text search
  // Use "should" (OR) to match any keyword in searchText or triggers
  const keywordConditions: Record<string, unknown>[] = [];

  for (const keyword of keywords) {
    // Text match on searchText field (uses text index)
    keywordConditions.push({
      key: 'searchText',
      match: { text: keyword },
    });

    // Match on triggers array (for patterns/policies)
    keywordConditions.push({
      key: 'triggers',
      match: { any: [keyword, keyword.toLowerCase()] },
    });
  }

  // Combine keyword conditions with any user-provided filter
  const filter: Record<string, unknown> = {
    should: keywordConditions,
  };

  // If user provided additional filters, merge them properly
  if (options.filter) {
    const userFilter = options.filter as Record<string, unknown>;
    // Merge must conditions
    if (userFilter.must) {
      filter.must = Array.isArray(userFilter.must)
        ? userFilter.must
        : [userFilter.must];
    }
    // Preserve must_not conditions
    if (userFilter.must_not) {
      filter.must_not = userFilter.must_not;
    }
    // If user filter has should conditions, wrap in must to AND with keyword should
    if (userFilter.should) {
      filter.must = [
        ...((filter.must as unknown[]) || []),
        { should: userFilter.should },
      ];
    }
  }

  // Use scroll with native Qdrant filtering
  const scrollResult = await client.scroll(collection, {
    limit: limit * 10, // Get more candidates for scoring
    with_payload: true,
    with_vector: false,
    filter,
  });

  // Score the filtered results
  const scoredPoints = scrollResult.points
    .map(point => {
      if (!point.payload) return null;

      const searchText = (
        (point.payload.searchText as string) || ''
      ).toLowerCase();
      const triggers = Array.isArray(point.payload.triggers)
        ? (point.payload.triggers as string[]).map(t => t.toLowerCase())
        : [];

      // Count keyword matches for scoring
      let matchCount = 0;
      let exactMatch = false;

      for (const keyword of keywords) {
        const kw = keyword.toLowerCase();

        // Check searchText
        if (searchText.includes(kw)) {
          matchCount++;
          const wordPattern = new RegExp(`\\b${escapeRegExp(kw)}\\b`, 'i');
          if (wordPattern.test(searchText)) {
            exactMatch = true;
          }
        }

        // Check triggers
        if (triggers.some(t => t.includes(kw) || kw.includes(t))) {
          matchCount++;
        }
      }

      if (matchCount === 0) return null;

      const baseScore = matchCount / keywords.length;
      const score = exactMatch ? Math.min(1.0, baseScore + 0.3) : baseScore;

      return { point, score };
    })
    .filter(
      (
        item
      ): item is { point: (typeof scrollResult.points)[0]; score: number } =>
        item !== null
    )
    .sort((a, b) => b.score - a.score);

  const limitedResults = scoredPoints.slice(0, limit);

  return limitedResults.map(({ point, score }) => ({
    id: point.id.toString(),
    score,
    payload: (point.payload as Record<string, unknown>) || {},
  }));
}

/**
 * Check if a collection exists
 *
 * @param collection - Collection name
 * @returns true if collection exists
 */
export async function collectionExists(collection: string): Promise<boolean> {
  try {
    const client = getQdrantClient();
    const collections = await client.getCollections();
    return collections.collections.some(col => col.name === collection);
  } catch {
    return false;
  }
}

/**
 * List all collection names in Qdrant
 *
 * @returns Array of collection names
 */
export async function listCollections(): Promise<string[]> {
  const client = getQdrantClient();
  const collections = await client.getCollections();
  return collections.collections.map(col => col.name);
}

/**
 * Delete a collection entirely (not just its points)
 *
 * @param collection - Collection name to delete
 */
export async function deleteCollection(collection: string): Promise<void> {
  const client = getQdrantClient();
  await client.deleteCollection(collection);
}
