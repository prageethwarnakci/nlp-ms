/**
 * Integration Test: concurrent ingests of one uri (GitHub issue #246)
 *
 * OpenSpec change guard-concurrent-kb-ingest-versions. Two PUTs of one uri that overlap used to derive
 * the same version, write the same point ids and both report success, so one document was lost or
 * the stored version was a blend of both. In the test cluster every ingest runs as its own Kubernetes
 * Job (KNOWLEDGE_INGESTION_MODE=job), so two PUTs really overlap, for the whole embedding phase of
 * the Jobs, against the real plugin and Qdrant.
 *
 * Which of the two documents ends up current, and whether the other caller gets a success or one of
 * the two controlled conflict codes, depends on how the Jobs interleave, so this test asserts only
 * what must hold for EVERY interleaving (the deterministic interleavings are pinned by
 * tests/unit/core/knowledge-ingestion-concurrent-version.test.ts):
 *   - every caller gets a success or one of the two controlled 409 codes, and at least one succeeds;
 *   - exactly one version of the uri is active afterwards;
 *   - the active version is ONE whole document: one totalChunks, chunk indexes 0..totalChunks-1 each
 *     exactly once, and every chunk is the same document's (no blend);
 *   - a later, non-overlapping PUT is accepted and leaves only its own version active.
 *
 * Endpoints: POST/PUT /api/v1/knowledge, GET /api/v1/knowledge/versions, GET /api/v1/knowledge,
 * DELETE /api/v1/knowledge?uri=
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

const CONFLICT_CODE = expect.stringMatching(/^(INGEST_SUPERSEDED|INGEST_VERSION_CONFLICT)$/);

interface VersionInfo {
  version: number;
  lifecycleState: 'active' | 'retired';
}

interface SearchedChunk {
  content: string;
  chunkIndex: number;
  totalChunks: number;
}

/**
 * A document of `paragraphs` paragraphs of about 400 characters each. The chunker splits at about
 * 1000 characters with a 200 character overlap, so 7 paragraphs make three or four chunks and 4
 * paragraphs make two or three. Every paragraph names the document's marker, so every chunk of the
 * document contains it and a chunk of the other document cannot be mistaken for it.
 */
function document(marker: string, topic: string, paragraphs: number): string {
  return Array.from({ length: paragraphs }, (_, index) =>
    [
      `Section ${index + 1} of ${marker} covers ${topic}.`,
      `The ${marker} runbook explains how operators of the ${topic} platform plan capacity,`,
      `rotate credentials, review audit trails and rehearse recovery for the ${topic} service.`,
      `Each review of ${marker} records the owner, the date, the change window and the rollback`,
      `plan, and the ${marker} checklist is signed off by two engineers before a change to the`,
      `${topic} service is released to production environments across every region we operate.`,
    ].join(' ')
  ).join('\n\n');
}

describe.concurrent('KB concurrent ingests of one uri (GitHub issue #246)', () => {
  const integrationTest = new IntegrationTest();
  const testId = Date.now();
  const uri = `https://github.com/test-org/test-repo/blob/main/docs/concurrent-ingest-${testId}.md`;
  // Distinct vocabulary so the pre-ingest duplicate-content check does not match another test's document.
  const markerA = `quillfeather${testId}alpha`;
  const markerB = `marblethrush${testId}bravo`;
  const markerC = `copperwren${testId}charlie`;

  const cleanup = () => integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);

  beforeAll(async () => {
    await cleanup();
  }, 120000);

  afterAll(async () => {
    await cleanup();
  }, 120000);

  async function versionsOf(): Promise<VersionInfo[]> {
    const response = await integrationTest.httpClient.get(`/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`);
    expect(response, `listVersions: ${JSON.stringify(response)}`).toMatchObject({ success: true, data: { uri } });
    return (response.data as { versions: VersionInfo[] }).versions;
  }

  /** The default search sees active chunks only. Qdrant indexes new points asynchronously, so wait for them. */
  async function activeChunks(marker: string): Promise<SearchedChunk[]> {
    let chunks: SearchedChunk[] = [];
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const response = await integrationTest.httpClient.get(
        `/api/v1/knowledge?q=${encodeURIComponent(marker)}&limit=50&uriFilter=${encodeURIComponent(uri)}`
      );
      chunks = ((response.data as { chunks?: SearchedChunk[] } | undefined)?.chunks ?? []) as SearchedChunk[];
      if (chunks.length > 0) return chunks;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return chunks;
  }

  test('two overlapping PUTs never share a version or blend; each caller gets a success or a controlled 409; a later PUT retires the previous version', async () => {
    // ── The uri exists (version 1), as for a normal update ──
    const seed = await integrationTest.httpClient.post('/api/v1/knowledge', {
      uri,
      content: document(markerA, 'seed baseline', 3),
    });
    expect(seed, `seed ingest: ${JSON.stringify(seed)}`).toMatchObject({ success: true });

    // ── Two PUTs at once, with different chunk counts ──
    const [first, second] = await Promise.all([
      integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: document(markerA, 'network operations', 7) }),
      integrationTest.httpClient.put('/api/v1/knowledge', { uri, content: document(markerB, 'storage operations', 4) }),
    ]);

    const outcomes = [first, second];
    for (const outcome of outcomes) {
      if (!outcome.success) {
        expect(outcome, `a failed overlapping PUT must be a controlled conflict: ${JSON.stringify(outcome)}`).toMatchObject({
          success: false,
          error: { code: CONFLICT_CODE },
        });
      }
    }
    expect(
      outcomes.filter((outcome) => outcome.success).length,
      `at least one PUT must succeed: ${JSON.stringify(outcomes)}`
    ).toBeGreaterThanOrEqual(1);

    // ── Exactly one active version, and the numbering has no duplicates ──
    const versions = await versionsOf();
    const numbers = versions.map((version) => version.version);
    expect(new Set(numbers).size, `versions: ${JSON.stringify(versions)}`).toBe(numbers.length);
    expect(
      versions.filter((version) => version.lifecycleState === 'active').length,
      `exactly one active version: ${JSON.stringify(versions)}`
    ).toBe(1);
    // Version 1 is the seed; at least one overlapping PUT was stored after it.
    expect(numbers.length, `versions: ${JSON.stringify(versions)}`).toBeGreaterThanOrEqual(2);

    // ── The active version is one whole document: no blend ──
    const chunks = await activeChunks(`${markerA} ${markerB}`);
    expect(chunks.length, 'the active version is searchable').toBeGreaterThan(0);
    const totals = new Set(chunks.map((chunk) => chunk.totalChunks));
    expect(totals.size, `one totalChunks in the active version: ${JSON.stringify(chunks)}`).toBe(1);
    const [total] = [...totals];
    expect(
      chunks.map((chunk) => chunk.chunkIndex).sort((a, b) => a - b),
      `chunk indexes 0..${total - 1} each exactly once`
    ).toMatchObject(Array.from({ length: total }, (_, index) => index));
    const documentsPresent = [markerA, markerB].filter((marker) => chunks.every((chunk) => chunk.content.includes(marker)));
    expect(
      documentsPresent.length,
      `every chunk of the active version belongs to the same single document: ${JSON.stringify(chunks)}`
    ).toBe(1);

    // ── A later PUT that does not overlap is accepted and is the only active version ──
    const later = await integrationTest.httpClient.put('/api/v1/knowledge', {
      uri,
      content: document(markerC, 'database operations', 3),
    });
    expect(later, `later PUT: ${JSON.stringify(later)}`).toMatchObject({ success: true });

    const finalVersions = await versionsOf();
    const highest = Math.max(...finalVersions.map((version) => version.version));
    expect(highest, `finalVersions: ${JSON.stringify(finalVersions)}`).toBeGreaterThan(Math.max(...numbers));
    expect(
      finalVersions.filter((version) => version.lifecycleState === 'active'),
      `only the latest version is active: ${JSON.stringify(finalVersions)}`
    ).toMatchObject([{ version: highest, lifecycleState: 'active' }]);
  }, 900000);
});
