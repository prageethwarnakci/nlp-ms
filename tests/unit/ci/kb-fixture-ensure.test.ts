/**
 * Unit Test: KB fixture ensure helper (OpenSpec change speed-up-ai-integration-jobs, design D2/D3)
 *
 * The AI edge files (intent-edge-cases-1, -2 and -3, domain-ambiguity-override-gate,
 * dispatch-intent-no-bearer-in-response and dispatch-verdict-tokens) used to re-PUT their whole KB fixture before
 * every test. They now ingest unconditionally once per file (`ingestFixtures`)
 * and, between tests, only restore declared documents that are not present
 * (`ensureFixtures`). This file pins that behavior against a fake API, so no
 * cluster, embedding or AI call is involved.
 *
 * The fake models the two facts of the real listing that the design's limit
 * (D2) rests on: `GET /api/v1/knowledge/documents` counts every stored chunk
 * for a URI, retired chunks included, and reports no lifecycle state; and a PUT
 * of an existing URI writes the new version and retires the old one.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  EDGE_FIXTURES,
  EDGE_FIXTURE_DOMAINS,
  GATE_FIXTURES,
  GATE_FIXTURE_DOMAINS,
  KB_DOCUMENTS_LIST_PATH,
  KB_FIXTURE_BASE_DIR,
  KB_INGEST_PATH,
  ensureFixtures,
  fixtureDocsForDomains,
  ingestFixtures,
  installKbFixtureHooks,
  readFixtureContent,
  type KbFixtureApiResponse,
  type KbFixtureDoc,
  type KbFixtureHttpClient,
} from '../../integration/tools/helpers/kb-fixture-ensure.js';
import { HttpRestApiClient } from '../../integration/helpers/http-client.js';
import { INGEST_SUPERSEDED, INGEST_VERSION_CONFLICT } from '../../../src/core/knowledge-ingest-conflict.js';

// ── Fake API ────────────────────────────────────────────────────────────────

const CHUNKS_PER_DOC = 3;
const LIST_LIMIT = 10000;

interface StoredChunk {
  retired: boolean;
}
interface StoredDoc {
  chunks: StoredChunk[];
  totalChunks: number;
}
interface RecordedCall {
  method: 'GET' | 'PUT';
  path: string;
  body?: { uri: string; content: string };
}

class FakeKbApi implements KbFixtureHttpClient {
  readonly stored = new Map<string, StoredDoc>();
  readonly calls: RecordedCall[] = [];
  /** Replace the listing response (any shape, or a rejection) to model API failures. */
  listOverride?: () => Promise<KbFixtureApiResponse>;
  /** Replace the PUT response to model a failed ingest. */
  putOverride?: (uri: string) => Promise<KbFixtureApiResponse>;

  async get(requestPath: string): Promise<KbFixtureApiResponse> {
    this.calls.push({ method: 'GET', path: requestPath });
    if (this.listOverride) return this.listOverride();
    let chunksScanned = 0;
    const documents = [...this.stored.entries()].map(([uri, doc]) => {
      chunksScanned += doc.chunks.length;
      return { uri, chunkCount: doc.chunks.length, totalChunks: doc.totalChunks };
    });
    return {
      success: true,
      data: { documents, totalDocuments: documents.length, chunksScanned, limit: LIST_LIMIT },
    };
  }

  async put(requestPath: string, body: { uri: string; content: string }): Promise<KbFixtureApiResponse> {
    this.calls.push({ method: 'PUT', path: requestPath, body });
    if (this.putOverride) return this.putOverride(body.uri);
    const previous = this.stored.get(body.uri)?.chunks ?? [];
    this.stored.set(body.uri, {
      // the previous version is retired, not deleted: its chunks stay stored (and listed)
      chunks: [...previous.map(() => ({ retired: true })), ...Array.from({ length: CHUNKS_PER_DOC }, () => ({ retired: false }))],
      totalChunks: CHUNKS_PER_DOC,
    });
    return { success: true };
  }

  putCalls(): RecordedCall[] {
    return this.calls.filter((call) => call.method === 'PUT');
  }
  putUris(): string[] {
    return this.putCalls().map((call) => call.body?.uri ?? '');
  }
  resetCalls(): void {
    this.calls.length = 0;
  }
}

const readContent = (doc: KbFixtureDoc): string => `content of ${doc.source}`;
const options = { readContent, log: (): void => undefined };

/** A small catalogue (registry + 2 domains = 5 documents) is enough to exercise every rule. */
const DOCS = fixtureDocsForDomains(['surgical-slice', 'load-balancer']);

/** A fake whose KB already holds every document of `docs` (one version each). */
async function seededKb(docs: KbFixtureDoc[] = DOCS): Promise<FakeKbApi> {
  const kb = new FakeKbApi();
  await ingestFixtures(kb, docs, options);
  kb.resetCalls();
  return kb;
}

/**
 * Listing entries for every declared document, each satisfying the presence rule, with `patch` applied to the
 * entry at index `at` (-1 patches nothing).
 */
const entriesWith = (at: number, patch: Record<string, unknown> = {}): unknown[] =>
  DOCS.map((doc, index) => ({
    uri: doc.uri,
    chunkCount: CHUNKS_PER_DOC,
    totalChunks: CHUNKS_PER_DOC,
    ...(index === at ? patch : {}),
  }));

/**
 * A successful listing response that is well formed (every declared document complete) except where `overrides`
 * replaces a field of `data`. An override of `undefined` removes the field (a response that leaves it out).
 */
const listingOf =
  (overrides: Record<string, unknown> = {}) =>
  async (): Promise<KbFixtureApiResponse> => ({
    success: true,
    data: Object.fromEntries(
      Object.entries({ documents: entriesWith(-1), totalDocuments: DOCS.length, chunksScanned: 15, limit: LIST_LIMIT, ...overrides }).filter(
        ([, value]) => value !== undefined
      )
    ),
  });

const optionsLoggingTo = (logs: string[]) => ({
  readContent,
  log: (message: string): void => {
    logs.push(message);
  },
});

/** What `ensureFixtures` writes (and logs) against a fully seeded KB whose listing answers with `listing`. */
async function writtenForListing(listing: () => Promise<KbFixtureApiResponse>, logs: string[] = []): Promise<string[]> {
  const kb = await seededKb();
  kb.listOverride = listing;
  return ensureFixtures(kb, DOCS, optionsLoggingTo(logs));
}

/**
 * A refusal as the REST API sends it for a write that lost a race with a concurrent ingest of the same uri
 * (HTTP 409, the `{ success, error: { code, message, details } }` envelope that `HttpRestApiClient` passes through).
 */
const conflict = (code: string): KbFixtureApiResponse => ({
  success: false,
  error: {
    code,
    message: `${code}: a concurrent ingest of the same uri won`,
    details: { code, operation: 'ingest', version: 2, currentVersion: 4, retired: true },
  },
});

/**
 * The most attempts for one document that the helper makes (OpenSpec change resubmit-superseded-kb-fixture-ingest, raised
 * from 5 to 7 by rebalance-ai-integration-shards: six concurrent writers of one uri plus one spare, design D4).
 * tests/unit/ci/ai-integration-shards.test.ts pins that this number covers the writers of the job.
 */
const MAX_ATTEMPTS = 7;

/** Answer each PUT of `uri` from `script`, in order, then accept; a PUT of any other uri is accepted. */
function scriptPutsOf(kb: FakeKbApi, uri: string, script: KbFixtureApiResponse[]): void {
  let sent = 0;
  kb.putOverride = async (requested) => (requested === uri ? (script[sent++] ?? { success: true }) : { success: true });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('kb-fixture-ensure helper', () => {
  describe('Positive Cases', () => {
    test('every declared document present: writes nothing and returns []', async () => {
      const kb = await seededKb();

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([]);
      expect(kb.putCalls()).toEqual([]);
    });

    test('the presence check is exactly one documents-listing read: no search, no embedding path', async () => {
      const kb = await seededKb();

      await ensureFixtures(kb, DOCS, options);

      expect(kb.calls).toEqual([{ method: 'GET', path: KB_DOCUMENTS_LIST_PATH }]);
      expect(KB_DOCUMENTS_LIST_PATH).toBe('/api/v1/knowledge/documents');
    });

    test('one document absent: writes only that document', async () => {
      const kb = await seededKb();
      const missing = DOCS[3];
      kb.stored.delete(missing.uri);

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([missing.uri]);
      expect(kb.putUris()).toEqual([missing.uri]);
      // the others are untouched: still exactly one version
      for (const doc of DOCS.filter((d) => d.uri !== missing.uri)) {
        expect(kb.stored.get(doc.uri)?.chunks).toHaveLength(CHUNKS_PER_DOC);
      }
    });

    test('a document with chunkCount < totalChunks is rewritten', async () => {
      const kb = await seededKb();
      const underStored = DOCS[2];
      kb.stored.get(underStored.uri)!.chunks.pop(); // 2 of 3 chunks stored

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([underStored.uri]);
      expect(kb.putUris()).toEqual([underStored.uri]);
    });

    test('several absent documents are written in catalogue order, location registry first', async () => {
      const kb = await seededKb();
      // delete out of catalogue order
      kb.stored.delete(DOCS[4].uri);
      kb.stored.delete(DOCS[0].uri);
      kb.stored.delete(DOCS[2].uri);

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([DOCS[0].uri, DOCS[2].uri, DOCS[4].uri]);
      expect(DOCS[0].uri).toBe('https://x/nlp-kb/location-registry.md');
    });

    test('a wiped knowledge base: every declared document is written', async () => {
      const kb = new FakeKbApi();

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual(DOCS.map((d) => d.uri));
    });

    test('documents that are not declared are neither required nor touched', async () => {
      const kb = await seededKb();
      kb.stored.set('https://x/other/unrelated.md', { chunks: [{ retired: false }], totalChunks: 5 }); // under-stored, but not declared

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([]);
      expect(kb.putCalls()).toEqual([]);
    });

    test('a PUT carries { uri, content } on the ingest path, with content from the fixture reader', async () => {
      const kb = new FakeKbApi();

      await ensureFixtures(kb, [DOCS[1]], options);

      expect(kb.putCalls()).toEqual([
        {
          method: 'PUT',
          path: KB_INGEST_PATH,
          body: { uri: DOCS[1].uri, content: `content of ${DOCS[1].source}` },
        },
      ]);
      expect(KB_INGEST_PATH).toBe('/api/v1/knowledge');
    });

    test('ingestFixtures writes every declared document even when all are present, and returns their URIs', async () => {
      const kb = await seededKb();

      const written = await ingestFixtures(kb, DOCS, options);

      expect(written).toEqual(DOCS.map((d) => d.uri));
      expect(kb.putUris()).toEqual(DOCS.map((d) => d.uri));
      expect(kb.calls.some((call) => call.method === 'GET')).toBe(false); // unconditional: never consults the listing
    });

    test('ingest then ensure: re-ingested documents (old version retired, still listed) read as present', async () => {
      const kb = await seededKb();
      await ingestFixtures(kb, DOCS, options); // second version: 2 x CHUNKS_PER_DOC stored per URI
      kb.resetCalls();

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual([]);
    });

    test('the unconditional ingest ends a state the presence check cannot see (next file starts clean)', async () => {
      const kb = await seededKb();
      const retired = DOCS[1];
      for (const chunk of kb.stored.get(retired.uri)!.chunks) chunk.retired = true;

      await ingestFixtures(kb, DOCS, options);

      expect(kb.stored.get(retired.uri)!.chunks.filter((chunk) => !chunk.retired)).toHaveLength(CHUNKS_PER_DOC);
    });
  });

  describe('Known limit of the document listing (design D2): pinned as a limit, not a contract', () => {
    test('a document whose stored chunks are all retired is reported present and is not rewritten', async () => {
      // This test records a LIMIT of the listing, not a completeness contract. The listing counts every
      // stored chunk for a URI, retired chunks included (src/tools/manage-knowledge.ts listKnowledgeBaseDocuments
      // adds one per scrolled chunk and never reads lifecycle state), so a document with no active chunk and
      // chunkCount >= totalChunks passes the presence check. Search excludes retired chunks, so such a document
      // would be unsearchable. If a change closes (or widens) this limit, update this test on purpose.
      // The exposure is bounded: the next file's unconditional start-of-file ingest rewrites the document
      // (see "the unconditional ingest ends a state the presence check cannot see" above).
      const kb = await seededKb();
      const allRetired = DOCS[2];
      for (const chunk of kb.stored.get(allRetired.uri)!.chunks) chunk.retired = true;

      const listing = await kb.get(KB_DOCUMENTS_LIST_PATH);
      kb.resetCalls();
      const written = await ensureFixtures(kb, DOCS, options);

      expect(listing.data?.documents).toContainEqual({
        uri: allRetired.uri,
        chunkCount: CHUNKS_PER_DOC,
        totalChunks: CHUNKS_PER_DOC,
      });
      expect(kb.stored.get(allRetired.uri)!.chunks.every((chunk) => chunk.retired)).toBe(true);
      expect(written).toEqual([]);
      expect(kb.putCalls()).toEqual([]);
    });
  });

  describe('Negative Cases: presence cannot be determined, so every declared document is written', () => {
    const everyUri = DOCS.map((d) => d.uri);

    test('the listing request rejects (network error, timeout)', async () => {
      const written = await writtenForListing(async () => {
        throw new Error('Request timeout after 1800000ms');
      });

      expect(written).toEqual(everyUri);
    });

    test('the listing returns a non-success body (HTTP error)', async () => {
      const written = await writtenForListing(async () => ({ success: false, error: { code: 'LIST_DOCUMENTS_ERROR', message: 'boom' } }));

      expect(written).toEqual(everyUri);
    });

    test('the listing says success but carries no data', async () => {
      expect(await writtenForListing(async () => ({ success: true }))).toEqual(everyUri);
    });

    test('the listing documents field is not an array', async () => {
      expect(await writtenForListing(listingOf({ documents: 'nope', chunksScanned: 3 }))).toEqual(everyUri);
    });

    test('chunksScanned equals the request limit (truncated scan), even if every declared document is listed', async () => {
      expect(await writtenForListing(listingOf({ chunksScanned: LIST_LIMIT }))).toEqual(everyUri);
    });

    test('chunksScanned or limit missing from the response: the scan cannot be shown to be complete', async () => {
      expect(await writtenForListing(listingOf({ chunksScanned: undefined }))).toEqual(everyUri);
      expect(await writtenForListing(listingOf({ limit: undefined }))).toEqual(everyUri);
    });

    test('the fallback is never silent: it logs why presence was unknown, and a restore logs which documents', async () => {
      const kb = await seededKb();
      const logs: string[] = [];

      kb.listOverride = async () => ({ success: false, error: { code: 'LIST_DOCUMENTS_ERROR' } });
      await ensureFixtures(kb, DOCS, optionsLoggingTo(logs));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/presence unknown.*LIST_DOCUMENTS_ERROR.*ingesting all 5/);

      logs.length = 0;
      kb.listOverride = undefined;
      kb.stored.delete(DOCS[3].uri);
      await ensureFixtures(kb, DOCS, optionsLoggingTo(logs));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(DOCS[3].uri);

      logs.length = 0; // nothing missing: nothing to say
      await ensureFixtures(kb, DOCS, optionsLoggingTo(logs));
      expect(logs).toEqual([]);
    });

    test('a truncated scan just below the limit is still trusted (only chunksScanned >= limit is unknown)', async () => {
      expect(await writtenForListing(listingOf({ chunksScanned: LIST_LIMIT - 1 }))).toEqual([]);
    });

    // A correct server only produces counts that are non-negative integers (chunk cardinalities) and a limit that
    // is a positive integer (the REST API rejects limit < 1). A value outside that cannot describe a real scan, so
    // the whole listing is malformed and presence is unknown: never "present", every declared document is written.
    // NaN and Infinity cannot come out of JSON, but a client may hand them over.
    const NOT_A_COUNT: Array<[string, unknown]> = [
      ['negative', -1],
      ['fractional', 1.5],
      ['NaN', Number.NaN],
      ['infinite', Number.POSITIVE_INFINITY],
      ['numeric-string', '3'],
      ['unsafe-integer', Number.MAX_SAFE_INTEGER + 1],
    ];
    type Listing = () => Promise<KbFixtureApiResponse>;
    const badFieldRows = (fields: string[], listingWith: (patch: Record<string, unknown>) => Listing): Array<[string, Listing]> =>
      fields.flatMap((field) => NOT_A_COUNT.map(([kind, value]): [string, Listing] => [`${kind} ${field}`, listingWith({ [field]: value })]));

    test.each<[string, Listing]>([
      ...badFieldRows(['chunksScanned', 'limit'], listingOf),
      ...badFieldRows(['chunkCount', 'totalChunks'], (patch) => listingOf({ documents: entriesWith(1, patch) })),
      ['zero limit', listingOf({ limit: 0 })],
      ['fractional limit above chunksScanned', listingOf({ limit: LIST_LIMIT + 0.5 })],
      // the CR-001 example: counts that are numbers but not counts
      ['negative chunksScanned with a fractional chunkCount', listingOf({ chunksScanned: -1, limit: 100, documents: entriesWith(1, { chunkCount: 1.5, totalChunks: 1 }) })],
      // one corrupt entry makes the response untrustworthy even when it names no declared document
      ['fractional chunkCount on an undeclared document', listingOf({ documents: [...entriesWith(-1), { uri: 'https://x/other/unrelated.md', chunkCount: 1.5, totalChunks: 1 }] })],
    ])('%s makes presence unknown', async (_label, listing) => {
      const logs: string[] = [];

      expect(await writtenForListing(listing, logs)).toEqual(everyUri);

      expect(logs).toEqual([expect.stringMatching(/presence unknown \(listing body is malformed/)]);
    });
  });

  describe('Negative Cases: what does not count as present', () => {
    test('a listed document with totalChunks 0 (or no chunks) is not present', async () => {
      const written = await writtenForListing(listingOf({ documents: entriesWith(0, { chunkCount: 0, totalChunks: 0 }) }));

      expect(written).toEqual([DOCS[0].uri]);
    });

    test('only an exact URI match counts: a similar listed URI does not satisfy a declared one', async () => {
      const kb = new FakeKbApi();
      kb.stored.set(`${DOCS[0].uri}?v=2`, { chunks: Array.from({ length: CHUNKS_PER_DOC }, () => ({ retired: false })), totalChunks: CHUNKS_PER_DOC });

      expect(await ensureFixtures(kb, DOCS, options)).toEqual(DOCS.map((d) => d.uri));
    });
  });

  describe('Negative Cases: a failed write is not swallowed', () => {
    test('ensure throws, naming the document, when a write is rejected by the API', async () => {
      const kb = new FakeKbApi();
      kb.putOverride = async () => ({ success: false, error: { code: 'INGEST_FAILED', message: 'embedding provider down' } });

      await expect(ensureFixtures(kb, DOCS, options)).rejects.toThrow(DOCS[0].uri);
      await expect(ensureFixtures(kb, DOCS, options)).rejects.toThrow(/INGEST_FAILED/);
    });

    test('ingestFixtures throws on a rejected write and stops at it', async () => {
      const kb = new FakeKbApi();
      kb.putOverride = async (uri) => (uri === DOCS[1].uri ? { success: false, error: { code: 'INGEST_FAILED' } } : { success: true });

      await expect(ingestFixtures(kb, DOCS, options)).rejects.toThrow(DOCS[1].uri);
      expect(kb.putUris()).toEqual([DOCS[0].uri, DOCS[1].uri]); // nothing is written after the failure
    });

    test('a write that rejects (network error) propagates', async () => {
      const kb = new FakeKbApi();
      kb.putOverride = async () => {
        throw new Error('socket hang up');
      };

      await expect(ensureFixtures(kb, DOCS, options)).rejects.toThrow('socket hang up');
    });
  });

  describe('Concurrent ingests of one uri: a write that loses the race is resubmitted', () => {
    const FIRST = DOCS[0]; // the location registry: the document every file writes first, at the same moment

    test('the wire codes are the ones the REST API sends (a product-side rename must fail here, not disable the retry)', () => {
      expect(INGEST_SUPERSEDED).toBe('INGEST_SUPERSEDED');
      expect(INGEST_VERSION_CONFLICT).toBe('INGEST_VERSION_CONFLICT');
    });

    test('INGEST_SUPERSEDED then accepted: ingestFixtures resubmits the same document and reports it written', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, FIRST.uri, [conflict('INGEST_SUPERSEDED')]);
      const logs: string[] = [];

      const written = await ingestFixtures(kb, DOCS, optionsLoggingTo(logs));

      expect(written).toEqual(DOCS.map((d) => d.uri));
      expect(kb.putUris()).toEqual([FIRST.uri, FIRST.uri, ...DOCS.slice(1).map((d) => d.uri)]);
      const [firstTry, secondTry] = kb.putCalls();
      expect(secondTry.body).toEqual(firstTry.body); // the same uri and the same bytes
      expect(secondTry.body).toEqual({ uri: FIRST.uri, content: readContent(FIRST) });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(FIRST.uri);
      expect(logs[0]).toContain('INGEST_SUPERSEDED');
      expect(logs[0]).toContain(`attempt 2 of ${MAX_ATTEMPTS}`);
    });

    test('INGEST_VERSION_CONFLICT then accepted is resubmitted too', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, DOCS[1].uri, [conflict('INGEST_VERSION_CONFLICT')]);
      const logs: string[] = [];

      const written = await ingestFixtures(kb, DOCS, optionsLoggingTo(logs));

      expect(written).toEqual(DOCS.map((d) => d.uri));
      expect(kb.putUris().filter((uri) => uri === DOCS[1].uri)).toHaveLength(2);
      expect(logs[0]).toContain('INGEST_VERSION_CONFLICT');
    });

    test('ensureFixtures resubmits a restored document that loses the race (the per-test path shares the helper)', async () => {
      const kb = new FakeKbApi(); // empty KB: every declared document is missing
      scriptPutsOf(kb, FIRST.uri, [conflict('INGEST_SUPERSEDED')]);

      const written = await ensureFixtures(kb, DOCS, options);

      expect(written).toEqual(DOCS.map((d) => d.uri));
      expect(kb.putUris().filter((uri) => uri === FIRST.uri)).toHaveLength(2);
    });

    test('a document that loses on every attempt but the last is accepted (boundary: the last attempt)', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(
        kb,
        FIRST.uri,
        Array.from({ length: MAX_ATTEMPTS - 1 }, (_, i) => conflict(i === 1 ? 'INGEST_VERSION_CONFLICT' : 'INGEST_SUPERSEDED'))
      );

      const written = await ingestFixtures(kb, DOCS, options);

      expect(written).toEqual(DOCS.map((d) => d.uri));
      expect(kb.putUris().filter((uri) => uri === FIRST.uri)).toHaveLength(MAX_ATTEMPTS);
    });

    test('losing on every attempt throws, naming the uri, the code and the attempts; no request after the last, no later document', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, FIRST.uri, Array.from({ length: MAX_ATTEMPTS + 3 }, () => conflict('INGEST_SUPERSEDED')));

      const failure = ingestFixtures(kb, DOCS, options);

      await expect(failure).rejects.toThrow(FIRST.uri);
      await expect(failure).rejects.toThrow(/INGEST_SUPERSEDED/);
      await expect(failure).rejects.toThrow(new RegExp(`${MAX_ATTEMPTS} attempts`));
      expect(kb.putUris()).toEqual(Array.from({ length: MAX_ATTEMPTS }, () => FIRST.uri));
    });

    test('a conflict is never reported as written: ensure and ingest both throw once the bound is reached', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, DOCS[2].uri, Array.from({ length: MAX_ATTEMPTS }, () => conflict('INGEST_VERSION_CONFLICT')));

      await expect(ensureFixtures(kb, DOCS, options)).rejects.toThrow(DOCS[2].uri);
      expect(kb.putUris().filter((uri) => uri === DOCS[2].uri)).toHaveLength(MAX_ATTEMPTS);
      expect(kb.putUris()).not.toContain(DOCS[3].uri); // nothing after the failed document
    });

    test.each([
      ['a 500 INGEST_ERROR', { success: false, error: { code: 'INGEST_ERROR', message: 'embedding provider down' } }],
      ['a failure that carries no code', { success: false, error: { message: 'boom' } }],
      ['a failure with no error at all', { success: false }],
      ['a different 409, DUPLICATE_CONTENT', { success: false, error: { code: 'DUPLICATE_CONTENT', message: 'similar document exists' } }],
      ['a different 409, DUPLICATE_URI', { success: false, error: { code: 'DUPLICATE_URI', message: 'already exists' } }],
      ['a failure that only names a conflict code in its text', { success: false, error: { message: 'INGEST_SUPERSEDED somewhere' } }],
      ['a failure whose error is a bare string', { success: false, error: 'INGEST_SUPERSEDED' }],
      ['a conflict code at the top of the body instead of under error', { success: false, code: 'INGEST_SUPERSEDED' }],
    ] as [string, KbFixtureApiResponse][])('%s is not retried: it throws on the first attempt, one request', async (_name, refusal) => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, FIRST.uri, [refusal, { success: true }]);

      await expect(ingestFixtures(kb, DOCS, options)).rejects.toThrow(FIRST.uri);

      expect(kb.putUris()).toEqual([FIRST.uri]);
    });

    test('a rejecting client is not retried: the rejection propagates after one request', async () => {
      const kb = new FakeKbApi();
      kb.putOverride = async () => {
        throw new Error('socket hang up');
      };

      await expect(ingestFixtures(kb, DOCS, options)).rejects.toThrow('socket hang up');

      expect(kb.putCalls()).toHaveLength(1);
    });

    test('a resubmission is logged with the version fields the API returned, so a rising conflict rate stays visible', async () => {
      const kb = new FakeKbApi();
      scriptPutsOf(kb, FIRST.uri, [conflict('INGEST_SUPERSEDED')]);
      const logs: string[] = [];

      await ingestFixtures(kb, [FIRST], optionsLoggingTo(logs));

      expect(logs.join('\n')).toMatch(/version 2/);
      expect(logs.join('\n')).toMatch(/version 4/);
    });
  });

  describe('Declared fixture catalogue', () => {
    const REGISTRY = 'https://x/nlp-kb/location-registry.md';
    const docsOf = (domain: string): string[] => [
      `https://x/${domain}/resolution-config.md`,
      `https://x/${domain}/spec-identity-catalogue.md`,
    ];

    test('the edge files declare the 5-domain set: their own 3 domains plus the gate\'s 2 (design D4 default)', () => {
      // The 3-vs-5-domain analysis of task 1.1 ran on 2026-11-28 and observed no difference in the edge
      // outcomes in 2 repeats. Design D4 keeps the 5-domain declaration. If the declaration is ever narrowed
      // to the 3 own domains, change this expectation together with EDGE_FIXTURE_DOMAINS.
      expect(EDGE_FIXTURE_DOMAINS).toEqual([
        'surgical-slice',
        'load-balancer',
        'ran-energy',
        'mobile-connectivity',
        'fixed-connectivity',
      ]);
      expect(EDGE_FIXTURES.map((d) => d.uri)).toEqual([
        REGISTRY,
        ...docsOf('surgical-slice'),
        ...docsOf('load-balancer'),
        ...docsOf('ran-energy'),
        ...docsOf('mobile-connectivity'),
        ...docsOf('fixed-connectivity'),
      ]);
    });

    test('the gate declares the location registry plus mobile-connectivity and fixed-connectivity only', () => {
      expect(GATE_FIXTURE_DOMAINS).toEqual(['mobile-connectivity', 'fixed-connectivity']);
      expect(GATE_FIXTURES.map((d) => d.uri)).toEqual([
        REGISTRY,
        ...docsOf('mobile-connectivity'),
        ...docsOf('fixed-connectivity'),
      ]);
    });

    test('every document the gate declares is also declared by the edge files (edge KB = the 5-domain steady state)', () => {
      const edge = new Set(EDGE_FIXTURES.map((d) => d.uri));
      for (const doc of GATE_FIXTURES) expect(edge.has(doc.uri)).toBe(true);
    });

    test('each catalogue entry names its source file under the KB checkout; the registry comes first; no URI repeats', () => {
      for (const catalogue of [EDGE_FIXTURES, GATE_FIXTURES]) {
        expect(catalogue[0]).toEqual({ uri: REGISTRY, source: 'location-registry.md' });
        const uris = catalogue.map((d) => d.uri);
        expect(new Set(uris).size).toBe(uris.length);
        for (const doc of catalogue.slice(1)) {
          expect(doc.uri).toBe(`https://x/${doc.source}`);
          expect(doc.source).toMatch(/^[a-z-]+\/(resolution-config|spec-identity-catalogue)\.md$/);
        }
      }
    });

    test('one uri maps to exactly one source across the sets that run together in the intent-edge-cases job (writers of a uri send the same bytes)', () => {
      const sourcesByUri = new Map<string, Set<string>>();
      for (const doc of [...EDGE_FIXTURES, ...GATE_FIXTURES, ...fixtureDocsForDomains(['surgical-slice'])]) {
        sourcesByUri.set(doc.uri, (sourcesByUri.get(doc.uri) ?? new Set<string>()).add(doc.source));
      }
      expect(sourcesByUri.size).toBeGreaterThan(0);
      for (const [uri, sources] of sourcesByUri) {
        expect({ uri, sources: [...sources] }).toEqual({ uri, sources: [expect.any(String)] });
      }
    });

    test('fixtureDocsForDomains returns only the registry for no domains and keeps the given domain order', () => {
      expect(fixtureDocsForDomains([]).map((d) => d.uri)).toEqual([REGISTRY]);
      expect(fixtureDocsForDomains(['ran-energy', 'surgical-slice']).map((d) => d.uri)).toEqual([
        REGISTRY,
        ...docsOf('ran-energy'),
        ...docsOf('surgical-slice'),
      ]);
    });
  });

  describe('installKbFixtureHooks: the beforeAll/beforeEach pair the edge files register', () => {
    // The two tests below depend on each other's order: hooks cannot be driven any other way than by running tests.
    const kb = new FakeKbApi();
    beforeAll(() => {
      vi.stubEnv('KUBECONFIG', '/work/kubeconfig-test.yaml'); // registered first, so it runs before the installed beforeAll
    });
    afterAll(() => {
      vi.unstubAllEnvs();
    });
    installKbFixtureHooks({ httpClient: kb }, DOCS, options);

    test('beforeAll ingests every declared document unconditionally, then beforeEach lists and writes nothing', () => {
      expect(kb.calls.map((call) => call.method)).toEqual([...DOCS.map(() => 'PUT'), 'GET']);
      expect(kb.putUris()).toEqual(DOCS.map((d) => d.uri));

      kb.stored.delete(DOCS[3].uri); // another file wipes one document between tests
      kb.resetCalls();
    });

    test('beforeEach restores only the document that went missing since the previous test', () => {
      expect(kb.calls).toEqual([
        { method: 'GET', path: KB_DOCUMENTS_LIST_PATH },
        { method: 'PUT', path: KB_INGEST_PATH, body: { uri: DOCS[3].uri, content: `content of ${DOCS[3].source}` } },
      ]);
    });
  });

  describe('Client seam', () => {
    test('HttpRestApiClient (what integrationTest.httpClient is) satisfies the client interface', () => {
      // Compile-time check (tsc): the edge files pass integrationTest.httpClient straight in, so base URL,
      // the nip.io Host header and the auth header stay whatever HttpRestApiClient already does today.
      const client = new HttpRestApiClient({ baseUrl: 'http://localhost:1' }) satisfies KbFixtureHttpClient;
      expect(typeof client.get).toBe('function');
      expect(typeof client.put).toBe('function');
    });
  });

  // The fixture files live in the examples/knowledgebase/im submodule, which is empty when it is not
  // initialised (some local worktrees). CI checks it out, so a catalogue entry that points at a file that
  // does not exist fails here, in a second, instead of in a 25-minute integration job.
  const kbDir = path.resolve(process.cwd(), KB_FIXTURE_BASE_DIR);
  describe.skipIf(!fs.existsSync(path.join(kbDir, 'location-registry.md')))('Fixture files on disk', () => {
    test('every declared source file exists and the default reader returns its content', () => {
      for (const doc of [...EDGE_FIXTURES, ...GATE_FIXTURES]) {
        expect(fs.existsSync(path.join(kbDir, doc.source)), doc.source).toBe(true);
        expect(readFixtureContent(doc).length, doc.source).toBeGreaterThan(0);
      }
    });
  });
});
