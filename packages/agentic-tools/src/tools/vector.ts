/**
 * Vector Database Tools
 *
 * Generic vector operations exposed as plugin tools.
 * These tools are collection-agnostic - domain logic stays in MCP server.
 *
 * PRD #359: Qdrant Operations Plugin Migration
 */

import {
  QdrantTool,
  requireQdrantParam,
  requireEmbeddingParam,
  optionalQdrantParam,
  qdrantSuccessResult,
  qdrantErrorResult,
  withQdrantValidation,
} from './qdrant-base';
import {
  search,
  store,
  storeIfAbsent,
  storeGuarded,
  updatePayload,
  updatePayloadGuarded,
  query,
  queryPage,
  queryGuarded,
  get,
  remove,
  removeAll,
  list,
  initializeCollection,
  getCollectionStats,
  searchByKeywords,
} from '../qdrant/operations';
import { isPointId } from '../qdrant/point-id';
import type { PointId } from '../qdrant/types';

/**
 * vector_search - Semantic search using pre-computed embedding
 */
export const vectorSearch: QdrantTool = {
  definition: {
    name: 'vector_search',
    type: 'agentic',
    description:
      'Search for similar documents using vector similarity. Requires a pre-computed embedding vector.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: {
          type: 'string',
          description: 'Collection name to search in',
        },
        embedding: {
          type: 'array',
          items: { type: 'number' },
          description: 'Pre-computed embedding vector for similarity search',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
        },
        filter: {
          type: 'object',
          description: 'Optional Qdrant filter to narrow search scope',
        },
        scoreThreshold: {
          type: 'number',
          description: 'Minimum similarity score threshold (default: 0.5)',
        },
      },
      required: ['collection', 'embedding'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_search'
    );
    const embedding = requireEmbeddingParam(args, 'embedding', 'vector_search');
    const limit = optionalQdrantParam<number>(args, 'limit', 10);
    const filter = optionalQdrantParam<Record<string, unknown> | undefined>(
      args,
      'filter',
      undefined
    );
    const scoreThreshold = optionalQdrantParam<number>(
      args,
      'scoreThreshold',
      0.5
    );

    try {
      const results = await search(collection, embedding, {
        limit,
        filter,
        scoreThreshold,
      });
      return qdrantSuccessResult(
        results,
        `Found ${results.length} similar documents in '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Search failed in '${collection}': ${message}`
      );
    }
  }),
};

/** The `guard` of a `vector_store` (GitHub issue #263) or a `vector_update_payload` (#278): an object with a non-empty string `key` and `token`. */
function isGuardInput(value: unknown): value is { key: string; token: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { key, token } = value as { key?: unknown; token?: unknown };
  return typeof key === 'string' && key !== '' && typeof token === 'string' && token !== '';
}

/**
 * vector_store - Store a document with its embedding
 *
 * The write guard (GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional, design
 * D2) is opt-in by the `guard` input; a request without it takes the unchanged path.
 */
export const vectorStore: QdrantTool = {
  definition: {
    name: 'vector_store',
    type: 'agentic',
    description:
      'Store a document with its vector embedding. Upserts if document with same ID exists, ' +
      'unless ifAbsent is true: then the document is stored only if no document with that ID ' +
      'exists, and the result says whether it was created. With guard, the document is stored ' +
      'only while the guard token is current, and the result says whether it was stored.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: {
          type: 'string',
          description: 'Collection name to store in',
        },
        id: { type: 'string', description: 'Unique document identifier' },
        embedding: {
          type: 'array',
          items: { type: 'number' },
          description: 'Pre-computed embedding vector for the document',
        },
        payload: {
          type: 'object',
          description: 'Document metadata/payload to store',
        },
        ifAbsent: {
          type: 'boolean',
          description:
            'When true, store the document only if no document with this ID exists. ' +
            'The result then carries created: true when it was stored, or created: false when ' +
            'a document with this ID already existed and nothing was written. ' +
            'The check and the write are atomic with other ifAbsent calls for the same ID. ' +
            'Default: false (plain upsert, no created field in the result).',
        },
        guard: {
          type: 'object',
          description:
            'Optional write guard: { key, token }, where token is the guardToken a vector_query ' +
            'with guard: key returned, or the guardToken of the last guarded vector_store of that key. ' +
            'The document is upserted only if token is still the key\'s current token, and then the key ' +
            'gets a new token. The result then carries stored: true and the new guardToken, or ' +
            'stored: false when another guarded write of the key happened since the token was issued ' +
            'and nothing was written. Atomic within one plugin process. Cannot be combined with ifAbsent.',
          properties: {
            key: { type: 'string', description: 'The guard key (for example a document uri)' },
            token: { type: 'string', description: 'The token the key had when the caller read it' },
          },
          required: ['key', 'token'],
        },
      },
      required: ['collection', 'id', 'embedding', 'payload'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_store'
    );
    const id = requireQdrantParam<string>(args, 'id', 'vector_store');
    const embedding = requireEmbeddingParam(args, 'embedding', 'vector_store');
    const payload = requireQdrantParam<Record<string, unknown>>(
      args,
      'payload',
      'vector_store'
    );

    // A value that is present but not a boolean is rejected, not ignored: ignoring it
    // would turn a request for a guarded write into a silent unconditional upsert.
    const ifAbsent = args.ifAbsent;
    if (ifAbsent !== undefined && ifAbsent !== null && typeof ifAbsent !== 'boolean') {
      return qdrantErrorResult(
        'ifAbsent must be a boolean',
        `vector_store: ifAbsent must be a boolean, got ${typeof ifAbsent}`
      );
    }

    // GitHub issue #263: a present `guard` that cannot be honored is refused, never ignored, for
    // the same reason. Without `guard` the code below is the path it always was.
    if (args.guard !== undefined) {
      const guard = args.guard as { key?: unknown; token?: unknown } | null;
      if (!isGuardInput(guard)) {
        return qdrantErrorResult(
          'guard must be an object with a non-empty string key and a non-empty string token',
          `vector_store: guard must be { key, token } with non-empty strings, got ${JSON.stringify(guard) ?? typeof guard}`
        );
      }
      if (ifAbsent === true) {
        return qdrantErrorResult(
          'guard cannot be combined with ifAbsent',
          'vector_store: guard cannot be combined with ifAbsent: true'
        );
      }
      try {
        const outcome = await storeGuarded(collection, id, embedding, payload, { key: guard.key, token: guard.token });
        return outcome.stored
          ? qdrantSuccessResult(
              { id, stored: true, guardToken: outcome.token },
              `Stored document '${id}' in '${collection}'`
            )
          : qdrantSuccessResult(
              { id, stored: false },
              `The guard token of '${guard.key}' is no longer current; nothing was stored for document '${id}'`
            );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return qdrantErrorResult(
          message,
          `Failed to store document '${id}' in '${collection}': ${message}`
        );
      }
    }

    try {
      if (ifAbsent === true) {
        const created = await storeIfAbsent(collection, id, embedding, payload);
        return qdrantSuccessResult(
          { id, created },
          created
            ? `Stored document '${id}' in '${collection}'`
            : `Document '${id}' already exists in '${collection}'; nothing was stored`
        );
      }

      await store(collection, id, embedding, payload);
      return qdrantSuccessResult(
        { id },
        `Stored document '${id}' in '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to store document '${id}' in '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_update_payload - Replace the payload of a document that exists, never creating one
 *
 * GitHub issue #278 (OpenSpec change stop-lifecycle-flips-recreating-deleted-chunks, design D2): the
 * write of every knowledge-base lifecycle flip. Unlike `vector_store`, which upserts and so brings back
 * a point deleted after the caller read it, this updates only a point that exists when Qdrant applies
 * the update. It is a tool of its own, not an option of `vector_store`, so that a plugin older than
 * the server answers it with UNKNOWN_TOOL and writes nothing, instead of ignoring an option and upserting.
 */
export const vectorUpdatePayload: QdrantTool = {
  definition: {
    name: 'vector_update_payload',
    type: 'agentic',
    description:
      'Replace the whole payload of a document that exists, keeping its vector. It never creates a ' +
      'document: when no document with the ID exists (it was deleted, or never stored), nothing is ' +
      'written and the result is updated: false; otherwise updated: true. With guard, the update is ' +
      'made only while the guard token is current, as with vector_store.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name' },
        id: { type: 'string', description: 'ID of the document whose payload is replaced' },
        payload: {
          type: 'object',
          description: 'The new payload, replacing the stored one whole (keys not sent are removed)',
        },
        guard: {
          type: 'object',
          description:
            'Optional write guard: { key, token }, with the same keys and tokens as the guard of vector_store. ' +
            'The update is made only if token is still the key\'s current token, and then the key gets a new ' +
            'token whether or not the document existed; the result then carries updated and the new guardToken. ' +
            'When another guarded write of the key happened since the token was issued, nothing is written and ' +
            'the result is updated: false, refused: true. Atomic within one plugin process.',
          properties: {
            key: { type: 'string', description: 'The guard key (for example a document uri)' },
            token: { type: 'string', description: 'The token the key had when the caller read it' },
          },
          required: ['key', 'token'],
        },
      },
      required: ['collection', 'id', 'payload'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(args, 'collection', 'vector_update_payload');
    const id = requireQdrantParam<string>(args, 'id', 'vector_update_payload');
    const payload = requireQdrantParam<unknown>(args, 'payload', 'vector_update_payload');
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      return qdrantErrorResult(
        'payload must be an object',
        `vector_update_payload: payload must be an object, got ${Array.isArray(payload) ? 'an array' : typeof payload}`
      );
    }
    const newPayload = payload as Record<string, unknown>;

    // A present `guard` that cannot be honored is refused, never ignored: ignoring it would turn a
    // guarded update into an unconditional one.
    let guard: { key: string; token: string } | undefined;
    if (args.guard !== undefined) {
      const candidate = args.guard as unknown;
      if (!isGuardInput(candidate)) {
        return qdrantErrorResult(
          'guard must be an object with a non-empty string key and a non-empty string token',
          `vector_update_payload: guard must be { key, token } with non-empty strings, got ${JSON.stringify(candidate) ?? typeof candidate}`
        );
      }
      guard = { key: candidate.key, token: candidate.token };
    }

    const notFound = `No document '${id}' in '${collection}'; nothing was written`;
    try {
      if (!guard) {
        const updated = await updatePayload(collection, id, newPayload);
        return qdrantSuccessResult(
          { id, updated },
          updated ? `Updated the payload of document '${id}' in '${collection}'` : notFound
        );
      }
      const outcome = await updatePayloadGuarded(collection, id, newPayload, guard);
      if (outcome.refused) {
        return qdrantSuccessResult(
          { id, updated: false, refused: true },
          `The guard token of '${guard.key}' is no longer current; nothing was written for document '${id}'`
        );
      }
      return qdrantSuccessResult(
        { id, updated: outcome.updated, guardToken: outcome.token },
        outcome.updated ? `Updated the payload of document '${id}' in '${collection}'` : notFound
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to update the payload of document '${id}' in '${collection}': ${message}`
      );
    }
  }),
};

/**
 * The `offset` of a paged `vector_query` (GitHub issue #266): `null` for the first page, or a
 * point id (`isPointId`: a non-empty string, or a non-negative safe integer for a collection with
 * integer ids). Whether a string is a UUID is left to Qdrant, whose refusal becomes the tool's error.
 */
function isPageOffset(value: unknown): value is PointId | null {
  return value === null || isPointId(value);
}

/**
 * vector_query - Filter-based query (no embedding needed)
 *
 * Paging (GitHub issue #266, OpenSpec change page-the-cutover-reconciler-scan, design D1/D2) is
 * opt-in by the `offset` input: a request that carries it reads one page with Qdrant's scroll
 * cursor and gets `nextOffset` beside the same bare `data` array. A request without it takes the
 * unchanged `query` path and gets exactly the result it always got, so no existing caller, and no
 * server built before paging, sees a difference. The write guard (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D2) is opt-in the same way, by the `guard` input.
 */
export const vectorQuery: QdrantTool = {
  definition: {
    name: 'vector_query',
    type: 'agentic',
    description:
      'Query documents using Qdrant filter conditions. Does not require an embedding vector. ' +
      'To read in pages, pass offset (null for the first page): the result then carries nextOffset. ' +
      'To write with a guard afterwards, pass guard (a key): the result then carries guardToken.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name to query' },
        filter: {
          type: 'object',
          description: 'Qdrant filter object to match documents',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 100)',
        },
        offset: {
          type: ['string', 'integer', 'null'],
          description:
            'Optional, to read in pages: null for the first page, then the nextOffset of the ' +
            'previous result (a point id: a UUID string, or an unsigned integer). When offset is ' +
            'given, the result carries nextOffset beside data: the offset of the next page, or null ' +
            'when there is none. Without offset the result has no nextOffset.',
        },
        guard: {
          type: 'string',
          description:
            'Optional write guard key (for example a document uri). When given, the result carries ' +
            'guardToken beside data: the key\'s current token, to send as guard: { key, token } with ' +
            'vector_store. Reading does not change the token. Cannot be combined with offset.',
        },
      },
      required: ['collection', 'filter'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_query'
    );
    const filter = requireQdrantParam<Record<string, unknown>>(
      args,
      'filter',
      'vector_query'
    );
    const limit = optionalQdrantParam<number>(args, 'limit', 100);

    // GitHub issue #263, design D2: a guarded read is one read (no page) plus the key's token. A
    // `guard` that cannot be honored is refused, not ignored: ignoring it would answer without the
    // token the caller needs to write safely.
    if (args.guard !== undefined) {
      const key = args.guard;
      if (typeof key !== 'string' || key === '') {
        return qdrantErrorResult(
          'guard must be a non-empty string',
          `vector_query: guard must be a non-empty string, got ${JSON.stringify(key) ?? typeof key}`
        );
      }
      if (args.offset !== undefined) {
        return qdrantErrorResult(
          'guard cannot be combined with offset',
          'vector_query: guard cannot be combined with offset (a guarded read is not paged)'
        );
      }
      try {
        const { points, token } = await queryGuarded(collection, filter, { limit }, key);
        return {
          ...qdrantSuccessResult(
            points,
            `Found ${points.length} documents matching filter in '${collection}'`
          ),
          guardToken: token,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return qdrantErrorResult(
          message,
          `Query failed in '${collection}': ${message}`
        );
      }
    }

    // No `offset`: the read and the result are exactly what they were before paging existed.
    if (args.offset === undefined) {
      try {
        const results = await query(collection, filter, { limit });
        return qdrantSuccessResult(
          results,
          `Found ${results.length} documents matching filter in '${collection}'`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return qdrantErrorResult(
          message,
          `Query failed in '${collection}': ${message}`
        );
      }
    }

    // A present `offset` of the wrong type is refused, not ignored: ignoring it would answer a
    // request for a later page with the first one.
    const offset = args.offset;
    if (!isPageOffset(offset)) {
      return qdrantErrorResult(
        'offset must be null or a point id (a UUID string or an unsigned integer)',
        `vector_query: offset must be null or a point id, got ${JSON.stringify(offset) ?? typeof offset}`
      );
    }

    try {
      const page = await queryPage(collection, filter, { limit, offset });
      return {
        ...qdrantSuccessResult(
          page.points,
          `Found ${page.points.length} documents matching filter in '${collection}'`
        ),
        nextOffset: page.nextOffset,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Query failed in '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_get - Get a document by ID
 */
export const vectorGet: QdrantTool = {
  definition: {
    name: 'vector_get',
    type: 'agentic',
    description:
      'Retrieve a single document by its ID, including its vector and payload.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name' },
        id: { type: 'string', description: 'Document ID to retrieve' },
      },
      required: ['collection', 'id'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_get'
    );
    const id = requireQdrantParam<string>(args, 'id', 'vector_get');

    try {
      const document = await get(collection, id);
      if (document === null) {
        return qdrantSuccessResult(
          null,
          `Document '${id}' not found in '${collection}'`
        );
      }
      return qdrantSuccessResult(
        document,
        `Retrieved document '${id}' from '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to get document '${id}' from '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_delete - Delete a document by ID
 */
export const vectorDelete: QdrantTool = {
  definition: {
    name: 'vector_delete',
    type: 'agentic',
    description: 'Delete a document by its ID from a collection.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name' },
        id: { type: 'string', description: 'Document ID to delete' },
      },
      required: ['collection', 'id'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_delete'
    );
    const id = requireQdrantParam<string>(args, 'id', 'vector_delete');

    try {
      await remove(collection, id);
      return qdrantSuccessResult(
        { id },
        `Deleted document '${id}' from '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to delete document '${id}' from '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_list - List documents in a collection
 */
export const vectorList: QdrantTool = {
  definition: {
    name: 'vector_list',
    type: 'agentic',
    description: 'List documents from a collection with optional filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name' },
        limit: {
          type: 'number',
          description: 'Maximum number of documents to return (default: 10000)',
        },
        filter: {
          type: 'object',
          description: 'Optional Qdrant filter to narrow results',
        },
      },
      required: ['collection'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_list'
    );
    const limit = optionalQdrantParam<number>(args, 'limit', 10000);
    const filter = optionalQdrantParam<Record<string, unknown> | undefined>(
      args,
      'filter',
      undefined
    );

    try {
      const documents = await list(collection, { limit, filter });
      return qdrantSuccessResult(
        documents,
        `Listed ${documents.length} documents from '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to list documents from '${collection}': ${message}`
      );
    }
  }),
};

/**
 * collection_initialize - Initialize or verify a collection
 */
export const collectionInitialize: QdrantTool = {
  definition: {
    name: 'collection_initialize',
    type: 'agentic',
    description:
      'Initialize a collection for vector storage. Creates if not exists, verifies dimensions if exists. Recreates if dimension mismatch.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: {
          type: 'string',
          description: 'Collection name to initialize',
        },
        vectorSize: {
          type: 'number',
          description: 'Vector dimension size (e.g., 1536 for OpenAI ada-002)',
        },
        createTextIndex: {
          type: 'boolean',
          description:
            'Whether to create a text index on searchText field (default: true)',
        },
      },
      required: ['collection', 'vectorSize'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'collection_initialize'
    );
    const vectorSize = requireQdrantParam<number>(
      args,
      'vectorSize',
      'collection_initialize'
    );
    const createTextIndex = optionalQdrantParam<boolean>(
      args,
      'createTextIndex',
      true
    );

    try {
      await initializeCollection(collection, { vectorSize, createTextIndex });
      return qdrantSuccessResult(
        { collection, vectorSize, createTextIndex },
        `Initialized collection '${collection}' with vector size ${vectorSize}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to initialize collection '${collection}': ${message}`
      );
    }
  }),
};

/**
 * collection_stats - Get collection statistics
 */
export const collectionStats: QdrantTool = {
  definition: {
    name: 'collection_stats',
    type: 'agentic',
    description:
      'Get statistics for a collection including document count, vector size, and status.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: {
          type: 'string',
          description: 'Collection name to get stats for',
        },
      },
      required: ['collection'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'collection_stats'
    );

    try {
      const stats = await getCollectionStats(collection);
      if (!stats.exists) {
        return qdrantSuccessResult(
          stats,
          `Collection '${collection}' does not exist`
        );
      }
      return qdrantSuccessResult(
        stats,
        `Collection '${collection}': ${stats.pointsCount} documents, ${stats.vectorSize}D vectors, status: ${stats.status}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to get stats for collection '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_delete_all - Delete all documents from a collection
 */
export const vectorDeleteAll: QdrantTool = {
  definition: {
    name: 'vector_delete_all',
    type: 'agentic',
    description:
      'Delete all documents from a collection. Preserves the collection structure (schema, indexes) but removes all points.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name to clear' },
      },
      required: ['collection'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_delete_all'
    );

    try {
      await removeAll(collection);
      return qdrantSuccessResult(
        { collection },
        `Deleted all documents from '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Failed to delete all documents from '${collection}': ${message}`
      );
    }
  }),
};

/**
 * vector_search_keywords - Keyword-based search with scoring
 */
export const vectorSearchKeywords: QdrantTool = {
  definition: {
    name: 'vector_search_keywords',
    type: 'agentic',
    description:
      'Search for documents using keyword matching. Scores results based on keyword matches in searchText and triggers fields. Does not require an embedding vector.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: {
          type: 'string',
          description: 'Collection name to search in',
        },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: 'Keywords to search for',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
        },
        filter: {
          type: 'object',
          description: 'Optional Qdrant filter for additional filtering',
        },
      },
      required: ['collection', 'keywords'],
    },
  },
  handler: withQdrantValidation(async args => {
    const collection = requireQdrantParam<string>(
      args,
      'collection',
      'vector_search_keywords'
    );
    const keywords = requireQdrantParam<string[]>(
      args,
      'keywords',
      'vector_search_keywords'
    );
    const limit = optionalQdrantParam<number>(args, 'limit', 10);
    const filter = optionalQdrantParam<Record<string, unknown> | undefined>(
      args,
      'filter',
      undefined
    );

    if (!Array.isArray(keywords)) {
      return qdrantErrorResult(
        'keywords must be an array',
        'vector_search_keywords requires keywords as an array'
      );
    }

    try {
      const results = await searchByKeywords(collection, keywords, {
        limit,
        filter,
      });
      return qdrantSuccessResult(
        results,
        `Found ${results.length} documents matching keywords in '${collection}'`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return qdrantErrorResult(
        message,
        `Keyword search failed in '${collection}': ${message}`
      );
    }
  }),
};

/**
 * All vector tools for registration
 */
export const VECTOR_TOOLS: QdrantTool[] = [
  vectorSearch,
  vectorSearchKeywords,
  vectorStore,
  vectorUpdatePayload,
  vectorQuery,
  vectorGet,
  vectorDelete,
  vectorDeleteAll,
  vectorList,
  collectionInitialize,
  collectionStats,
];
