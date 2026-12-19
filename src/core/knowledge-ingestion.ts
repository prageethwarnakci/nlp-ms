/**
 * Knowledge ingestion core
 *
 * Shared ingestion logic used by the MCP tool and the K8s Job worker.
 */

import { EmbeddingService } from './embedding-service';
import { invokePluginTool, isPluginInitialized } from './plugin-registry';
import { Logger } from './error-handling';
import { logUnexpectedError, unexpectedErrorMessage } from './unexpected-error';
import { boundedUri, invalidFrontmatterMessage } from './knowledge-ingestion-limits';
import {
  DeleteByUriResponse,
  IngestResponse,
  PluginChunkResult,
} from './knowledge-types';
import { Frontmatter, FrontmatterParseError, splitFrontmatter, validateFrontmatter } from './frontmatter';
import { INGEST_SUPERSEDED, INGEST_VERSION_CONFLICT } from './knowledge-ingest-conflict';
import type { InvokeResponse } from './plugin-types';
import {
  LifecycleChunkMissingError,
  LifecycleGuardUnsupportedError,
  LifecyclePayloadUpdateUnsupportedError,
  LifecycleWriteConflictError,
  MAX_LIFECYCLE_ATTEMPTS,
  PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE,
  UNGUARDED_PLUGIN_MESSAGE,
  type LifecycleGuard,
} from './knowledge-lifecycle-guard';

export const PLUGIN_NAME = 'agentic-tools';
export const KNOWLEDGE_COLLECTION = 'knowledge-base';

/**
 * How many times an ingest tries to claim a version before it gives up with
 * INGEST_VERSION_CONFLICT (OpenSpec change guard-concurrent-kb-ingest-versions,
 * design D1). `m` ingests of one uri that overlap need at most `m` attempts for
 * the last of them, so 5 covers five simultaneous writers of the same uri.
 */
const MAX_VERSION_CLAIM_ATTEMPTS = 5;

export interface KnowledgeIngestInput {
  content: string;
  uri: string;
  metadata?: Record<string, unknown>;
}

export function createErrorResponse(message: string, details?: Record<string, unknown>) {
  return {
    success: false,
    error: { message, ...details },
  };
}

/** The ingest's answers to a plugin call that failed: the message the caller gets, the log line, and what was being done. */
const PLUGIN_FAILURES = {
  chunk: { message: 'Document chunking failed', logMessage: 'Plugin chunking failed', action: 'chunking the document' },
  initialize: {
    message: 'Failed to initialize knowledge collection',
    logMessage: 'Collection initialization failed',
    action: 'initializing the knowledge collection',
  },
  store: { message: 'Failed to store chunk', logMessage: 'Failed to store chunk', action: "storing the document's chunks" },
} as const;

/**
 * The ingest's answer to a plugin call that failed (GitHub issue #385): the same message and keys as before (the operation,
 * and `chunkId` for a store), and in `error.error` (which the REST ingest route forwards as `details` and the Job worker
 * prints in its result) a fixed text naming the requestId where the plugin's text used to be. The plugin's text (a Qdrant
 * or chunker error, an upstream body) is logged only, bounded and redacted, under `context` (requestId, uri or chunkId).
 */
function pluginFailure(
  logger: Logger,
  pluginText: string,
  failure: (typeof PLUGIN_FAILURES)[keyof typeof PLUGIN_FAILURES],
  context: { requestId: string; uri?: string; chunkId?: string }
) {
  logUnexpectedError(logger, failure.logMessage, pluginText, context);
  return createErrorResponse(failure.message, {
    operation: 'ingest',
    ...(context.chunkId !== undefined ? { chunkId: context.chunkId } : {}),
    error: unexpectedErrorMessage(failure.action, context.requestId),
  });
}

/** The most points one per-uri read returns (the `limit` of `queryChunksByUri`). */
export const URI_QUERY_LIMIT = 10000;

/**
 * An ingest of a uri that holds more stored points than this logs a warning (GitHub issue #264,
 * OpenSpec change skip-unchanged-kb-ingest-and-fail-at-cap, design D4). Points, not versions: the
 * read cap and the storage are both counted in points. Half of `URI_QUERY_LIMIT`, so a uri that keeps
 * growing as it has so far has as long again before its reads reach the cap and fail.
 */
export const URI_POINTS_WARN_THRESHOLD = URI_QUERY_LIMIT / 2;

/** The code of the controlled error an operation answers when a read of its uri reached `URI_QUERY_LIMIT` (GitHub issue #264). */
export const KNOWLEDGE_URI_READ_CAPPED = 'KNOWLEDGE_URI_READ_CAPPED';

/**
 * A per-uri read returned `URI_QUERY_LIMIT` points, so it may not hold every point of the uri, and an
 * operation that needs all of them must not act on it (GitHub issue #264, design D3).
 */
export class KnowledgeUriReadCappedError extends Error {
  readonly code = KNOWLEDGE_URI_READ_CAPPED;

  constructor(readonly uri: string) {
    super(`The uri holds ${URI_QUERY_LIMIT} or more stored points, the most one read returns, so its read may be incomplete`);
    this.name = 'KnowledgeUriReadCappedError';
  }
}

/**
 * The controlled error an operation answers for `KnowledgeUriReadCappedError`: its message, what the
 * operation did (`outcome`), and the way out, with the code, the uri and the read limit beside it.
 */
export function uriReadCappedResponse(error: KnowledgeUriReadCappedError, operation: string, outcome: string) {
  return createErrorResponse(
    `${error.message}. ${outcome} Retired versions are not removed yet; deleting the uri (every version) and ingesting it again starts a new history.`,
    { operation, code: KNOWLEDGE_URI_READ_CAPPED, uri: error.uri, readLimit: URI_QUERY_LIMIT }
  );
}

export interface UriReadOptions {
  /**
   * Return a read that reached `URI_QUERY_LIMIT` as it is, instead of throwing
   * `KnowledgeUriReadCappedError`. Only for a caller that checks the count itself and acts on nothing
   * it cannot trust: the cutover reconciler, which skips such a uri (OpenSpec change
   * reconcile-stuck-kb-cutover, design D5), and `deleteChunksByUri`, which reads again.
   */
  allowCapped?: boolean;
}

/** `chunks`, unless the read that returned them reached the cap and the caller needs every point. */
function requireWholeRead<T>(uri: string, chunks: T[], options: UriReadOptions): T[] {
  if (!options.allowCapped && chunks.length >= URI_QUERY_LIMIT) {
    throw new KnowledgeUriReadCappedError(uri);
  }
  return chunks;
}

/** A point id the plugin's paged `vector_query` continues from (GitHub issue #266). */
export type ScanCursor = string | number;

export interface KnowledgeChunkPage {
  chunks: Array<{ id: string; payload: Record<string, unknown> }>;
  /**
   * Where the next page starts: `null` when there is no next page, `undefined` when the plugin's
   * answer carried no usable `nextOffset` (a plugin built before paging ignores `offset` and
   * returns none).
   */
  nextOffset: ScanCursor | null | undefined;
}

/**
 * Invoke `vector_query` with `args` and read its answer: the tool result, or `undefined` when the
 * collection doesn't exist yet. The one place a `vector_query` response is read, so the per-uri read
 * of the ingest and the pages of the cutover reconciler's sweep (OpenSpec changes
 * reconcile-stuck-kb-cutover and page-the-cutover-reconciler-scan) handle it identically. The
 * messages are those the per-uri read always had (so what an ingest reports does not change);
 * `logContext` is added to the debug log.
 */
async function invokeKnowledgeQuery(
  args: Record<string, unknown>,
  logger: Logger,
  requestId: string,
  logContext: Record<string, unknown>
): Promise<{ data?: Array<{ id: string; payload: Record<string, unknown> }>; nextOffset?: unknown; guardToken?: unknown } | undefined> {
  const queryResponse = await invokePluginTool(PLUGIN_NAME, 'vector_query', {
    collection: KNOWLEDGE_COLLECTION,
    ...args,
  });

  if (!queryResponse.success) {
    const error = queryResponse.error as { message?: string; error?: string } | undefined;
    const errorMessage = error?.message || error?.error || 'Query failed';
    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      logger.debug('Collection not found - no existing chunks for URI', { requestId, ...logContext });
      return undefined;
    }
    throw new Error(`Failed to query chunks for URI: ${errorMessage}`);
  }

  const queryResult = queryResponse.result as {
    success: boolean;
    data?: Array<{ id: string; payload: Record<string, unknown> }>;
    nextOffset?: unknown;
    guardToken?: unknown;
    error?: string;
    message: string;
  };

  if (!queryResult.success) {
    const errorMessage = queryResult.error || queryResult.message;
    if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
      logger.debug('Collection not found - no existing chunks for URI', { requestId, ...logContext });
      return undefined;
    }
    throw new Error(`Failed to query chunks for URI: ${errorMessage}`);
  }

  return queryResult;
}

/**
 * Read the knowledge-base points that match a Qdrant `filter` (at most `limit`, one scroll
 * page), without modifying anything. Returns `[]` (not an error) when the collection doesn't
 * exist yet or no point matches.
 */
export async function queryKnowledgeChunks(
  filter: Record<string, unknown>,
  limit: number,
  logger: Logger,
  requestId: string,
  logContext: Record<string, unknown> = {}
): Promise<Array<{ id: string; payload: Record<string, unknown> }>> {
  const result = await invokeKnowledgeQuery({ filter, limit }, logger, requestId, logContext);
  return result?.data || [];
}

/** A continuation the plugin may legitimately return: `null`, a non-empty string or an unsigned integer. */
const isScanCursor = (value: unknown): value is ScanCursor | null =>
  value === null || (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

/**
 * Read ONE page of the knowledge-base points that match `filter` (GitHub issue #266, OpenSpec
 * change page-the-cutover-reconciler-scan, design D3): at most `limit` points starting at `offset`
 * (`null` for the first page), and where the next page starts. A missing collection is an empty,
 * finished read (`nextOffset: null`). A `nextOffset` that is absent or not a point id is reported as
 * `undefined`, which a caller must treat as "this plugin cannot page", never as "no next page".
 */
export async function queryKnowledgeChunksPage(
  filter: Record<string, unknown>,
  limit: number,
  offset: ScanCursor | null,
  logger: Logger,
  requestId: string,
  logContext: Record<string, unknown> = {}
): Promise<KnowledgeChunkPage> {
  const result = await invokeKnowledgeQuery({ filter, limit, offset }, logger, requestId, logContext);
  if (result === undefined) {
    return { chunks: [], nextOffset: null };
  }
  return { chunks: result.data || [], nextOffset: isScanCursor(result.nextOffset) ? result.nextOffset : undefined };
}

/**
 * Query every existing Qdrant point for `uri`, without modifying anything.
 * Returns `[]` (not an error) when the collection doesn't exist yet or no
 * point matches -- both mean "nothing exists for this uri yet."
 * A read that reached `URI_QUERY_LIMIT` throws `KnowledgeUriReadCappedError` (GitHub issue #264)
 * unless `options.allowCapped`.
 */
export async function queryChunksByUri(
  uri: string,
  logger: Logger,
  requestId: string,
  options: UriReadOptions = {}
): Promise<Array<{ id: string; payload: Record<string, unknown> }>> {
  const chunks = await queryKnowledgeChunks({ must: [{ key: 'uri', match: { value: uri } }] }, URI_QUERY_LIMIT, logger, requestId, { uri: boundedUri(uri) });
  return requireWholeRead(uri, chunks, options);
}

/**
 * The per-uri read of `queryChunksByUri`, made with the plugin's write guard (GitHub issue #263,
 * OpenSpec change make-kb-lifecycle-flips-conditional, design D3): the chunks, and the guard to
 * write lifecycle flips of this uri with, or no guard when the plugin returned no token (a plugin
 * older than the server, or a missing collection). It throws at the cap as `queryChunksByUri` does.
 */
export async function queryChunksByUriGuarded(
  uri: string,
  logger: Logger,
  requestId: string,
  options: UriReadOptions = {}
): Promise<{ chunks: Array<{ id: string; payload: Record<string, unknown> }>; guard?: LifecycleGuard }> {
  const result = await invokeKnowledgeQuery(
    { filter: { must: [{ key: 'uri', match: { value: uri } }] }, limit: URI_QUERY_LIMIT, guard: uri },
    logger,
    requestId,
    { uri: boundedUri(uri) }
  );
  const chunks = requireWholeRead(uri, result?.data || [], options);
  const token = result?.guardToken;
  return typeof token === 'string' && token !== '' ? { chunks, guard: { key: uri, token } } : { chunks };
}

/**
 * Delete every stored point of `uri` (every version) and return how many were deleted. A read that
 * reached `URI_QUERY_LIMIT` may not hold every point, so after deleting what it held the uri is read
 * again, until a read below the limit, which holds every point left (GitHub issue #264, design D3).
 */
export async function deleteChunksByUri(
  uri: string,
  logger: Logger,
  requestId: string
): Promise<number> {
  let deletedCount = 0;
  let deletedLastRound = new Set<string>();
  for (;;) {
    const chunksToDelete = await queryChunksByUri(uri, logger, requestId, { allowCapped: true });
    if (chunksToDelete.length === 0 && deletedCount === 0) {
      logger.debug('No existing chunks found for URI', { requestId, uri });
    }
    // A point deleted in the round before that is read again was not removed: stop rather than loop.
    const stillThere = chunksToDelete.find((chunk) => deletedLastRound.has(chunk.id));
    if (stillThere) {
      throw new Error(`Failed to delete chunk ${stillThere.id}: it is still stored after its delete`);
    }

    for (const chunk of chunksToDelete) {
      logger.debug('Deleting chunk', { requestId, chunkId: chunk.id });
      const deleteResponse = await invokePluginTool(PLUGIN_NAME, 'vector_delete', {
        collection: KNOWLEDGE_COLLECTION,
        id: chunk.id,
      });

      if (!deleteResponse.success) {
        const error = deleteResponse.error as { message?: string } | undefined;
        const errorMessage = error?.message || 'Delete failed';
        throw new Error(`Failed to delete chunk ${chunk.id}: ${errorMessage}`);
      }

      deletedCount++;
    }

    if (chunksToDelete.length < URI_QUERY_LIMIT) {
      return deletedCount;
    }
    logger.info('The read of the uri was full, so it may not have held every point; reading it again for the rest', {
      requestId,
      uri,
      chunksDeleted: deletedCount,
      readLimit: URI_QUERY_LIMIT,
    });
    deletedLastRound = new Set(chunksToDelete.map((chunk) => chunk.id));
  }
}

/** What `setChunksLifecycleState` did. */
export interface LifecycleFlipResult {
  /** How many chunks could not be flipped (always 0 with `throwOnFailure`, which throws instead). */
  notUpdated: number;
  /**
   * The chunks to be retired that no longer exist: they were deleted after the read the flip was
   * planned from, so nothing was written for them and nothing was created (GitHub issue #278).
   */
  missing: string[];
}

/** The plugin does not have the tool it was asked to run (it is older than the server); nothing ran. */
function isUnknownTool(response: InvokeResponse): boolean {
  return !response.success && (response.error as { code?: unknown } | undefined)?.code === 'UNKNOWN_TOOL';
}

/**
 * Flip each of `chunks` to the given `lifecycleState` with the plugin's payload-only update,
 * `vector_update_payload`: the payload the chunk was read with, `lifecycleState` changed, replaces
 * the stored one and the vector is kept (design.md Decision 2 step 3; Decision 3 reuses it for
 * rollback, flipping the opposite direction). The update never creates a point (GitHub issue #278,
 * OpenSpec change stop-lifecycle-flips-recreating-deleted-chunks, design D1 and D3): a chunk deleted
 * after the read stays deleted. Such a chunk is listed in `missing` when it was to be retired (a
 * deleted chunk is not active, which is what the flip was for); when it was to be activated the
 * version is no longer whole, so `LifecycleChunkMissingError` is thrown before any later chunk is
 * written.
 *
 * By default a failure here does not throw: per design.md's Risks section,
 * a crash between "new version written" and "old version retired" during
 * ingestion is an accepted brief window (the new version is already live
 * and correct), not a data-loss condition -- so ingestion's retire-after-
 * success call logs and continues. Rollback is a deliberate, explicit
 * operation with no such "already succeeded" fallback, so its callers pass
 * `throwOnFailure: true` to get a definitive success/failure result instead.
 *
 * With `guard` (GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional, design D3)
 * every write carries the guard, and `guard.token` is replaced by the token each guarded update
 * returns, so the chunks are written in a row from one read. An update the plugin refused throws
 * `LifecycleWriteConflictError` (nothing was written: another lifecycle operation wrote the uri since
 * the read); one the plugin answered without a guard token throws `LifecycleGuardUnsupportedError`
 * (it was made without the guard). A plugin without the payload-only update (it answers
 * `UNKNOWN_TOOL`: older than the server) throws `LifecyclePayloadUpdateUnsupportedError`, with
 * nothing written. These four throw in either mode. `onUpdated` is called for each chunk the plugin
 * updated.
 */
export async function setChunksLifecycleState(
  chunks: Array<{ id: string; payload: Record<string, unknown> }>,
  lifecycleState: 'active' | 'retired',
  logger: Logger,
  requestId: string,
  options: { throwOnFailure?: boolean; guard?: LifecycleGuard; onUpdated?: (chunkId: string) => void } = {}
): Promise<LifecycleFlipResult> {
  let notUpdated = 0;
  const missing: string[] = [];
  for (const chunk of chunks) {
    try {
      const guard = options.guard;
      const response = await invokePluginTool(PLUGIN_NAME, 'vector_update_payload', {
        collection: KNOWLEDGE_COLLECTION,
        id: chunk.id,
        payload: { ...chunk.payload, lifecycleState },
        ...(guard ? { guard: { key: guard.key, token: guard.token } } : {}),
      });
      if (isUnknownTool(response)) {
        throw new LifecyclePayloadUpdateUnsupportedError(chunk.id);
      }
      const failure = storeFailureMessage(response, 'Failed to update the chunk\'s payload');
      if (failure !== undefined) {
        throw new Error(failure);
      }
      const data = (response as { result?: { data?: { updated?: unknown; refused?: unknown; guardToken?: unknown } } }).result?.data;
      if (guard && data?.refused === true) {
        throw new LifecycleWriteConflictError(chunk.id, guard.key);
      }
      if (data?.updated === true) {
        options.onUpdated?.(chunk.id);
      }
      if (guard) {
        // The answer to a guarded update carries the token the next write needs (GitHub issue #263).
        if (typeof data?.guardToken !== 'string' || data.guardToken === '') {
          throw new LifecycleGuardUnsupportedError(chunk.id);
        }
        guard.token = data.guardToken;
      }
      if (data?.updated === false) {
        // GitHub issue #278: the chunk was deleted after it was read, and the update did not bring it back.
        if (lifecycleState === 'active') {
          throw new LifecycleChunkMissingError(chunk.id);
        }
        missing.push(chunk.id);
        logger.info('A chunk to be retired no longer exists (it was deleted after it was read); nothing was written for it', {
          requestId,
          chunkId: chunk.id,
        });
        continue;
      }
      if (data?.updated !== true) {
        throw new Error('The plugin answered the payload update without saying whether the chunk exists');
      }
    } catch (error) {
      // A refused update, one the plugin made without the guard, a chunk that was deleted under an activation and a
      // plugin without the update are not "a chunk that could not be flipped": the caller has to read the uri again
      // or stop, so they always propagate.
      if (
        options.throwOnFailure ||
        error instanceof LifecycleWriteConflictError ||
        error instanceof LifecycleGuardUnsupportedError ||
        error instanceof LifecycleChunkMissingError ||
        error instanceof LifecyclePayloadUpdateUnsupportedError
      ) {
        throw error;
      }
      notUpdated++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('Failed to update a chunk\'s lifecycle state after successful re-ingestion', {
        requestId,
        chunkId: chunk.id,
        targetLifecycleState: lifecycleState,
        reason: errorMessage,
      });
    }
  }
  return { notUpdated, missing };
}

/**
 * Why a `vector_store` or `vector_update_payload` call failed, or `undefined` when it did not. The plugin answers
 * `success: true` at the invoke level even when the tool itself reports an error (its
 * handlers return `{ success: false, error }` as the tool result), so a Qdrant failure
 * arrives as a nested `result.success === false`, not as an invoke-level failure: both
 * are failures. Checking only the invoke level let a failed chunk write pass as stored.
 */
function storeFailureMessage(response: InvokeResponse, fallback = 'Store failed'): string | undefined {
  if (!response.success) {
    const error = response.error as { message?: string } | undefined;
    return error?.message || fallback;
  }
  const result = response.result as { success?: boolean; error?: string; message?: string } | undefined;
  if (result && result.success === false) {
    return result.error || result.message || fallback;
  }
  return undefined;
}

/** A point's version; a point with no `version` field counts as version 1 (design.md Decision 4). */
export function chunkVersion(chunk: { payload: Record<string, unknown> }): number {
  return (chunk.payload.version as number | undefined) ?? 1;
}

/** A point's lifecycle state; a point with no `lifecycleState` field counts as active. */
export function chunkLifecycleState(chunk: { payload: Record<string, unknown> }): 'active' | 'retired' {
  return ((chunk.payload.lifecycleState as string | undefined) ?? 'active') as 'active' | 'retired';
}

/**
 * Whether `chunks`, all the stored chunks of ONE version of a uri (any lifecycle state), are its
 * whole document: the number of distinct chunk indexes stored equals the version's `totalChunks`
 * (the largest one claimed) and the indexes are the integers 0..totalChunks-1. The one
 * definition of "complete" (OpenSpec change guard-concurrent-kb-ingest-versions, design D2),
 * used by the ingest cutover below and by the cutover reconciler (change
 * reconcile-stuck-kb-cutover, design D2).
 */
export function isVersionComplete(chunks: Array<{ payload: Record<string, unknown> }>): boolean {
  const total = Math.max(0, ...chunks.map((chunk) => Number(chunk.payload.totalChunks) || 0));
  const indexes = new Set(chunks.map((chunk) => chunk.payload.chunkIndex as number));
  return total > 0 && indexes.size === total && [...indexes].every((index) => Number.isInteger(index) && index >= 0 && index < total);
}

/**
 * The highest version above `ownVersion` that is COMPLETE and has an active chunk, or
 * `undefined`. A version is complete as `isVersionComplete` says: the other ingest has stored
 * its whole document. A version that is not complete yet (its ingest is still storing, or
 * stopped) must not supersede anyone, or an ingest that died halfway would make a finished
 * one discard its work (OpenSpec change guard-concurrent-kb-ingest-versions, design D2).
 */
function findSupersedingVersion(
  chunks: Array<{ payload: Record<string, unknown> }>,
  ownVersion: number
): number | undefined {
  const byVersion = new Map<number, Array<{ payload: Record<string, unknown> }>>();
  for (const chunk of chunks) {
    const version = chunkVersion(chunk);
    if (version > ownVersion) {
      byVersion.set(version, [...(byVersion.get(version) ?? []), chunk]);
    }
  }

  let highest: number | undefined;
  for (const [version, group] of byVersion) {
    if (!group.some((chunk) => chunkLifecycleState(chunk) === 'active')) continue;

    if (isVersionComplete(group) && (highest === undefined || version > highest)) {
      highest = version;
    }
  }
  return highest;
}

/**
 * Build one chunk's Qdrant payload. Used for the claiming first chunk and for the rest, so
 * they cannot differ.
 */
function buildChunkPayload(
  chunk: PluginChunkResult,
  context: {
    uri: string;
    metadata?: Record<string, unknown>;
    frontmatter: Frontmatter | null;
    okfFields: Record<string, unknown>;
    ingestedAt: string;
    embeddingModel: string;
    version: number;
    currentActiveVersion: number;
  }
): Record<string, unknown> {
  const { uri, metadata, frontmatter, okfFields, ingestedAt, embeddingModel, version, currentActiveVersion } = context;
  return {
    content: chunk.content,
    uri,
    metadata: { ...(frontmatter || {}), ...(metadata || {}) },
    checksum: chunk.checksum,
    ingestedAt,
    chunkIndex: chunk.chunkIndex,
    totalChunks: chunk.totalChunks,
    extractedPolicyIds: [],
    // GitHub issue #264, design D2: what the vector depends on besides the text, so an ingest of the
    // same document with another embedding model is a change, not "unchanged".
    embeddingModel,
    // PRD #108 Milestone 3: first-class, top-level OKF payload fields --
    // sourced from validated `frontmatter` only (never caller-supplied
    // `metadata`, see design.md's collision-risk mitigation), present
    // only when the frontmatter declared them.
    ...okfFields,
    // PRD #108 Milestone 6, design.md Decision 2: version-aware
    // lifecycle. A re-ingestion that supersedes an existing active
    // version ALWAYS writes it as "active" -- the whole point of
    // re-ingesting is for the new content to become current, so a
    // frontmatter-declared lifecycle-state on an update is not
    // honored. A genuine first ingestion (currentActiveVersion === 0)
    // is not a cutover, so it respects whatever buildOkfPayloadFields()
    // derived (the document's own declared/defaulted lifecycle-state,
    // or "active" when there is no frontmatter at all) -- this
    // preserves the pre-Milestone-6 ability to ingest a document as
    // pre-retired (e.g. archival/historical content).
    version,
    lifecycleState:
      currentActiveVersion > 0 ? 'active' : ((okfFields.lifecycleState as string | undefined) ?? 'active'),
    ...(currentActiveVersion > 0 ? { supersedesVersion: currentActiveVersion } : {}),
  };
}

/**
 * Build the first-class, top-level OKF payload fields (PRD #108 Milestone 3)
 * for a Qdrant chunk payload: `domain`, `scope`, `service`, `trustLevel`,
 * `lifecycleState`, `constraints`. Sourced from validated `frontmatter` only
 * -- never from caller-supplied `metadata`, so a caller cannot inject or
 * override these fields (openspec/changes/archive/2026-09-10-okf-qdrant-payload-metadata/
 * design.md's collision-risk mitigation). A field the frontmatter did not
 * declare is omitted entirely (absent, not null) -- matches
 * Frontmatter's own optional-field shape, EXCEPT `trustLevel`/`lifecycleState`,
 * which fall back to their Milestone 2 documented defaults (`authoritative`/
 * `active` -- openspec/specs/okf-frontmatter-schema/spec.md:47-75) when frontmatter is present
 * but the key is undeclared, since
 * those defaults describe the document's *effective* value, not an absent
 * field. Frontmatter-less content (`frontmatter === null`) yields no OKF
 * fields at all.
 */
function buildOkfPayloadFields(frontmatter: Frontmatter | null): Record<string, unknown> {
  if (!frontmatter) return {};

  const fields: Record<string, unknown> = {};
  if (frontmatter.domain !== undefined) fields.domain = frontmatter.domain;
  if (frontmatter.scope !== undefined) fields.scope = frontmatter.scope;
  if (frontmatter.service !== undefined) fields.service = frontmatter.service;
  fields.trustLevel = frontmatter['trust-level'] ?? 'authoritative';
  fields.lifecycleState = frontmatter['lifecycle-state'] ?? 'active';
  if (frontmatter.constraints !== undefined) fields.constraints = frontmatter.constraints;
  return fields;
}

/**
 * Build the plain-text prefix folded into embedding input ahead of
 * `chunk.content` (PRD #108 Milestone 5, design.md Decision 4). Only
 * `domain`/`scope`/`service` are folded — these are topical signals that
 * should influence vector similarity. `trust-level`/`lifecycle-state`
 * describe governance/freshness state, not subject matter, so they are
 * deliberately excluded (design.md's "Alternative considered" for this
 * decision). A field the frontmatter did not declare contributes no line at
 * all — never an empty `field:` line. Frontmatter-less content (or
 * frontmatter with none of these three fields) yields an empty prefix, so
 * embedding input is unchanged from `chunk.content` alone.
 */
function buildEmbeddingInputPrefix(frontmatter: Frontmatter | null): string {
  if (!frontmatter) return '';

  const lines: string[] = [];
  if (frontmatter.domain !== undefined) lines.push(`domain: ${frontmatter.domain}`);
  if (frontmatter.scope !== undefined) lines.push(`scope: ${frontmatter.scope}`);
  if (frontmatter.service !== undefined) lines.push(`service: ${frontmatter.service.join(', ')}`);

  return lines.length > 0 ? `${lines.join('; ')}\n\n` : '';
}

/**
 * The embedding provider, model and dimensions, as `<provider>/<model>/<dimensions>`: what a chunk's
 * vector depends on besides its text and prefix (GitHub issue #264, design D2).
 */
function embeddingModelOf(service: EmbeddingService): string {
  const status = service.getStatus();
  return `${status.provider ?? 'unknown'}/${status.model ?? 'unknown'}/${service.getDimensions()}`;
}

/** Payload keys an ingest sets for the version it writes: two writes of one document differ in them, so they are not compared. */
const PER_VERSION_PAYLOAD_KEYS = ['version', 'ingestedAt', 'lifecycleState', 'supersedesVersion'];

/** A JSON value with every object's keys in order, so two equal values serialize the same. */
function withSortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // Code-unit order, as the default sort, but explicit: a locale-aware order could tie two distinct keys.
    const byCodeUnit = (a: string, b: string): number => {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    };
    return Object.fromEntries(Object.keys(record).sort(byCodeUnit).map((key) => [key, withSortedKeys(record[key])]));
  }
  return value;
}

/** `payload` as stored (a JSON round trip), without the per-version keys, as one comparable string. */
function comparablePayload(payload: Record<string, unknown>): string {
  const stored = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  for (const key of PER_VERSION_PAYLOAD_KEYS) delete stored[key];
  return JSON.stringify(withSortedKeys(stored));
}

/**
 * The version of the uri that already holds exactly what this ingest would write, and its lifecycle
 * state, or `undefined`. The version compared is:
 * - when the uri is settled (exactly one version has a chunk that is not retired): that version
 *   (GitHub issue #264, OpenSpec change skip-unchanged-kb-ingest-and-fail-at-cap, design D1);
 * - when no chunk of the uri is active (a document ingested pre-retired, whose frontmatter declares it
 *   retired): the highest version, the last document written for the uri (GitHub issue #346, OpenSpec
 *   change skip-unchanged-pre-retired-kb-ingest, design D1);
 * - otherwise none (two versions active, or an empty uri), and the ingest writes.
 * The version must have one stored chunk for each new chunk. Each stored chunk must be in the
 * lifecycle state its new chunk would be written in (#346 design D2: so every chunk of the active
 * version is active, and a document that would be written active is never answered by a retired
 * copy), and its payload must equal the new chunk's payload at the same index in everything but the
 * per-version keys: text and checksum, chunk count and order, caller metadata and frontmatter, the
 * OKF fields and the embedding model.
 */
function findUnchangedVersion(
  existing: Array<{ payload: Record<string, unknown> }>,
  candidates: Array<Record<string, unknown>>
): { version: number; lifecycleState: 'active' | 'retired' } | undefined {
  const activeVersions = new Set(existing.filter((chunk) => chunkLifecycleState(chunk) === 'active').map(chunkVersion));
  let version: number;
  if (activeVersions.size === 1) [version] = activeVersions;
  else if (activeVersions.size === 0 && existing.length > 0) version = Math.max(...existing.map(chunkVersion));
  else return undefined;
  const stored = existing.filter((chunk) => chunkVersion(chunk) === version);
  if (stored.length !== candidates.length) return undefined;
  const byIndex = new Map(stored.map((chunk) => [chunk.payload.chunkIndex, chunk]));
  const same = candidates.every((candidate) => {
    const chunk = byIndex.get(candidate.chunkIndex);
    return (
      chunk !== undefined &&
      chunkLifecycleState(chunk) === candidate.lifecycleState &&
      comparablePayload(chunk.payload) === comparablePayload(candidate)
    );
  });
  return same ? { version, lifecycleState: activeVersions.size === 1 ? 'active' : 'retired' } : undefined;
}

/** Log once per ingest when the uri holds more than `URI_POINTS_WARN_THRESHOLD` points (GitHub issue #264, design D4). */
function warnIfUriIsLarge(uri: string, chunks: Array<{ payload: Record<string, unknown> }>, logger: Logger, requestId: string): void {
  if (chunks.length <= URI_POINTS_WARN_THRESHOLD) return;
  const logUri = boundedUri(uri);
  logger.warn('The uri holds many stored points: its retired versions are never removed (GitHub issue #264)', {
    requestId,
    uri: logUri,
    points: chunks.length,
    versions: new Set(chunks.map(chunkVersion)).size,
    warnAbovePoints: URI_POINTS_WARN_THRESHOLD,
    readLimit: URI_QUERY_LIMIT,
  });
}

/**
 * The fields an ingest that wrote nothing adds to its answer, for a layer that builds its own answer
 * from the ingest's (the REST API's `data`), or none: `unchanged` with the active version that holds
 * the document (GitHub issue #264, design D1), or with the retired version that holds a pre-retired
 * one (GitHub issue #346, design D3).
 */
export function unchangedIngestFields(result: object): { unchanged?: true; activeVersion?: number; retiredVersion?: number } {
  const { unchanged, activeVersion, retiredVersion } = result as { unchanged?: unknown; activeVersion?: unknown; retiredVersion?: unknown };
  if (unchanged !== true) return {};
  if (typeof activeVersion === 'number') return { unchanged: true, activeVersion };
  if (typeof retiredVersion === 'number') return { unchanged: true, retiredVersion };
  return {};
}

export async function ingestKnowledgeDocument(
  args: KnowledgeIngestInput,
  logger: Logger,
  requestId: string
): Promise<IngestResponse | ReturnType<typeof createErrorResponse>> {
  const { content, uri, metadata } = args;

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

  if (!isPluginInitialized()) {
    return createErrorResponse('Plugin system not available', {
      operation: 'ingest',
      hint: 'The agentic-tools plugin must be running for knowledge base operations',
    });
  }

  const embeddingService = new EmbeddingService();
  if (!embeddingService.isAvailable()) {
    const status = embeddingService.getStatus();
    return createErrorResponse('Embedding service not available', {
      operation: 'ingest',
      reason: status.reason,
      hint: 'Set OPENAI_API_KEY to enable OpenAI embeddings. This is separate from AI_PROVIDER (for example, AI_PROVIDER=deepseek can still use OPENAI_API_KEY for embeddings).',
    });
  }

  // Every log line of the ingest writes this, never `uri` (GitHub issue #633): a uri has no length of its own.
  const logUri = boundedUri(uri);

  logger.info('Starting document ingestion', {
    requestId,
    uri: logUri,
    contentSize: Buffer.byteLength(content, 'utf8'),
    hasMetadata: !!metadata,
  });

  try {
    let frontmatter: Frontmatter | null;
    let body: string;
    try {
      ({ frontmatter, body } = splitFrontmatter(content));
    } catch (error) {
      if (error instanceof FrontmatterParseError) {
        const message = invalidFrontmatterMessage(uri);
        logger.error('Invalid frontmatter in document', new Error(message), { requestId, uri: logUri });
        return createErrorResponse(message, { operation: 'ingest' });
      }
      throw error;
    }

    if (!body.trim()) {
      return createErrorResponse('Document body is empty after stripping frontmatter — nothing to ingest', {
        operation: 'ingest',
        uri,
      });
    }

    if (frontmatter) {
      const validationErrors = validateFrontmatter(frontmatter);
      if (validationErrors.length > 0) {
        const message = invalidFrontmatterMessage(uri, validationErrors);
        logger.error('Frontmatter failed OKF schema validation', new Error(message), {
          requestId,
          uri: logUri,
          validationErrors,
        });
        return createErrorResponse(message, { operation: 'ingest', validationErrors });
      }
    }

    // PRD #108 Milestone 6, design.md Decision 2: the previous version's chunks
    // stay live until the new version's write is confirmed complete. GitHub issue
    // #246 (OpenSpec change guard-concurrent-kb-ingest-versions, design D1): the
    // version this ingest writes is CLAIMED, not just derived. A read followed by
    // a write let two ingests of one uri pick the same number, write the same
    // point IDs and overwrite each other (a lost update, or a blend of both
    // documents). The claim is the first chunk, stored with `ifAbsent`: the plugin
    // creates that point for exactly one of the ingests that picked a number, and
    // the others re-read and pick the next one. Chunk IDs contain the version, so
    // once a version is claimed nobody else writes a point of it.
    //
    // The number to try is one above the highest version of ANY existing point of
    // the uri -- active or retired -- so it never collides with an existing point
    // (codex review CR-001, PR #140: after a rollback the active version can be
    // OLDER than versions that still physically exist as retired, and
    // vector_store is upsert-by-ID). A point with no `version` field counts as
    // version 1 (design.md Decision 4); 0 means "no existing points at all", so
    // `highest + 1` comes out as 1 for a genuine first ingestion.
    //
    // `supersedesVersion` records which version this write directly replaces as
    // the *active* one -- always derived from the active chunks only, and distinct
    // from the new version number. 0 means nothing is active (a genuine first
    // ingestion, or a uri whose prior versions are all retired).
    const okfFields = buildOkfPayloadFields(frontmatter);
    const embeddingInputPrefix = buildEmbeddingInputPrefix(frontmatter);
    const ingestedAt = new Date().toISOString();
    const embeddingModel = embeddingModelOf(embeddingService);
    const payloadOf = (chunk: PluginChunkResult, version: number, currentActiveVersion: number) =>
      buildChunkPayload(chunk, { uri, metadata, frontmatter, okfFields, ingestedAt, embeddingModel, version, currentActiveVersion });
    // A lost claim re-chunks at the next version (the IDs change, the content does
    // not), so each chunk's embedding is computed once per call, not once per attempt.
    const embeddingsByChunk = new Map<number, number[]>();
    const embeddingOf = async (chunk: PluginChunkResult): Promise<number[]> => {
      const cached = embeddingsByChunk.get(chunk.chunkIndex);
      if (cached) return cached;
      logger.debug('Generating embedding for chunk', {
        requestId,
        chunkId: chunk.id,
        chunkIndex: chunk.chunkIndex,
      });
      // PRD #108 Milestone 5, design.md Decision 4: fold high-signal OKF
      // fields into embedding input only -- chunk.content itself (stored in
      // the payload below) is unchanged.
      const embedding = await embeddingService.generateEmbedding(`${embeddingInputPrefix}${chunk.content}`);
      embeddingsByChunk.set(chunk.chunkIndex, embedding);
      return embedding;
    };

    let claimed:
      | {
          version: number;
          chunks: PluginChunkResult[];
          currentActiveVersion: number;
          /** The existing points of the uri as read by the attempt that won the claim. */
          existingChunks: Array<{ id: string; payload: Record<string, unknown> }>;
        }
      | undefined;
    const written: Array<{ id: string; payload: Record<string, unknown> }> = [];
    const chunkIds: string[] = [];
    let collectionInitialized = false;

    for (let attempt = 1; attempt <= MAX_VERSION_CLAIM_ATTEMPTS && !claimed; attempt++) {
      // A read at the cap may be missing points, so the version derived from it could exist: it throws (GitHub issue #264).
      const existingChunks = await queryChunksByUri(uri, logger, requestId);
      if (attempt === 1) warnIfUriIsLarge(uri, existingChunks, logger, requestId);
      const activeChunks = existingChunks.filter((chunk) => chunkLifecycleState(chunk) === 'active');
      const highestExistingVersion =
        existingChunks.length > 0 ? Math.max(...existingChunks.map((chunk) => chunkVersion(chunk))) : 0;
      const newVersion = highestExistingVersion + 1;
      const currentActiveVersion =
        activeChunks.length > 0 ? Math.max(...activeChunks.map((chunk) => chunkVersion(chunk))) : 0;

      logger.debug('Calling knowledge_chunk plugin tool', {
        requestId,
        uri: logUri,
        hasFrontmatter: frontmatter !== null,
        version: newVersion,
        attempt,
      });
      const chunkResponse = await invokePluginTool(PLUGIN_NAME, 'knowledge_chunk', {
        content: body,
        uri,
        version: newVersion,
      });

      if (!chunkResponse.success) {
        const error = chunkResponse.error as { message?: string } | undefined;
        return pluginFailure(logger, error?.message || 'Chunking failed', PLUGIN_FAILURES.chunk, { requestId, uri: logUri });
      }

      const chunkResult = chunkResponse.result as {
        success: boolean;
        data?: {
          chunks: PluginChunkResult[];
          totalChunks: number;
          uri: string;
        };
        error?: string;
        message: string;
      };

      if (!chunkResult.success || !chunkResult.data) {
        return pluginFailure(logger, chunkResult.error || chunkResult.message, PLUGIN_FAILURES.chunk, { requestId, uri: logUri });
      }

      const { chunks, totalChunks } = chunkResult.data;
      if (totalChunks === 0) {
        logger.info('Empty content - no chunks created', { requestId, uri: logUri });
        return {
          success: true,
          operation: 'ingest',
          chunksCreated: 0,
          chunkIds: [],
          uri,
          message: 'Empty or whitespace-only content - no chunks created',
        };
      }

      // GitHub issue #264 (design D1): when the active version already holds exactly this document,
      // write nothing; GitHub issue #346: likewise when no version is active and the highest version
      // holds this pre-retired document. Decided from this attempt's read, so a lost claim decides
      // again from its re-read.
      const unchangedVersion = findUnchangedVersion(
        existingChunks,
        chunks.map((chunk) => payloadOf(chunk, newVersion, currentActiveVersion))
      );
      if (unchangedVersion?.lifecycleState === 'active') {
        logger.info('Document unchanged: its active version already holds this content and metadata; nothing was written', {
          requestId,
          uri: logUri,
          activeVersion: unchangedVersion.version,
          chunks: chunks.length,
          attempt,
        });
        return {
          success: true,
          operation: 'ingest',
          chunksCreated: 0,
          chunkIds: [],
          uri,
          unchanged: true,
          activeVersion: unchangedVersion.version,
          message: `Document unchanged: version ${unchangedVersion.version} is already active with the same content and metadata; nothing was written`,
        };
      }
      if (unchangedVersion?.lifecycleState === 'retired') {
        logger.info(
          'Document unchanged: its retired version already holds this content and metadata, and no version of the uri is active; nothing was written',
          { requestId, uri: logUri, retiredVersion: unchangedVersion.version, chunks: chunks.length, attempt }
        );
        return {
          success: true,
          operation: 'ingest',
          chunksCreated: 0,
          chunkIds: [],
          uri,
          unchanged: true,
          retiredVersion: unchangedVersion.version,
          message: `Document unchanged: version ${unchangedVersion.version} already holds the same content and metadata, retired as the document declares; nothing was written`,
        };
      }

      if (!collectionInitialized) {
        const vectorSize = embeddingService.getDimensions();
        logger.debug('Initializing knowledge collection via plugin', { requestId, vectorSize });
        const initResponse = await invokePluginTool(PLUGIN_NAME, 'collection_initialize', {
          collection: KNOWLEDGE_COLLECTION,
          vectorSize,
          createTextIndex: true,
        });

        if (!initResponse.success) {
          const error = initResponse.error as { message?: string } | undefined;
          return pluginFailure(logger, error?.message || 'Collection initialization failed', PLUGIN_FAILURES.initialize, { requestId });
        }
        collectionInitialized = true;
      }

      // The claim: this version is ours only if its first chunk did not exist.
      const firstChunk = chunks[0];
      const firstPayload = payloadOf(firstChunk, newVersion, currentActiveVersion);
      const claimResponse = await invokePluginTool(PLUGIN_NAME, 'vector_store', {
        collection: KNOWLEDGE_COLLECTION,
        id: firstChunk.id,
        embedding: await embeddingOf(firstChunk),
        payload: firstPayload,
        ifAbsent: true,
      });

      const claimFailure = storeFailureMessage(claimResponse);
      if (claimFailure !== undefined) {
        // Nothing of this attempt was stored, so there is nothing to roll back.
        return pluginFailure(logger, claimFailure, PLUGIN_FAILURES.store, { requestId, chunkId: firstChunk.id });
      }

      const created = (claimResponse as { result?: { data?: { created?: unknown } } }).result?.data?.created;
      if (created === true) {
        claimed = { version: newVersion, chunks, currentActiveVersion, existingChunks };
        written.push({ id: firstChunk.id, payload: firstPayload });
        chunkIds.push(firstChunk.id);
        logger.debug('Claimed version for ingest', { requestId, uri: logUri, version: newVersion, attempt });
      } else if (created === false) {
        // A concurrent ingest of the same uri claimed this number first: re-read, take the next one.
        logger.info('Version claim lost to a concurrent ingest; deriving the next version', {
          requestId,
          uri: logUri,
          version: newVersion,
          attempt,
        });
      } else {
        // The plugin answered without saying whether it created the point: it ignored `ifAbsent` and
        // upserted. Carrying on would silently run without the guard (design D6), so fail closed.
        const message =
          'Failed to claim a version: the agentic-tools plugin did not report whether the first chunk was created, ' +
          'so it does not support insert-if-absent (vector_store ifAbsent). ' +
          'Upgrade the agentic-tools plugin to the same version as the server.';
        logger.error('Plugin does not support insert-if-absent', new Error(message), {
          requestId,
          uri: logUri,
          chunkId: firstChunk.id,
        });
        return createErrorResponse(message, { operation: 'ingest', error: message });
      }
    }

    if (!claimed) {
      const message =
        `Could not claim a version for this document: other ingests of the same uri claimed the version ` +
        `it derived on all ${MAX_VERSION_CLAIM_ATTEMPTS} attempts. Nothing was stored; retry the ingest.`;
      logger.warn('Version claim lost on every attempt', { requestId, uri: logUri, attempts: MAX_VERSION_CLAIM_ATTEMPTS });
      return createErrorResponse(message, {
        operation: 'ingest',
        code: INGEST_VERSION_CONFLICT,
        uri,
        attempts: MAX_VERSION_CLAIM_ATTEMPTS,
      });
    }

    const { version: newVersion, chunks, currentActiveVersion } = claimed;

    // The remaining chunks are plain upserts: every ID carries the claimed version, so
    // no other ingest writes them.
    for (const chunk of chunks.slice(1)) {
      const embedding = await embeddingOf(chunk);
      const payload = payloadOf(chunk, newVersion, currentActiveVersion);

      logger.debug('Storing chunk via plugin', {
        requestId,
        chunkId: chunk.id,
        chunkIndex: chunk.chunkIndex,
        totalChunks: chunk.totalChunks,
      });

      const storeResponse = await invokePluginTool(PLUGIN_NAME, 'vector_store', {
        collection: KNOWLEDGE_COLLECTION,
        id: chunk.id,
        embedding,
        payload,
      });

      const storeFailure = storeFailureMessage(storeResponse);
      if (storeFailure !== undefined) {
        // PRD #108 Milestone 6, design.md Decision 2 step 4: a partial
        // failure rolls back only this attempt's own new-version points --
        // the previous version (if any) was never touched, so it is left
        // exactly as it was. Every ID in `chunkIds` is this ingest's own (the
        // claimed version's IDs are written by nobody else), so this can no
        // longer delete another ingest's points.
        logger.info('Rolling back partially-written new version after store failure', {
          requestId,
          uri: logUri,
          newVersion,
          chunkIdsToRollBack: chunkIds.length,
        });
        for (const writtenId of chunkIds) {
          await invokePluginTool(PLUGIN_NAME, 'vector_delete', {
            collection: KNOWLEDGE_COLLECTION,
            id: writtenId,
          });
        }

        return pluginFailure(logger, storeFailure, PLUGIN_FAILURES.store, { requestId, chunkId: chunk.id });
      }

      written.push({ id: chunk.id, payload });
      chunkIds.push(chunk.id);
    }

    // Cutover (OpenSpec change guard-concurrent-kb-ingest-versions, design D2). PRD #108
    // Milestone 6, design.md Decision 2 step 3: only after every new-version point has
    // been stored does anything get retired, never leaving a window with zero active
    // chunks. The decision is made from a FRESH read of the uri: the read from the start
    // of this ingest is stale by now, and other ingests of the uri may have claimed or
    // finished versions since. The highest complete version wins. GitHub issue #263: the
    // read and the flips are guarded, and an ingest whose version was retired while it was
    // being stored stands down (`runCutover`).
    const cutover = await runCutover(uri, newVersion, written, claimed.existingChunks, logger, requestId);

    if (cutover.kind === 'superseded') {
      // Another version is current, and this one must not be. This ingest's own chunks are set
      // to retired (never deleted: the document stays restorable by rollback); everything else
      // is the other operation's to finish.
      logger.warn(
        cutover.rolledBack
          ? 'Ingest stood down: its version was retired while it was being stored (a rollback of the uri ran meanwhile), so its cutover would undo that'
          : 'Ingest superseded by a concurrent ingest of the same uri',
        { requestId, uri: logUri, version: newVersion, currentVersion: cutover.currentVersion }
      );
      if (!cutover.retired) {
        logger.warn('Could not retire all of the superseded ingest\'s own chunks', {
          requestId,
          uri: logUri,
          version: newVersion,
          currentVersion: cutover.currentVersion,
          chunksNotRetired: cutover.chunksNotRetired,
        });
      }
      return createErrorResponse(
        cutover.rolledBack
          ? `This document was stored as version ${newVersion}, but that version was retired while it was being ` +
              `stored (a rollback of the same uri ran meanwhile), and version ${cutover.currentVersion} is the current version. ` +
              'Submit the document again if it should replace that version.'
          : `This document was stored as version ${newVersion}, but a concurrent ingest of the same uri ` +
              `completed version ${cutover.currentVersion} first and is the current version. ` +
              'Submit the document again if it should replace that version.',
        {
          operation: 'ingest',
          code: INGEST_SUPERSEDED,
          uri,
          version: newVersion,
          currentVersion: cutover.currentVersion,
          retired: cutover.retired,
        }
      );
    }

    if (cutover.chunksNotRetired > 0) {
      // Not an error of this ingest: its version is stored and correct, and a stuck retirement is the
      // accepted brief window of the lifecycle design (two versions active until the cutover reconciler,
      // GitHub issue #242, or the next ingest of this uri retires them). It is logged, not silent.
      logger.warn('Cutover could not retire all lower active chunks; the next ingest of this uri retires them', {
        requestId,
        uri: logUri,
        version: newVersion,
        chunksNotRetired: cutover.chunksNotRetired,
      });
    }

    logger.info('Document ingestion completed', {
      requestId,
      uri: logUri,
      chunksCreated: chunkIds.length,
      version: newVersion,
      supersedesVersion: currentActiveVersion > 0 ? currentActiveVersion : undefined,
    });

    return {
      success: true,
      operation: 'ingest',
      chunksCreated: chunkIds.length,
      chunkIds,
      uri,
      message: `Successfully ingested document into ${chunkIds.length} chunks`,
    };
  } catch (error) {
    if (error instanceof KnowledgeUriReadCappedError) {
      // Only the read before a claim can throw it (the cutover's re-read falls back), so nothing of this ingest is stored.
      logger.warn('Document ingestion refused: the read of the uri reached its limit', { requestId, uri: logUri, readLimit: URI_QUERY_LIMIT, reason: error.message });
      return uriReadCappedResponse(error, 'ingest', 'Nothing was stored.');
    }
    // GitHub issue #375: the exception's text is logged only. `error.error` (which the REST ingest route forwards and the
    // Job worker prints as its result) keeps its place, as a fixed text naming the requestId.
    logUnexpectedError(logger, 'Document ingestion failed', error, { requestId, uri: logUri });
    return createErrorResponse('Document ingestion failed', {
      operation: 'ingest',
      error: unexpectedErrorMessage('ingesting the document', requestId),
    });
  }
}

type KnowledgeChunk = { id: string; payload: Record<string, unknown> };

/** What the cutover decided from one read of the uri, and the chunks it retires for it. */
type CutoverDecision =
  | { kind: 'superseded'; currentVersion: number; rolledBack: boolean; retire: KnowledgeChunk[] }
  | { kind: 'complete'; retire: KnowledgeChunk[] };

type CutoverOutcome =
  | { kind: 'superseded'; currentVersion: number; rolledBack: boolean; retired: boolean; chunksNotRetired: number }
  | { kind: 'complete'; chunksNotRetired: number };

/**
 * The version that is current when an ingest stands down (design D4): the highest complete version
 * other than its own that has an active chunk, or, when none is complete, the highest that has one.
 */
function currentVersionBeside(chunks: KnowledgeChunk[], ownVersion: number): number | undefined {
  const byVersion = new Map<number, KnowledgeChunk[]>();
  for (const chunk of chunks) {
    const version = chunkVersion(chunk);
    if (version !== ownVersion) byVersion.set(version, [...(byVersion.get(version) ?? []), chunk]);
  }
  const active = [...byVersion.entries()]
    .filter(([, group]) => group.some((chunk) => chunkLifecycleState(chunk) === 'active'))
    .sort(([left], [right]) => right - left);
  return (active.find(([, group]) => isVersionComplete(group)) ?? active[0])?.[0];
}

/**
 * Decide the cutover from one read of the uri (OpenSpec changes guard-concurrent-kb-ingest-versions,
 * design D2, and make-kb-lifecycle-flips-conditional, design D4). In order:
 * - a higher version is complete and active: superseded by a concurrent ingest, retire its own chunks;
 * - a chunk it stored as active is retired now and another version has an active chunk: its version
 *   was retired while it was being stored (a rollback ran meanwhile), so it stands down: it retires
 *   its own chunks that are still active and nothing else;
 * - it stored nothing as active (a pre-retired first ingest): it retires nothing;
 * - otherwise it retires every active chunk of a lower version.
 */
function decideCutover(
  latest: KnowledgeChunk[],
  newVersion: number,
  written: KnowledgeChunk[],
  ownStoredActive: Set<string>
): CutoverDecision {
  const supersedingVersion = findSupersedingVersion(latest, newVersion);
  if (supersedingVersion !== undefined) {
    // GitHub issue #283: its own chunks that this read shows retired already (the higher version's cutover
    // retired them) are not flipped again. A flip that changes nothing still replaces the guard token, so it
    // would refuse that cutover's next write for no reason.
    const retiredNow = new Set(latest.filter((chunk) => chunkLifecycleState(chunk) === 'retired').map((chunk) => chunk.id));
    return { kind: 'superseded', currentVersion: supersedingVersion, rolledBack: false, retire: written.filter((chunk) => !retiredNow.has(chunk.id)) };
  }

  const ownRetiredSinceStored = latest.some((chunk) => ownStoredActive.has(chunk.id) && chunkLifecycleState(chunk) === 'retired');
  const currentVersion = ownRetiredSinceStored ? currentVersionBeside(latest, newVersion) : undefined;
  if (currentVersion !== undefined) {
    const ownStillActive = latest.filter((chunk) => chunkVersion(chunk) === newVersion && chunkLifecycleState(chunk) === 'active');
    return { kind: 'superseded', currentVersion, rolledBack: true, retire: ownStillActive };
  }

  if (ownStoredActive.size === 0) {
    return { kind: 'complete', retire: [] };
  }
  // Retire every active version LOWER than this one, including one another ingest is still storing; never a higher one.
  return {
    kind: 'complete',
    retire: latest.filter((chunk) => chunkVersion(chunk) < newVersion && chunkLifecycleState(chunk) === 'active'),
  };
}

/** The ids of the chunks one read of a uri shows active. */
function activeChunkIds(chunks: KnowledgeChunk[]): Set<string> {
  return new Set(chunks.filter((chunk) => chunkLifecycleState(chunk) === 'active').map((chunk) => chunk.id));
}

/**
 * Whether the uri moved toward one active version between two reads (GitHub issue #283, OpenSpec change
 * close-concurrent-cutover-two-active): fewer chunks are active now, and every chunk active now was active
 * before. Only retirements (or deletes) happened in between, which is what another cutover, the reconciler or
 * the retire step of a rollback does; an activation or a newly stored chunk is not this.
 */
function movedTowardOneVersion(before: Set<string>, now: Set<string>): boolean {
  return now.size < before.size && [...now].every((id) => before.has(id));
}

/**
 * Read the uri again and cut over to `newVersion` (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D3). The read is made with the plugin's write guard and
 * every flip carries it, so a flip planned from a state another lifecycle operation has since changed
 * is refused; the cutover then reads again and decides again, at most `MAX_LIFECYCLE_ATTEMPTS` times,
 * after which its last decision stands with the flips it could not make. A read again after a refusal
 * does not count as one of those attempts when the uri moved toward one active version since the read
 * before it (`movedTowardOneVersion`, GitHub issue #283): the refusal came from another operation's
 * retirement, which two overlapping cutovers make of each other, and counting it let the loser give up
 * with its flips not made (two versions active). Such reads cannot repeat more often than there are
 * active chunks, since each one sees fewer. Every flip is a payload-only
 * update that never brings back a chunk deleted after the read (GitHub issue #278, OpenSpec change
 * stop-lifecycle-flips-recreating-deleted-chunks, design D3): such a chunk is not counted as one the
 * cutover could not retire. Against a plugin older than the server (a read without a guard token, or
 * a flip answered with UNKNOWN_TOOL) no flip is made, with one warning: such a plugin's only flip is
 * an upsert, which can recreate a deleted chunk, so the decision stands with its flips not made and
 * the reconciler or the next ingest retires the lower version once the plugin is updated (design D4).
 * A guarded flip the plugin made without the guard carries on without it. A failed re-read falls back
 * to the read from the start of the ingest, unguarded, and is not an error.
 */
async function runCutover(
  uri: string,
  newVersion: number,
  written: KnowledgeChunk[],
  startChunks: KnowledgeChunk[],
  logger: Logger,
  requestId: string
): Promise<CutoverOutcome> {
  const logUri = boundedUri(uri);
  const ownStoredActive = new Set(written.filter((chunk) => chunkLifecycleState(chunk) === 'active').map((chunk) => chunk.id));
  let useGuard = true;
  const stopGuarding = () => {
    useGuard = false;
    logger.warn(`${UNGUARDED_PLUGIN_MESSAGE}: the ingest cutover runs without the guard`, { requestId, uri: logUri, version: newVersion });
  };
  const freshRead = async (): Promise<{ chunks: KnowledgeChunk[]; guard?: LifecycleGuard; olderPlugin: boolean }> => {
    try {
      if (!useGuard) return { chunks: await queryChunksByUri(uri, logger, requestId), olderPlugin: false };
      const read = await queryChunksByUriGuarded(uri, logger, requestId);
      // No guard token: the plugin is older than the guard, so older than the payload-only update too.
      return { ...read, olderPlugin: !read.guard };
    } catch (error) {
      // The new version is already stored and correct: a failed re-read must not turn a
      // finished ingest into an error, so fall back to what was read before it started. A re-read
      // that reached the cap is one (GitHub issue #264): the read from the start was below it.
      logger.warn('Could not re-read the uri before the cutover; using the read from the start of the ingest', {
        requestId,
        uri: logUri,
        version: newVersion,
        reason: error instanceof Error ? error.message : String(error),
      });
      return { chunks: startChunks, olderPlugin: false };
    }
  };
  /** The decision stands with `flipped` of its flips made and the rest not made. */
  const standsWith = (decision: CutoverDecision, flipped: number): CutoverOutcome => {
    const notRetired = decision.retire.length - flipped;
    return decision.kind === 'superseded'
      ? { kind: 'superseded', currentVersion: decision.currentVersion, rolledBack: decision.rolledBack, retired: notRetired === 0, chunksNotRetired: notRetired }
      : { kind: 'complete', chunksNotRetired: notRetired };
  };
  const olderPlugin = (decision: CutoverDecision, flipped: number): CutoverOutcome => {
    const notFlipped = decision.retire.length - flipped;
    logger.warn(
      `${PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE}: the ingest cutover makes no lifecycle flip` +
        (notFlipped > 0
          ? ', so the chunks it would retire stay active until the plugin is updated and the cutover reconciler, or the next ingest of this uri, retires them'
          : ' (it had none to make this time)'),
      { requestId, uri: logUri, version: newVersion, chunksNotFlipped: notFlipped }
    );
    return standsWith(decision, flipped);
  };

  let decision: CutoverDecision = { kind: 'complete', retire: [] };
  let attempt = 0;
  let activeBefore: Set<string> | undefined;
  while (attempt < MAX_LIFECYCLE_ATTEMPTS) {
    const read = await freshRead();
    const activeNow = activeChunkIds(read.chunks);
    if (activeBefore !== undefined && movedTowardOneVersion(activeBefore, activeNow)) {
      logger.info('The uri moved toward one active version since the refused write was planned; this read does not count as a cutover attempt', {
        requestId,
        uri: logUri,
        version: newVersion,
        attempt,
        activeChunks: activeNow.size,
      });
    } else {
      attempt += 1;
    }
    activeBefore = activeNow;
    decision = decideCutover(read.chunks, newVersion, written, ownStoredActive);
    if (read.olderPlugin) return olderPlugin(decision, 0);
    let flipped = 0;
    try {
      const { notUpdated } =
        decision.retire.length > 0
          ? await setChunksLifecycleState(decision.retire, 'retired', logger, requestId, {
              ...(read.guard ? { guard: read.guard } : {}),
              onUpdated: () => {
                flipped += 1;
              },
            })
          : { notUpdated: 0 };
      // A chunk deleted after the read (GitHub issue #278) is neither flipped nor "not retired".
      return decision.kind === 'superseded'
        ? { kind: 'superseded', currentVersion: decision.currentVersion, rolledBack: decision.rolledBack, retired: notUpdated === 0, chunksNotRetired: notUpdated }
        : { kind: 'complete', chunksNotRetired: notUpdated };
    } catch (error) {
      if (error instanceof LifecycleWriteConflictError) {
        logger.info('A cutover write was refused: another lifecycle operation wrote the uri after it was read; reading it again', {
          requestId,
          uri: logUri,
          version: newVersion,
          attempt,
        });
        continue;
      }
      if (error instanceof LifecycleGuardUnsupportedError) {
        stopGuarding();
        continue;
      }
      if (error instanceof LifecyclePayloadUpdateUnsupportedError) {
        return olderPlugin(decision, flipped);
      }
      throw error;
    }
  }

  logger.warn('The cutover lost every attempt to other lifecycle writes of the uri; its last decision stands, with the flips it could not make', {
    requestId,
    uri: logUri,
    version: newVersion,
    attempts: MAX_LIFECYCLE_ATTEMPTS,
    decision: decision.kind,
  });
  return standsWith(decision, 0);
}

export async function deleteKnowledgeByUri(args: {
  uri: string;
  logger: Logger;
  requestId: string;
}): Promise<DeleteByUriResponse | ReturnType<typeof createErrorResponse>> {
  const { uri, logger, requestId } = args;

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
      uri,
      chunksDeleted: deletedCount,
    });

    return {
      success: true,
      operation: 'deleteByUri',
      uri,
      chunksDeleted: deletedCount,
      message: deletedCount > 0
        ? `Successfully deleted ${deletedCount} chunks for URI`
        : 'No chunks found for URI',
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('DeleteByUri operation failed', error as Error, { requestId, uri });
    return createErrorResponse('Delete operation failed', {
      operation: 'deleteByUri',
      error: errorMessage,
    });
  }
}

/**
 * Validate a knowledge-base source identifier (e.g. the :sourceIdentifier
 * path param on DELETE/POST /api/v1/knowledge/source/:id routes).
 */
export function validateSourceId(sourceId: string): { valid: boolean; error?: string } {
  if (!sourceId.trim() || !/^[a-zA-Z0-9\-_]+$/.test(sourceId)) {
    return { valid: false, error: 'sourceId must be alphanumeric with hyphens and underscores only' };
  }
  return { valid: true };
}

/**
 * Build the response body for POST /api/v1/knowledge/source/:id/reingest.
 * Job creation is not implemented — see handleKnowledgeReingest in rest-api.ts.
 */
export function buildKnowledgeReingestResponse(
  sourceId: string,
  deletedChunks: number
): { sourceId: string; jobStatus: 'not_implemented'; deletedChunks: number; message: string } {
  return {
    sourceId,
    jobStatus: 'not_implemented',
    deletedChunks,
    message:
      'KB chunks for this source were deleted. Re-ingestion job creation is not yet implemented — ' +
      'trigger re-ingestion separately (e.g. via the knowledgeSync CronJob or a manual ingest call).',
  };
}

interface SimilarDocForDedup {
  uri: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

export type ExactUriMatchDecision =
  | { action: 'proceed' }
  | { action: 'upsert' }
  | { action: 'reject'; code: 'DUPLICATE_URI'; message: string; details: Record<string, unknown> };

/**
 * Decide what to do about an exact URI match found by the pre-ingest
 * similarity search on POST/PUT /api/v1/knowledge. A non-PUT exact match is
 * rejected; a PUT exact match is an upsert (caller deletes the old chunks
 * before ingesting). Pure decision logic only — does not perform the delete.
 *
 * Independent from evaluateContentSimilarity: the real handler runs the
 * content-similarity check even after a successful PUT upsert, so callers
 * must call both, not treat 'upsert' as a terminal outcome.
 */
export function evaluateExactUriMatch(params: {
  uri: string;
  isPut: boolean;
  similarDocs: SimilarDocForDedup[];
}): ExactUriMatchDecision {
  const { uri, isPut, similarDocs } = params;

  const exactMatch = similarDocs.find((doc) => doc.uri === uri);
  if (!exactMatch) {
    return { action: 'proceed' };
  }
  if (isPut) {
    return { action: 'upsert' };
  }
  return {
    action: 'reject',
    code: 'DUPLICATE_URI',
    message: 'Document with this URI already exists in knowledge base',
    details: {
      existingUri: uri,
      suggestion: 'Use PUT to update the existing document, or provide a different URI',
    },
  };
}

export type ContentSimilarityDecision =
  | { action: 'proceed' }
  | { action: 'reject'; code: 'DUPLICATE_CONTENT'; message: string; details: Record<string, unknown> };

/**
 * Decide whether any document other than an exact-URI match is similar
 * enough to reject this ingest as duplicate content. Pure decision logic —
 * `similarDocs` scores come from the vector search's own similarity score.
 */
export function evaluateContentSimilarity(params: {
  uri: string;
  similarDocs: SimilarDocForDedup[];
  similarityThreshold: number;
}): ContentSimilarityDecision {
  const { uri, similarDocs, similarityThreshold } = params;

  const otherDocs = similarDocs.filter((doc) => doc.uri !== uri);
  const highestSimilarity = otherDocs.length > 0 ? Math.max(...otherDocs.map((doc) => doc.score || 0)) : 0;

  if (highestSimilarity <= similarityThreshold) {
    return { action: 'proceed' };
  }

  const mostSimilar = otherDocs.find((doc) => doc.score === highestSimilarity);
  return {
    action: 'reject',
    code: 'DUPLICATE_CONTENT',
    message: `Similar document already exists (${Math.round(highestSimilarity * 100)}% match)`,
    details: {
      similarity: highestSimilarity,
      existingDocument: {
        uri: mostSimilar?.uri,
        ingestedAt: mostSimilar?.metadata?.ingestedAt as string | undefined,
        metadata: mostSimilar?.metadata,
      },
      suggestion:
        `This content is ${Math.round(highestSimilarity * 100)}% similar to "${mostSimilar?.uri}". ` +
        'Options: (1) Use the existing URI if same document, (2) Provide different content if genuinely different, ' +
        '(3) Delete the old document first if this is an intentional replacement',
    },
  };
}
