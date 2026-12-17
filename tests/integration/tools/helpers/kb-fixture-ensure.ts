/**
 * Shared KB fixture helper for the AI edge integration files
 * (intent-edge-cases-1, -2 and -3, domain-ambiguity-override-gate, dispatch-intent-no-bearer-in-response and
 * dispatch-verdict-tokens).
 *
 * OpenSpec change `speed-up-ai-integration-jobs`, design D2/D3. Before this
 * module each of the three files carried a private `ingestKbData()` and ran it
 * in `beforeEach`: 7 (or 5) synchronous `PUT /api/v1/knowledge` calls, each at
 * least two embedding calls, before every test, about 38-54 s of an 80% ingest
 * share of the job. They now use two operations from here:
 *
 *   - `ingestFixtures`: unconditional ingest, for `beforeAll`. A file never
 *     starts on fixture content that predates the working tree.
 *   - `ensureFixtures`: for `beforeEach`. One `GET /api/v1/knowledge/documents`
 *     (no embedding, no AI call), then a PUT only for declared documents that
 *     are not present.
 *
 * `installKbFixtureHooks` registers both as the `beforeAll`/`beforeEach` pair of
 * the describe block that calls it, so the three files do not each carry the
 * same hook block (the repository's SonarCloud new-code duplication gate is 3%).
 * Each file still names its own declared document set in that call.
 *
 * What "present" means (design D2): the URI is listed and
 * `chunkCount >= totalChunks >= 1`. The listing counts every stored chunk for a
 * URI, retired chunks included, and reports no lifecycle state. So the rule
 * proves "the URI is in the KB with at least as many chunks as the largest
 * total recorded for it". It does NOT prove the active version is complete or
 * searchable (a document whose chunks are all retired reads as present). That
 * is a pinned limit (tests/unit/ci/kb-fixture-ensure.test.ts), bounded by the
 * unconditional start-of-file ingest, not a completeness contract.
 *
 * Concurrent writers of one uri (OpenSpec change resubmit-superseded-kb-fixture-ingest): the files that share this
 * helper run as concurrent forks in the `intent-edge-cases` CI job and all ingest the same uris, the location registry
 * first. Since GitHub issue #246 the API answers the write that does not win with HTTP 409 `INGEST_SUPERSEDED` (or
 * `INGEST_VERSION_CONFLICT`) instead of silently overwriting. Both `ingestFixtures` and `ensureFixtures` write through
 * one function that resubmits the same document on those two codes, at most 7 attempts in all, logging each
 * resubmission. A write counts as done only when an attempt is accepted: any other refusal, a rejecting client and a
 * seventh conflict throw. Every writer of a uri sends the same bytes (one uri maps to one source file), so a resubmit
 * adds one more version of the same content and never changes which bytes the KB serves for the uri.
 *
 * When presence cannot be determined (the listing request throws, returns a
 * non-success body or a malformed one, or the scan reached the request limit)
 * every declared document is ingested: the check never skips a write on error.
 * Malformed includes a count that no correct server produces (negative,
 * fractional, NaN, Infinity, an unsafe integer, a numeric string, or a `limit`
 * below 1): such a value never counts as "present".
 *
 * `integrationTest.httpClient` is passed straight in as the client, so base
 * URL, the nip.io Host header and the auth header stay exactly what the edge
 * files used before. The unit test substitutes a fake for the same two methods.
 */

import * as fs from 'fs';
import * as path from 'path';
import { beforeAll, beforeEach, expect } from 'vitest';
import { INGEST_SUPERSEDED, INGEST_VERSION_CONFLICT } from '../../../../src/core/knowledge-ingest-conflict.js';

/** Fixture source directory, relative to the repository root (the `im` submodule checkout). */
export const KB_FIXTURE_BASE_DIR = 'examples/knowledgebase/im/baseline/nlp-kb';
export const KB_DOCUMENTS_LIST_PATH = '/api/v1/knowledge/documents';
export const KB_INGEST_PATH = '/api/v1/knowledge';

/** One KB document a test file depends on. `source` is relative to `KB_FIXTURE_BASE_DIR`. */
export interface KbFixtureDoc {
  uri: string;
  source: string;
}

/** The loose response shape both `HttpRestApiClient` and the unit-test fake return. */
export interface KbFixtureApiResponse {
  success?: boolean;
  data?: { documents?: unknown; chunksScanned?: unknown; limit?: unknown; [key: string]: unknown };
  error?: unknown;
}

/** The two requests the helper makes. `integrationTest.httpClient` satisfies this as is. */
export interface KbFixtureHttpClient {
  get(path: string): Promise<KbFixtureApiResponse>;
  put(path: string, body: { uri: string; content: string }): Promise<KbFixtureApiResponse>;
}

export interface KbFixtureOptions {
  /** Where a document's content comes from. Defaults to reading the `im` submodule checkout. */
  readContent?: (doc: KbFixtureDoc) => string;
  /** Diagnostics for the fallback and restore paths. Defaults to `console.warn`. */
  log?: (message: string) => void;
}

// ── Catalogue ───────────────────────────────────────────────────────────────

const DOMAIN_DOC_FILES = ['resolution-config.md', 'spec-identity-catalogue.md'] as const;

/**
 * The location registry goes first. Each domain's resolution-config.md only
 * *references* location-registry.md for its alias table ("See
 * location-registry.md for all available locations and aliases"), it does not
 * embed one. Without it, regex location resolution can never get an exact KB
 * alias match (locationMatchQuality stays at the 0.85 flow-through case
 * instead of 1.0), which masked a live location-reconciliation bug:
 * reconcileLocationFromRegex only trusts regex over a confidence tie with AI
 * when regex's match is a grounded 1.0 exact match (see "handles duplicate
 * locations gracefully" in intent-edge-cases-2).
 */
export const LOCATION_REGISTRY_FIXTURE: KbFixtureDoc = {
  uri: 'https://x/nlp-kb/location-registry.md',
  source: 'location-registry.md',
};

/** The location registry, then each domain's two documents, in the order given. */
export function fixtureDocsForDomains(domains: readonly string[]): KbFixtureDoc[] {
  return [
    { ...LOCATION_REGISTRY_FIXTURE },
    ...domains.flatMap((domain) =>
      DOMAIN_DOC_FILES.map((file) => ({ uri: `https://x/${domain}/${file}`, source: `${domain}/${file}` }))
    ),
  ];
}

/** Domains the edge files' own assertions are written against. */
export const EDGE_OWN_DOMAINS = ['surgical-slice', 'load-balancer', 'ran-energy'] as const;

/** Domains the override gate (PRD #68) needs: its "mobile broadband" vs "broadband" alias overlap. */
export const GATE_FIXTURE_DOMAINS = ['mobile-connectivity', 'fixed-connectivity'] as const;

/**
 * The KB the edge files run against: their own 3 domains plus the gate's 2.
 *
 * In CI the gate ingests its 2 domains into the same Qdrant while the edge
 * files run (they share one job), so edge tests have effectively run against
 * these 5 domains since the gate was added. Declaring all 5 here makes that
 * explicit: the edge KB no longer depends on when the gate finishes its own
 * setup (design D4, spec requirement "The KB an edge test sees does not depend
 * on another file's setup timing"). The 3-vs-5-domain analysis (OpenSpec change
 * speed-up-ai-integration-jobs, task 1.1) ran on 2026-11-28 and observed no
 * difference in the edge outcomes in 2 repeats. Design D4 keeps the 5-domain
 * declaration, so narrowing it to the 3 own domains is possible but not
 * required.
 */
export const EDGE_FIXTURE_DOMAINS = [...EDGE_OWN_DOMAINS, ...GATE_FIXTURE_DOMAINS] as const;

export const EDGE_FIXTURES: KbFixtureDoc[] = fixtureDocsForDomains(EDGE_FIXTURE_DOMAINS);

/** The gate's own fixture: the location registry plus the two colliding domains. */
export const GATE_FIXTURES: KbFixtureDoc[] = fixtureDocsForDomains(GATE_FIXTURE_DOMAINS);

// ── Operations ──────────────────────────────────────────────────────────────

/** Default content source: the `im` submodule checkout under the current working directory. */
export function readFixtureContent(
  doc: KbFixtureDoc,
  baseDir: string = path.resolve(process.cwd(), KB_FIXTURE_BASE_DIR)
): string {
  return fs.readFileSync(path.join(baseDir, doc.source), 'utf-8');
}

/**
 * The most times one document is submitted (the first attempt plus resubmissions). Each round of conflicts has at
 * least one winner, so a writer that writes a uri once (its start-of-file ingest) can need as many attempts as there are
 * concurrent writers of that uri, and one more is spare. The bound does not cover extra writes: a per-test restore
 * rewrites a document that is missing, or every document when the listing cannot be read, and such a rewrite by a fast
 * fork while another is still retrying can push that one past the cap. That risk is accepted (no restore was seen in 17
 * runs of the job; every resubmission is logged with its attempt number). The `intent-edge-cases` CI job has six such writers (intent-edge-cases-1 to -3, the gate, the
 * no-bearer file and the verdict-tokens file), so the cap is 7. It was 5, the product's own claim attempts
 * (OpenSpec change guard-concurrent-kb-ingest-versions, design D1), while four forks wrote; OpenSpec change
 * rebalance-ai-integration-shards (design D4) raised it when a sixth file joined the job. tests/unit/ci/ai-integration-shards.test.ts
 * fails when the job gains a writer and the cap does not follow.
 */
const MAX_INGEST_ATTEMPTS = 7;

/**
 * The refusal code of a failed ingest response when it is one of the two HTTP 409 outcomes of a concurrent ingest of
 * the same uri (GitHub issue #246): the write lost the race and the API says to submit it again. Anything else,
 * including a body that carries no `error.code`, is `undefined` and is never retried.
 */
function conflictCodeOf(response: KbFixtureApiResponse | undefined): string | undefined {
  const error = response?.error;
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === INGEST_SUPERSEDED || code === INGEST_VERSION_CONFLICT ? code : undefined;
}

/** What the API reported about the race, for the log line: the version this write got and the one that is current. */
function raceDetailsOf(response: KbFixtureApiResponse | undefined): string {
  const details = (response?.error as { details?: { version?: unknown; currentVersion?: unknown } } | undefined)?.details;
  const parts: string[] = [];
  if (typeof details?.version === 'number') parts.push(`stored as version ${details.version}`);
  if (typeof details?.currentVersion === 'number') parts.push(`current version ${details.currentVersion}`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/**
 * PUT one document. A refusal with `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT` means a concurrent ingest of the
 * same uri won (the AI edge files run as concurrent forks and each ingests the same fixture uris, the location registry
 * first), so the same document is submitted again, at most `MAX_INGEST_ATTEMPTS` times in all. This does not assume what
 * the winner stored: after an accepted attempt this file's own bytes are the highest complete version. Every other
 * refusal, a rejecting client and a seventh conflict throw, so a genuine ingest failure still fails the test.
 * OpenSpec change resubmit-superseded-kb-fixture-ingest.
 */
async function putDoc(
  client: KbFixtureHttpClient,
  doc: KbFixtureDoc,
  content: string,
  log: (message: string) => void
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const response = await client.put(KB_INGEST_PATH, { uri: doc.uri, content });
    if (response?.success === true) return;

    const code = conflictCodeOf(response);
    if (code === undefined) {
      throw new Error(`Ingest ${doc.uri}: ${JSON.stringify(response)}`);
    }
    if (attempt >= MAX_INGEST_ATTEMPTS) {
      throw new Error(`Ingest ${doc.uri}: still refused with ${code} after ${attempt} attempts: ${JSON.stringify(response)}`);
    }
    log(
      `[kb-fixture-ensure] ${doc.uri}: ${code}${raceDetailsOf(response)}, a concurrent ingest of the same uri won; ` +
        `resubmitting, attempt ${attempt + 1} of ${MAX_INGEST_ATTEMPTS}`
    );
  }
}

/** PUT each document in order. Throws on the first one the API does not accept. Returns the URIs written. */
async function writeDocs(
  client: KbFixtureHttpClient,
  docs: readonly KbFixtureDoc[],
  options: KbFixtureOptions
): Promise<string[]> {
  const readContent = options.readContent ?? readFixtureContent;
  const log = options.log ?? console.warn;
  const written: string[] = [];
  for (const doc of docs) {
    await putDoc(client, doc, readContent(doc), log);
    written.push(doc.uri);
  }
  return written;
}

/**
 * A count a correct listing can carry: a non-negative safe integer (chunk cardinalities). NaN, Infinity, a
 * fraction, a negative number, an unsafe integer and a numeric string are all rejected. JSON cannot encode
 * NaN or Infinity, but the client interface does not promise JSON.
 */
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The request `limit` echoed back: a positive integer. The REST API rejects `limit < 1` with a 400, so a success
 * body that reports `limit: 0` (or less) did not come from a real scan and cannot be trusted. Anything that
 * cannot describe a real scan is "unknown", never "present".
 */
const isLimit = (value: unknown): value is number => isCount(value) && value >= 1;

/**
 * URIs the listing proves present, or the reason presence is unknown.
 * "Unknown" covers every failure row of design D2: never treated as present.
 * A listing is malformed, and so unknown as a whole, when `documents` is not an array, `chunksScanned` or `limit`
 * is not a valid count, or ANY entry that names a URI carries a `chunkCount` or `totalChunks` that is not one.
 * One corrupt value means the body did not come from a correct server, so no other part of it is trusted either.
 * (A well-formed entry whose counts merely fail the presence rule, such as `totalChunks: 0`, is only "not present".)
 */
async function listPresentUris(
  client: KbFixtureHttpClient
): Promise<{ present: Set<string> } | { unknown: string }> {
  let response: KbFixtureApiResponse;
  try {
    response = await client.get(KB_DOCUMENTS_LIST_PATH);
  } catch (error) {
    return { unknown: `listing request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (response?.success !== true) {
    return { unknown: `listing returned a non-success body: ${JSON.stringify(response?.error ?? response)}` };
  }
  const { documents, chunksScanned, limit } = response.data ?? {};
  if (!Array.isArray(documents) || !isCount(chunksScanned) || !isLimit(limit)) {
    return { unknown: 'listing body is malformed (documents is not an array, or chunksScanned or limit is not a valid count)' };
  }
  if (chunksScanned >= limit) {
    // The scan hit its limit, so a missing document may only be beyond it: the answer is unknown.
    return { unknown: `listing scan reached its limit (${chunksScanned} of ${limit} chunks)` };
  }

  const present = new Set<string>();
  for (const entry of documents) {
    const { uri, chunkCount, totalChunks } = (entry ?? {}) as Record<string, unknown>;
    if (typeof uri !== 'string') continue; // names nothing a declared document could match
    if (!isCount(chunkCount) || !isCount(totalChunks)) {
      return { unknown: 'listing body is malformed (a document entry has a count that is not a non-negative integer)' };
    }
    if (totalChunks >= 1 && chunkCount >= totalChunks) {
      present.add(uri);
    }
  }
  return { present };
}

/**
 * Unconditional ingest of every declared document (for `beforeAll`).
 * Returns the URIs written, in catalogue order.
 */
export async function ingestFixtures(
  client: KbFixtureHttpClient,
  docs: readonly KbFixtureDoc[],
  options: KbFixtureOptions = {}
): Promise<string[]> {
  return writeDocs(client, docs, options);
}

/**
 * Ensure every declared document is present (for `beforeEach`): ingests only
 * the ones that are not, and returns the URIs it wrote ([] when all present).
 * When presence cannot be determined, ingests all of them.
 */
export async function ensureFixtures(
  client: KbFixtureHttpClient,
  docs: readonly KbFixtureDoc[],
  options: KbFixtureOptions = {}
): Promise<string[]> {
  const log = options.log ?? console.warn;
  const listing = await listPresentUris(client);

  let missing: readonly KbFixtureDoc[];
  if ('unknown' in listing) {
    log(`[kb-fixture-ensure] presence unknown (${listing.unknown}); ingesting all ${docs.length} declared documents`);
    missing = docs;
  } else {
    missing = docs.filter((doc) => !listing.present.has(doc.uri));
  }

  const written = await writeDocs(client, missing, options);
  if (written.length > 0 && !('unknown' in listing)) {
    log(`[kb-fixture-ensure] restored ${written.length} missing or under-stored fixture document(s): ${written.join(', ')}`);
  }
  return written;
}

/** Each hook may wait on a whole fixture's embedding calls on a slow provider: five minutes, as the edge files had. */
const HOOK_TIMEOUT_MS = 300000;

/**
 * Register the KB setup hooks of an edge-style test file. Call it directly inside the file's top-level `describe`
 * callback, where the file's own `beforeAll`/`beforeEach` calls used to be:
 *
 *   - `beforeAll`: refuses to run unless KUBECONFIG points at the test cluster's kubeconfig-test.yaml, then
 *     ingests every declared document unconditionally (the file never starts on content older than the working tree).
 *   - `beforeEach`: `ensureFixtures`, i.e. one listing read and a write only for what is no longer present.
 *
 * `integrationTest.httpClient` is read when a hook runs, not when this is called.
 */
export function installKbFixtureHooks(
  integrationTest: { readonly httpClient: KbFixtureHttpClient },
  docs: readonly KbFixtureDoc[],
  options: KbFixtureOptions = {}
): void {
  beforeAll(async () => {
    const kubeconfig = process.env.KUBECONFIG;
    expect(kubeconfig).toContain('kubeconfig-test.yaml');
    await ingestFixtures(integrationTest.httpClient, docs, options);
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    await ensureFixtures(integrationTest.httpClient, docs, options);
  }, HOOK_TIMEOUT_MS);
}
