/**
 * Knowledge cutover reconciler
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover. A cutover can stop with two
 * versions of one uri active: the ingest's fresh re-read or a retire failed (and the ingest still
 * returned success), a superseded writer could not retire itself, or a writer died half way. Search
 * then returns chunks of both versions until another ingest of that uri happens to repair it. This
 * module repairs it without waiting: a uri converges to exactly one active version, the highest
 * COMPLETE one that still has a non-retired chunk.
 *
 * It only ever RETIRES (a lifecycleState flip through `setChunksLifecycleState`, the mechanism the
 * ingest cutover and rollback use). It never deletes a point, never sets a chunk active, never
 * writes the winner or an already retired chunk, and never retires a version that may still be
 * written: an incomplete version is retired only when it is old enough to be presumed dead (design
 * D4). The ingest path does not call it, so nothing here can turn a successful ingest into an error.
 * It runs as the CronJob worker src/jobs/knowledge-reconcile-worker.ts.
 *
 * Beside a rollback or another cutover (design D6, GitHub review CR-001, GitHub issue #263): a uri
 * whose winner already has a retired chunk is left alone (a rollback in flight or stopped half way),
 * and each chunk is re-checked against a fresh read of the uri right before it is written. That read
 * is made with the plugin's write guard and the write carries its token (OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D3), so a write is refused once another lifecycle
 * operation has written the uri since the re-check, and the run stops. Against a plugin that cannot
 * guard the run writes nothing for the uri (`unguarded-plugin`). A run that leaves no active chunk
 * (possible only through a write the plugin made without the guard) fails loudly. The guard is atomic
 * within one plugin process (design D6 of that change).
 *
 * Each write is a payload-only update that never brings back a chunk deleted after the re-check
 * (GitHub issue #278, OpenSpec change stop-lifecycle-flips-recreating-deleted-chunks): a chunk found
 * deleted is counted neither as retired nor as not retired, and the run stops as changed
 * concurrently. A plugin without that update (older than the server) writes nothing, and the run
 * skips the uri as `unguarded-plugin`.
 *
 * The sweep finds its uris by reading every page of the non-retired chunks (GitHub issue #266,
 * OpenSpec change page-the-cutover-reconciler-scan) and grouping all of them before it reconciles
 * anything, and it ends against any plugin, including one built before paging (design D4).
 */

import type { Logger } from './error-handling';
import {
  URI_QUERY_LIMIT,
  chunkLifecycleState,
  chunkVersion,
  isVersionComplete,
  queryChunksByUri,
  queryChunksByUriGuarded,
  queryKnowledgeChunksPage,
  setChunksLifecycleState,
  type ScanCursor,
} from './knowledge-ingestion';
import {
  LifecycleGuardUnsupportedError,
  LifecyclePayloadUpdateUnsupportedError,
  LifecycleWriteConflictError,
  PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE,
  UNGUARDED_PLUGIN_MESSAGE,
} from './knowledge-lifecycle-guard';

/** The page size of the sweep's scan: the explicit `limit` of each paged `vector_query` call. */
const DEFAULT_SCAN_LIMIT = 10000;

/**
 * The most pages one sweep reads: 1,000,000 non-retired chunks at the default page size. A hard stop
 * for a plugin that keeps answering with a next page (design D4 of page-the-cutover-reconciler-scan).
 */
const DEFAULT_MAX_SCAN_PAGES = 100;

/** The scan reads every chunk that is not retired; a chunk with no `lifecycleState` counts as active. */
const SCAN_FILTER = { must_not: [{ key: 'lifecycleState', match: { value: 'retired' } }] };

/** Why a scan ended before the plugin said there was no next page (design D4). */
type ScanStop = 'paging-unsupported' | 'page-repeated' | 'page-empty' | 'cursor-repeated' | 'page-limit';

const SCAN_STOP_WARNINGS: Record<ScanStop, string> = {
  'paging-unsupported':
    'The knowledge-base scan could not continue: the plugin answered without a continuation (an agentic-tools plugin older than the server ignores the page offset; deploy the plugin first). Uris beyond what was read are not reconciled in this run',
  'page-repeated':
    'The knowledge-base scan stopped: the plugin answered a continuation with chunks of the page before it, so it is not paging. That page was not used, and uris beyond what was read are not reconciled in this run',
  'page-empty':
    'The knowledge-base scan stopped: the plugin answered an empty page that names a next page, which Qdrant never does (a next page comes only with a full one). Its continuation was not followed, and uris beyond what was read are not reconciled in this run',
  'cursor-repeated':
    'The knowledge-base scan stopped: the plugin returned a continuation the scan had already followed. Uris beyond what was read are not reconciled in this run',
  'page-limit': 'The knowledge-base scan read its maximum number of pages: uris beyond them are not reconciled in this run',
};

export interface ReconcileChunk {
  id: string;
  payload: Record<string, unknown>;
}

export interface CutoverPlan {
  /** The highest complete version that has a non-retired chunk; `undefined` when there is none (nothing is retired then). */
  winner?: number;
  /** The non-retired chunks to set to retired. */
  retire: ReconcileChunk[];
  retireVersions: number[];
  /** Incomplete versions that may still be being written: left alone. */
  inFlightVersions: number[];
  /** The winner already has a retired chunk (a rollback in flight, or one that stopped half way): nothing is retired. */
  winnerPartlyRetired?: boolean;
}

/**
 * `converged` means the run wrote the retires. A dry run writes nothing, so a uri it would retire is
 * `would-converge` (GitHub issue #279), never `converged`.
 */
export type UriReconcileStatus = 'converged' | 'would-converge' | 'unchanged' | 'skipped' | 'failed';

export interface UriReconcileResult {
  uri: string;
  status: UriReconcileStatus;
  winner?: number;
  retiredVersions: number[];
  inFlightVersions: number[];
  chunksToRetire: number;
  chunksRetired: number;
  chunksNotRetired: number;
  dryRun: boolean;
  /** Why nothing was done, or what went wrong. */
  reason?: string;
}

export interface ReconcileOptions {
  logger: Logger;
  requestId: string;
  /** An incomplete version whose newest `ingestedAt` is more than this long ago is presumed dead. */
  graceMs: number;
  /** Plan and log, but write nothing. */
  dryRun?: boolean;
  /** The clock, in epoch milliseconds (injected by tests). */
  now?: () => number;
}

export interface ReconcileSummary {
  scannedChunks: number;
  /** Pages of the scan that were read and used. */
  scanPages: number;
  /**
   * The scan did not reach the end of the knowledge base (a plugin that cannot page and a full page, a
   * continuation that repeated, an empty page that named a next page, or the page limit): uris beyond
   * what it read were not seen in this run.
   */
  scanTruncated: boolean;
  /** Distinct uris among the scanned chunks. */
  uris: number;
  /** Uris whose non-retired chunks span two or more versions: the ones reconciled. */
  suspects: number;
  /** Uris whose lower or dead versions this run retired. Always zero in a dry run. */
  converged: number;
  /** Uris a dry run would retire down to their winner (GitHub issue #279). Always zero in a normal run. */
  wouldConverge: number;
  unchanged: number;
  skipped: number;
  failed: number;
  chunksRetired: number;
  /**
   * Chunks a dry run would retire: the sum of `chunksToRetire` over the `would-converge` uris (GitHub
   * issue #297). Always zero in a normal run, which counts what it wrote in `chunksRetired`.
   */
  chunksWouldRetire: number;
  dryRun: boolean;
  /** One result per suspect. */
  results: UriReconcileResult[];
}

const isRetired = (chunk: ReconcileChunk): boolean => chunkLifecycleState(chunk) === 'retired';

/** The newest `ingestedAt` among a version's chunks in epoch ms, or `undefined` when none of them parses. */
function newestIngestedAtMs(chunks: ReconcileChunk[]): number | undefined {
  let newest: number | undefined;
  for (const chunk of chunks) {
    const raw = chunk.payload.ingestedAt;
    const parsed = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    if (!Number.isNaN(parsed) && (newest === undefined || parsed > newest)) newest = parsed;
  }
  return newest;
}

/**
 * Decide, from the chunks of ONE uri, which to retire (design D2 to D4). Pure: the clock is an
 * argument.
 *
 * The winner is the highest version that is complete and has a non-retired chunk (so a rolled-back
 * uri, whose newer versions are all retired, is left alone). Every other version with a non-retired
 * chunk is retired, except an incomplete one that may still be being written: incomplete and not
 * older than the grace period, or of unknown age. With no winner nothing is retired, and neither when
 * the winner itself has a retired chunk (`winnerPartlyRetired`).
 */
export function planCutoverReconciliation(
  chunks: ReconcileChunk[],
  options: { nowMs: number; graceMs: number }
): CutoverPlan {
  const byVersion = new Map<number, ReconcileChunk[]>();
  for (const chunk of chunks) {
    const version = chunkVersion(chunk);
    byVersion.set(version, [...(byVersion.get(version) ?? []), chunk]);
  }

  const live = [...byVersion.entries()]
    .filter(([, group]) => group.some((chunk) => !isRetired(chunk)))
    .sort(([left], [right]) => left - right);
  const winner = [...live].reverse().find(([, group]) => isVersionComplete(group))?.[0];
  if (winner === undefined) {
    return { retire: [], retireVersions: [], inFlightVersions: [] };
  }
  if ((byVersion.get(winner) ?? []).some(isRetired)) {
    // Retiring the lower versions now would leave only the winner's unretired chunks visible: a truncated document.
    return { winner, retire: [], retireVersions: [], inFlightVersions: [], winnerPartlyRetired: true };
  }

  const retire: ReconcileChunk[] = [];
  const retireVersions: number[] = [];
  const inFlightVersions: number[] = [];
  for (const [version, group] of live) {
    if (version === winner) continue;
    const newest = newestIngestedAtMs(group);
    const presumedDead = newest !== undefined && options.nowMs - newest > options.graceMs;
    if (!isVersionComplete(group) && !presumedDead) {
      inFlightVersions.push(version);
      continue;
    }
    retireVersions.push(version);
    retire.push(...group.filter((chunk) => !isRetired(chunk)));
  }
  return { winner, retire, retireVersions, inFlightVersions };
}

interface RetireOutcome {
  chunksRetired: number;
  chunksNotRetired: number;
}

/**
 * Why `retirePlannedChunks` stopped before the end of its plan. `payload-update-unsupported` is
 * reported as `unguarded-plugin`, with a warning that names the missing update.
 */
type RetireStop = 'changed-concurrently' | 'unguarded-plugin' | 'payload-update-unsupported';

/**
 * The reconciler's per-uri reads take a read that reached `URI_QUERY_LIMIT` as it is and check the count
 * themselves: such a uri is skipped (design D5), which GitHub issue #264 keeps as it is.
 */
const CAPPED_READ_CHECKED_HERE = { allowCapped: true } as const;

/**
 * Retire the planned chunks one at a time. Right before each write the uri is read again, with the
 * plugin's write guard, and planned again from that read: the run stops when the winner is no longer
 * the same or has a retired chunk, a chunk that is no longer to be retired (someone else retired it) is
 * skipped, and the chunk is written from the fresh payload, never from the first read, with the token
 * of that read (GitHub issue #263): a write the plugin refuses stops the run (`changed-concurrently`),
 * and so does a re-check without a token or a write the plugin made without the guard
 * (`unguarded-plugin`). A chunk deleted after the re-check is not written or counted and stops the run
 * (`changed-concurrently`), and a plugin without the payload-only update writes nothing and stops it
 * (GitHub issue #278). A chunk that cannot be written is counted and the rest go on. `outcome` is
 * filled in as it goes so a later failure still reports it.
 */
async function retirePlannedChunks(
  uri: string,
  plan: CutoverPlan,
  options: ReconcileOptions,
  outcome: RetireOutcome
): Promise<RetireStop | undefined> {
  const { logger, requestId } = options;
  for (const planned of plan.retire) {
    const { chunks: fresh, guard } = await queryChunksByUriGuarded(uri, logger, requestId, CAPPED_READ_CHECKED_HERE);
    const latest = planCutoverReconciliation(fresh, { nowMs: (options.now ?? Date.now)(), graceMs: options.graceMs });
    if (fresh.length >= URI_QUERY_LIMIT || latest.winner !== plan.winner || latest.winnerPartlyRetired) {
      return 'changed-concurrently';
    }
    const current = latest.retire.find((chunk) => chunk.id === planned.id);
    if (current === undefined) continue;
    if (!guard) return 'unguarded-plugin';

    try {
      const { notUpdated, missing } = await setChunksLifecycleState([current], 'retired', logger, requestId, { guard });
      // Deleted after the re-check: nothing was written or created, and the uri is no longer what was planned.
      if (missing.length > 0) return 'changed-concurrently';
      outcome.chunksNotRetired += notUpdated;
      outcome.chunksRetired += 1 - notUpdated;
    } catch (error) {
      if (error instanceof LifecycleWriteConflictError) return 'changed-concurrently';
      if (error instanceof LifecyclePayloadUpdateUnsupportedError) return 'payload-update-unsupported';
      if (error instanceof LifecycleGuardUnsupportedError) {
        // The plugin made this write without the guard: it counts, and nothing more is written.
        outcome.chunksRetired += 1;
        return 'unguarded-plugin';
      }
      throw error;
    }
  }
  return undefined;
}

/**
 * Reconcile one uri from a fresh read of it. Never throws: a failure is logged with the requestId
 * and the uri and returned as a `failed` result, and a read that may be truncated is `skipped`.
 */
export async function reconcileKnowledgeUri(uri: string, options: ReconcileOptions): Promise<UriReconcileResult> {
  const { logger, requestId } = options;
  const dryRun = options.dryRun === true;
  const outcome: RetireOutcome = { chunksRetired: 0, chunksNotRetired: 0 };
  const empty: UriReconcileResult = {
    uri,
    status: 'unchanged',
    retiredVersions: [],
    inFlightVersions: [],
    chunksToRetire: 0,
    chunksRetired: 0,
    chunksNotRetired: 0,
    dryRun,
  };

  try {
    const chunks = await queryChunksByUri(uri, logger, requestId, CAPPED_READ_CHECKED_HERE);
    if (chunks.length >= URI_QUERY_LIMIT) {
      // A capped read can hide chunks of the winner, make a complete winner look incomplete and so get
      // it retired: never act on it (design D5).
      logger.warn('Skipping the uri: its read returned as many points as the read limit, so it may be truncated', {
        requestId,
        uri,
        points: chunks.length,
        readLimit: URI_QUERY_LIMIT,
      });
      return { ...empty, status: 'skipped', reason: 'read-capped' };
    }

    const plan = planCutoverReconciliation(chunks, { nowMs: (options.now ?? Date.now)(), graceMs: options.graceMs });
    const planned: UriReconcileResult = {
      ...empty,
      winner: plan.winner,
      retiredVersions: plan.retireVersions,
      inFlightVersions: plan.inFlightVersions,
      chunksToRetire: plan.retire.length,
    };

    if (plan.winner === undefined) {
      logger.info('Nothing to reconcile: the uri has no complete version with a non-retired chunk', { requestId, uri });
      return { ...planned, reason: 'no-complete-version' };
    }
    if (plan.winnerPartlyRetired) {
      logger.warn(
        'Leaving the uri alone: its highest complete version already has retired chunks, so a rollback may be in flight or may have stopped half way; run the rollback again to finish it',
        { requestId, uri, winner: plan.winner }
      );
      return { ...planned, status: 'skipped', reason: 'winner-partly-retired' };
    }
    if (plan.inFlightVersions.length > 0) {
      logger.info('Leaving incomplete versions alone: they may still be being written', {
        requestId,
        uri,
        winner: plan.winner,
        inFlightVersions: plan.inFlightVersions,
      });
    }
    if (plan.retire.length === 0) {
      return planned;
    }
    if (dryRun) {
      logger.info('Dry run: would retire the chunks of the lower or dead versions', {
        requestId,
        uri,
        winner: plan.winner,
        retiredVersions: plan.retireVersions,
        chunksToRetire: plan.retire.length,
      });
      return { ...planned, status: 'would-converge' };
    }

    const stopped = await retirePlannedChunks(uri, plan, options, outcome);
    const { chunksRetired, chunksNotRetired } = outcome;
    const counted = { ...planned, chunksRetired, chunksNotRetired };

    if (chunksRetired > 0) {
      // The one thing this run must never leave behind is a uri nothing of which is searchable.
      const after = await queryChunksByUri(uri, logger, requestId, CAPPED_READ_CHECKED_HERE);
      if (after.length > 0 && after.every(isRetired) && !after.some((chunk) => chunkVersion(chunk) === plan.winner)) {
        // A flip never removes a point, so a winner with no chunk left was deleted (a delete of the uri that is
        // still running: it deletes one point at a time). The uri changed under the run; it is not this failure.
        logger.warn('The winner of the uri was deleted while it was being reconciled (a delete of the uri); stopping here, the next run decides', {
          requestId,
          uri,
          winner: plan.winner,
          chunksRetired,
        });
        return { ...counted, status: 'skipped', reason: 'changed-concurrently' };
      }
      if (after.length > 0 && after.every(isRetired)) {
        logger.error('No active chunk is left for the uri after the reconciliation; its data is intact and a rollback to a version restores it', new Error('no active version remains'), {
          requestId,
          uri,
          winner: plan.winner,
          retiredVersions: plan.retireVersions,
          chunksRetired,
        });
        return { ...counted, status: 'failed', reason: 'no-active-version' };
      }
    }
    if (chunksNotRetired > 0) {
      logger.warn('Could not retire all chunks of the lower or dead versions; the next run retries them', {
        requestId,
        uri,
        winner: plan.winner,
        retiredVersions: plan.retireVersions,
        chunksRetired,
        chunksNotRetired,
      });
      return { ...counted, status: 'failed', reason: 'chunks-not-retired' };
    }
    if (stopped === 'unguarded-plugin' || stopped === 'payload-update-unsupported') {
      logger.warn(`${stopped === 'unguarded-plugin' ? UNGUARDED_PLUGIN_MESSAGE : PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE}: the uri is left as it is`, {
        requestId,
        uri,
        winner: plan.winner,
        chunksRetired,
      });
      return { ...counted, status: 'skipped', reason: 'unguarded-plugin' };
    }
    if (stopped === 'changed-concurrently') {
      logger.warn('The uri changed while it was being reconciled (a rollback, another cutover or a delete); stopping here, the next run decides', {
        requestId,
        uri,
        winner: plan.winner,
        chunksRetired,
      });
      return { ...counted, status: 'skipped', reason: 'changed-concurrently' };
    }

    logger.info('Reconciled the uri to its highest complete version', {
      requestId,
      uri,
      winner: plan.winner,
      retiredVersions: plan.retireVersions,
      chunksRetired,
    });
    return { ...counted, status: 'converged' };
  } catch (error) {
    logger.error('Failed to reconcile the uri', error as Error, { requestId, uri });
    return { ...empty, ...outcome, status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

interface ScanResult {
  scannedChunks: number;
  /** Pages read and used. */
  pages: number;
  /** Distinct uris among the chunks of those pages. */
  uris: number;
  /** Uris whose non-retired chunks span two or more versions, sorted. */
  suspects: string[];
  /** Set when the scan ended before the plugin said there was no next page: uris beyond it were not seen. */
  stop?: ScanStop;
}

/** A cursor as a set key that keeps the string "5" and the number 5 apart. */
const cursorKey = (cursor: ScanCursor): string => `${typeof cursor}:${cursor}`;

/**
 * Read every page of the knowledge base's non-retired chunks and return the uris whose chunks span
 * two or more versions (design D3 of page-the-cutover-reconciler-scan). The chunks of ALL pages are
 * grouped before the caller reconciles anything, so a uri whose version 1 is on one page and version 2
 * on another is found. Memory: one page of chunks at a time, the ids of the page before it, one
 * cursor per page followed, and one entry per distinct uri (its first version) plus one per suspect.
 *
 * The loop never continues on the length of a page, so it ends whatever the plugin answers (design
 * D4): an answer without a continuation (a plugin built before paging; on page 1 it is today's single
 * page and is used, on a later page it is page 1 again and is not), a continuation holding a chunk of
 * the page before it (Qdrant's pages are disjoint; not used), an empty page that names a next page
 * (Qdrant never answers one; its cursor is not followed), a continuation already followed, and the
 * page limit each end it, with `stop` saying which.
 */
async function scanForSuspects(logger: Logger, requestId: string, pageLimit: number, maxPages: number): Promise<ScanResult> {
  const firstVersionByUri = new Map<string, number>();
  const suspects = new Set<string>();
  const followed = new Set<string>();
  let previousIds = new Set<string>();
  let offset: ScanCursor | null = null;
  let scannedChunks = 0;
  let pages = 0;

  const ended = (stop?: ScanStop): ScanResult => ({
    scannedChunks,
    pages,
    uris: firstVersionByUri.size,
    suspects: [...suspects].sort((left, right) => left.localeCompare(right)),
    stop,
  });

  for (;;) {
    const page = await queryKnowledgeChunksPage(SCAN_FILTER, pageLimit, offset, logger, requestId);
    if (pages > 0) {
      if (page.nextOffset === undefined) return ended('paging-unsupported');
      if (page.chunks.some((chunk) => previousIds.has(chunk.id))) return ended('page-repeated');
    }
    // Qdrant fetches limit + 1 points, so a next page comes only with a full page: an empty page
    // with a cursor is not a page, and a cursor from it could lead anywhere (CR-002 of the #268 review).
    if (page.chunks.length === 0 && page.nextOffset !== undefined && page.nextOffset !== null) {
      return ended('page-empty');
    }

    pages += 1;
    scannedChunks += page.chunks.length;
    for (const chunk of page.chunks) {
      const uri = chunk.payload.uri;
      if (typeof uri !== 'string' || uri === '') continue;
      const version = chunkVersion(chunk);
      const first = firstVersionByUri.get(uri);
      if (first === undefined) firstVersionByUri.set(uri, version);
      else if (first !== version) suspects.add(uri);
    }

    if (page.nextOffset === undefined) {
      // A plugin built before paging answered page 1: today's single page, truncated only when it is full.
      return ended(page.chunks.length >= pageLimit ? 'paging-unsupported' : undefined);
    }
    if (page.nextOffset === null) return ended();
    const cursor = cursorKey(page.nextOffset);
    if (followed.has(cursor)) return ended('cursor-repeated');
    if (pages >= maxPages) return ended('page-limit');
    followed.add(cursor);
    offset = page.nextOffset;
    previousIds = new Set(page.chunks.map((chunk) => chunk.id));
  }
}

/**
 * One sweep: read every page of the knowledge base's non-retired chunks, find the uris whose
 * non-retired chunks span two or more versions, and reconcile each of those from a fresh read, one
 * after the other. Rejects only when a page of the scan fails (nothing is written then); a failure
 * for one uri does not stop the sweep. `scanLimit` is the page size and `maxScanPages` the page limit.
 */
export async function reconcileKnowledgeBase(
  options: ReconcileOptions & { scanLimit?: number; maxScanPages?: number }
): Promise<ReconcileSummary> {
  const { logger, requestId } = options;
  const scanLimit = options.scanLimit ?? DEFAULT_SCAN_LIMIT;
  const maxScanPages = options.maxScanPages ?? DEFAULT_MAX_SCAN_PAGES;

  let scan: ScanResult;
  try {
    scan = await scanForSuspects(logger, requestId, scanLimit, maxScanPages);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Could not scan the knowledge base for the cutover reconciler', error as Error, { requestId });
    throw new Error(`Failed to scan the knowledge base for non-retired chunks: ${message}`);
  }

  if (scan.stop !== undefined) {
    logger.warn(SCAN_STOP_WARNINGS[scan.stop], {
      requestId,
      reason: scan.stop,
      scanPages: scan.pages,
      scannedChunks: scan.scannedChunks,
      scanLimit,
      maxScanPages,
    });
  }
  const suspects = scan.suspects;

  const results: UriReconcileResult[] = [];
  for (const uri of suspects) {
    results.push(await reconcileKnowledgeUri(uri, options));
  }
  const count = (status: UriReconcileStatus) => results.filter((result) => result.status === status).length;

  return {
    scannedChunks: scan.scannedChunks,
    scanPages: scan.pages,
    scanTruncated: scan.stop !== undefined,
    uris: scan.uris,
    suspects: suspects.length,
    converged: count('converged'),
    wouldConverge: count('would-converge'),
    unchanged: count('unchanged'),
    skipped: count('skipped'),
    failed: count('failed'),
    chunksRetired: results.reduce((total, result) => total + result.chunksRetired, 0),
    chunksWouldRetire: results.reduce((total, result) => total + (result.status === 'would-converge' ? result.chunksToRetire : 0), 0),
    dryRun: options.dryRun === true,
    results,
  };
}
