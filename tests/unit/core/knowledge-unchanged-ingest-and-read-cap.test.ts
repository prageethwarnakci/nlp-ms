/**
 * Unit Tests: an ingest of unchanged content writes nothing, a per-uri read at its cap is never
 * acted on silently, and a uri that grows large is logged (GitHub issue #264, OpenSpec change
 * skip-unchanged-kb-ingest-and-fail-at-cap).
 *
 * Everything real runs: `ingestKnowledgeDocument`, the `manageKnowledge` tool's `listVersions`,
 * `rollback` and `deleteByUri`, and `deleteChunksByUri`, against the stateful fake of the plugin
 * calls (_helpers/knowledge-store-fake.ts). The fake's chunker cuts 6-character chunks and gives
 * each the SHA-256 of its text as its checksum, as the plugin's chunker does.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { EmbeddingService } from '../../../src/core/embedding-service.js';
import {
  deleteChunksByUri,
  ingestKnowledgeDocument,
  KNOWLEDGE_URI_READ_CAPPED,
  URI_POINTS_WARN_THRESHOLD,
  URI_QUERY_LIMIT,
} from '../../../src/core/knowledge-ingestion.js';
import { reconcileKnowledgeUri } from '../../../src/core/knowledge-cutover-reconciler.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';
import type { Logger } from '../../../src/core/error-handling.js';
import { clearPluginStub, createEmbeddingStub } from './_helpers/vector-plugin-stub';
import { buildVersion, installKnowledgeStoreFake, type KnowledgeStoreFake } from './_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/unchanged.md';
/** Three 6-character chunks, and the same document with one chunk changed, one added, or two swapped. */
const DOC = 'AAAAAABBBBBBCCCCCC';
const DOC_EDITED = 'AAAAAABBBBBBDDDDDD';
const DOC_LONGER = 'AAAAAABBBBBBCCCCCCEEEEEE';
const DOC_REORDERED = 'BBBBBBAAAAAACCCCCC';

const log: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
let fake: KnowledgeStoreFake;
let embeddings: ReturnType<typeof createEmbeddingStub>;

/** The embedding service the next ingest constructs, reporting `model` as its model. */
function embedWith(model: string): void {
  embeddings = createEmbeddingStub({ dimensions: 3, status: { available: true, provider: 'openai', model, dimensions: 3 } });
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return embeddings.embeddingService as never;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fake = installKnowledgeStoreFake();
  embedWith('model-a');
});

afterEach(() => {
  clearPluginStub();
});

const ingestDoc = (content: string, metadata?: Record<string, unknown>, requestId = 'req-ingest') =>
  ingestKnowledgeDocument({ content, uri: URI, ...(metadata ? { metadata } : {}) }, log, requestId) as Promise<Record<string, unknown>>;

/** One `manageKnowledge` operation on the uri, and its parsed result. */
async function operate(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool({ uri: URI, ...args } as never, null, log, 'req-op');
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

/** What the plugin was asked to write or embed after `mark`. */
function writesSince(mark: { writes: number; embeds: number }) {
  return { writes: fake.writes.length - mark.writes, embeds: embeddings.generateEmbedding.mock.calls.length - mark.embeds };
}
const markNow = () => ({ writes: fake.writes.length, embeds: embeddings.generateEmbedding.mock.calls.length });

/** The stored versions of the uri and their states, as `listVersions` would group them. */
function versionStates(): Record<number, string> {
  const states: Record<number, string> = {};
  for (const point of fake.store.values()) {
    const v = point.payload.version as number;
    states[v] = point.payload.lifecycleState === 'retired' && states[v] !== 'active' ? 'retired' : 'active';
  }
  return states;
}

const UNCHANGED = (activeVersion: number) => ({ success: true, operation: 'ingest', unchanged: true, activeVersion, chunksCreated: 0, chunkIds: [], uri: URI });

const frontmatter = (domain: string, title = 'Title') =>
  `---\ntype: intent-resolution-config\ntitle: ${title}\ndescription: A document\ntags: [kb]\ntimestamp: '2026-12-04'\nscope: internal\nservice: [svc]\ndomain: ${domain}\n---\n`;

describe('an ingest of content the active version already holds writes nothing', () => {
  test('the same document again: no point written, nothing embedded, the active version kept and reported', async () => {
    expect(await ingestDoc(DOC)).toMatchObject({ success: true, chunksCreated: 3 });
    const mark = markNow();

    const result = await ingestDoc(DOC);

    expect(result).toMatchObject(UNCHANGED(1));
    // GitHub issue #346: the field of an unchanged pre-retired document is never on an active one's answer.
    expect(result.retiredVersion).toBeUndefined();
    expect(result.message).toContain('unchanged');
    expect(writesSince(mark)).toEqual({ writes: 0, embeds: 0 });
    expect(versionStates()).toEqual({ 1: 'active' });
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('unchanged'), expect.objectContaining({ requestId: 'req-ingest', uri: URI, activeVersion: 1 }));
  });

  test('the same document with the same frontmatter and caller metadata is unchanged too', async () => {
    const content = `${frontmatter('d1')}${DOC}`;
    await ingestDoc(content, { sourceIdentifier: 'src-1' });

    expect(await ingestDoc(content, { sourceIdentifier: 'src-1' })).toMatchObject(UNCHANGED(1));
  });

  /** Every stored payload rewritten by `rewrite`, as a store that returns its own form of what it was given would. */
  function rewriteStoredPayloads(rewrite: (payload: Record<string, unknown>) => Record<string, unknown>): void {
    for (const point of fake.store.values()) point.payload = rewrite(point.payload);
  }

  test('a stored payload whose object keys come back in another order, nested metadata too, is unchanged', async () => {
    const content = `${frontmatter('d1')}${DOC}`;
    const metadata = { sourceIdentifier: 'src-1', owner: { team: 'network', region: 'au' } };
    await ingestDoc(content, metadata);
    const reversed = (value: unknown): unknown =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value as Record<string, unknown>).reverse().map(([key, inner]) => [key, reversed(inner)]))
        : value;
    rewriteStoredPayloads((payload) => reversed(payload) as Record<string, unknown>);

    expect(await ingestDoc(content, metadata)).toMatchObject(UNCHANGED(1));
  });

  test('caller metadata whose stored JSON form differs from the value given (a Date, stored as its ISO string) is unchanged', async () => {
    const metadata = { reviewedAt: new Date('2026-12-01T00:00:00.000Z') };
    await ingestDoc(DOC, metadata);
    // Qdrant stores JSON; the fake keeps the Date object, so store what Qdrant would.
    rewriteStoredPayloads((payload) => JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);

    expect(await ingestDoc(DOC, metadata)).toMatchObject(UNCHANGED(1));
  });

  test.each([
    ['one chunk\'s text (its checksum)', DOC_EDITED],
    ['the chunk count', DOC_LONGER],
    ['the chunk order', DOC_REORDERED],
  ])('a change of %s writes a new version and retires the old one', async (_what, changed) => {
    await ingestDoc(DOC);

    const result = await ingestDoc(changed);

    expect(result).toMatchObject({ success: true });
    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
  });

  test.each([
    ['the caller metadata', { content: DOC, metadata: { sourceIdentifier: 'src-1' } }, { content: DOC, metadata: { sourceIdentifier: 'src-2' } }],
    ['a frontmatter field folded into the embedding (domain)', { content: `${frontmatter('d1')}${DOC}` }, { content: `${frontmatter('d2')}${DOC}` }],
    ['a frontmatter field only in the payload (title)', { content: `${frontmatter('d1', 'One')}${DOC}` }, { content: `${frontmatter('d1', 'Two')}${DOC}` }],
  ])('a change of %s writes a new version', async (_what, first, second) => {
    await ingestDoc(first.content, (first as { metadata?: Record<string, unknown> }).metadata);

    const result = await ingestDoc(second.content, (second as { metadata?: Record<string, unknown> }).metadata);

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
  });

  test('a change of embedding model writes a new version: every chunk records the model it was embedded with', async () => {
    await ingestDoc(DOC);
    expect([...fake.store.values()].map((point) => point.payload.embeddingModel)).toEqual(['openai/model-a/3', 'openai/model-a/3', 'openai/model-a/3']);

    embedWith('model-b');
    const result = await ingestDoc(DOC);

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
    expect(embeddings.generateEmbedding).toHaveBeenCalledTimes(3);
  });

  test('a stored checksum that differs from the new chunk\'s (same text, another checksum) is a change', async () => {
    await ingestDoc(DOC);
    [...fake.store.values()][1].payload.checksum = 'a checksum another chunker computed';

    expect((await ingestDoc(DOC)).unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
  });

  test('chunks stored before the model was recorded (no embeddingModel) count as changed', async () => {
    await ingestDoc(DOC);
    for (const point of fake.store.values()) delete point.payload.embeddingModel;

    expect((await ingestDoc(DOC)).unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
  });
});

describe('the comparison is against the active version only', () => {
  test('after a rollback, the retired newer version\'s content is a change and the active older version\'s content is not', async () => {
    await ingestDoc(DOC);
    await ingestDoc(DOC_EDITED);
    expect(await operate({ operation: 'rollback', version: 1 })).toMatchObject({ success: true, activeVersion: 1 });

    expect(await ingestDoc(DOC)).toMatchObject(UNCHANGED(1));
    const result = await ingestDoc(DOC_EDITED);
    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired', 3: 'active' });
  });

  test('two versions active (a stuck cutover): an ingest of the newer one\'s content still writes, and its cutover leaves one active version', async () => {
    await ingestDoc(DOC_EDITED);
    await ingestDoc(DOC);
    // The cutover of version 2 did not retire version 1.
    for (const point of fake.store.values()) point.payload.lifecycleState = 'active';

    const result = await ingestDoc(DOC);

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired', 3: 'active' });
  });

  test('an active version with a retired chunk (a rollback stopped half way) is not unchanged', async () => {
    await ingestDoc(DOC);
    [...fake.store.values()][0].payload.lifecycleState = 'retired';

    expect((await ingestDoc(DOC)).unchanged).toBeUndefined();
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('an active version with a stray chunk beyond its chunks is not unchanged', async () => {
    await ingestDoc(DOC);
    const last = [...fake.store.values()][2];
    fake.seed([{ id: `${last.id}-stray`, payload: { ...last.payload, chunkIndex: 3 } }]);

    expect((await ingestDoc(DOC)).unchanged).toBeUndefined();
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('an active version missing a chunk (a delete still running) is not unchanged', async () => {
    await ingestDoc(DOC);
    fake.store.delete([...fake.store.keys()][2]);

    expect((await ingestDoc(DOC)).unchanged).toBeUndefined();
    expect(fake.activeVersions(URI)).toEqual([2]);
  });
});

describe('the decision stays right beside concurrent lifecycle operations (#255 claim, #274 guard)', () => {
  const both = (a: () => Promise<unknown>, b: () => Promise<unknown>, script: string[]) => fake.interleave({ A: a, B: b }, script);

  test('two ingests of the active content that read at the same time: both unchanged, nothing written or refused', async () => {
    await ingestDoc(DOC);
    const mark = markNow();

    const results = await both(() => ingestDoc(DOC, undefined, 'req-a'), () => ingestDoc(DOC, undefined, 'req-b'), ['A vector_query', 'B vector_query']);

    expect(results).toMatchObject({ A: UNCHANGED(1), B: UNCHANGED(1) });
    expect(writesSince(mark)).toEqual({ writes: 0, embeds: 0 });
    expect(fake.refusedWrites).toEqual([]);
  });

  test('an ingest of the active content that reads while another ingest is storing a new version is not unchanged, and its version ends current', async () => {
    await ingestDoc(DOC);

    const results = await both(() => ingestDoc(DOC_EDITED, undefined, 'req-a'), () => ingestDoc(DOC, undefined, 'req-b'), [
      'A vector_query',
      'A vector_store', // A claims version 2: chunk 0 of 3 is stored and active
      'B vector_query', // B reads versions 1 and 2 both with active chunks: not a single active version
      'B vector_store', // B claims version 3
    ]);

    expect((results.B as Record<string, unknown>).unchanged).toBeUndefined();
    expect(results).toMatchObject({ B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expect([...fake.store.values()].filter((point) => point.payload.version === 3).map((point) => point.payload.content)).toEqual(['AAAAAA', 'BBBBBB', 'CCCCCC']);
  });

  test('an ingest that read the active content before another ingest wrote and cut over stays unchanged; the other one ends current, as if they ran in that order', async () => {
    await ingestDoc(DOC);

    const results = await both(() => ingestDoc(DOC_EDITED, undefined, 'req-a'), () => ingestDoc(DOC, undefined, 'req-b'), ['B vector_query', 'A vector_query']);

    expect(results).toMatchObject({ A: { success: true }, B: UNCHANGED(1) });
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('an ingest whose claim is lost to an ingest of the same document reads again, finds it current, and writes nothing more', async () => {
    await ingestDoc(DOC);
    const mark = markNow();

    const results = await both(() => ingestDoc(DOC_EDITED, undefined, 'req-a'), () => ingestDoc(DOC_EDITED, undefined, 'req-b'), [
      'A vector_query',
      'B vector_query', // both read version 1 and derive version 2
      'A vector_store', // A claims version 2
      'B vector_store', // B's claim of version 2 is lost: nothing stored
      'A vector_store',
      'A vector_store', // version 2 is complete
      'A vector_query', // A's cutover read
      ...Array<string>(3).fill('A vector_update_payload'), // A retires version 1; A is done
      'B vector_query', // B reads again: version 2 alone is active and holds B's document
    ]);

    expect(results).toMatchObject({ A: { success: true, chunksCreated: 3 }, B: UNCHANGED(2) });
    expect(fake.activeVersions(URI)).toEqual([2]);
    // A's three chunks and three retire flips; B's lost claim stored nothing.
    expect(writesSince(mark).writes).toBe(6);
  });

  test('an ingest of a rollback target\'s content that reads while the rollback is half applied (target active, previous not yet retired) writes, and one version ends active', async () => {
    await ingestDoc(DOC);
    await ingestDoc(DOC_EDITED);
    // The rollback activates version 1, then retires version 2: hold it before its first retire (the
    // first retire of any chunk of version 2; the ingest's own retires later are not held).
    let retiresOfVersion2 = 0;
    const gate = fake.hold('vector_update_payload', {
      when: (args) => (args.payload as Record<string, unknown>).version === 2 && (args.payload as Record<string, unknown>).lifecycleState === 'retired' && ++retiresOfVersion2 === 1,
    });
    const rollback = operate({ operation: 'rollback', version: 1 });
    await gate.reached;

    const result = await ingestDoc(DOC);
    gate.release();
    await rollback;

    expect(result.unchanged).toBeUndefined();
    expect(fake.activeVersions(URI)).toHaveLength(1);
  });
});

/**
 * GitHub issue #346 (OpenSpec change skip-unchanged-pre-retired-kb-ingest): a document whose frontmatter
 * declares it retired is stored retired while no version of its uri is active, so its uri has no active
 * version to compare with. The ingest compares with the uri's highest version instead.
 */
describe('a document the uri holds only as retired (pre-retired) is compared with its highest version', () => {
  /** `body` under frontmatter that declares `lifecycle` (retired, by default: archival content). */
  const declared = (body: string, { lifecycle = 'retired', title = 'T' }: { lifecycle?: string; title?: string } = {}) =>
    `---\ntype: intent-resolution-config\ntitle: ${title}\ndescription: D\ntags: [kb]\ntimestamp: '2026-12-04'\nscope: internal\nservice: [svc]\nlifecycle-state: ${lifecycle}\n---\n${body}`;
  const UNCHANGED_RETIRED = (retiredVersion: number) => ({ success: true, operation: 'ingest', unchanged: true, retiredVersion, chunksCreated: 0, chunkIds: [], uri: URI });
  const contentOf = (version: number) =>
    [...fake.store.values()]
      .filter((point) => point.payload.version === version)
      .sort((a, b) => (a.payload.chunkIndex as number) - (b.payload.chunkIndex as number))
      .map((point) => point.payload.content);

  test('the same pre-retired document again: nothing written or embedded, its retired version reported, and no activeVersion', async () => {
    expect(await ingestDoc(declared(DOC))).toMatchObject({ success: true, chunksCreated: 3 });
    expect(versionStates()).toEqual({ 1: 'retired' });
    const mark = markNow();

    const result = await ingestDoc(declared(DOC));

    expect(result).toMatchObject(UNCHANGED_RETIRED(1));
    expect(result.activeVersion).toBeUndefined();
    expect(result.message).toContain('unchanged');
    expect(writesSince(mark)).toEqual({ writes: 0, embeds: 0 });
    expect(versionStates()).toEqual({ 1: 'retired' });
    expect(fake.store.size).toBe(3);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('unchanged'), expect.objectContaining({ requestId: 'req-ingest', uri: URI, retiredVersion: 1 }));
  });

  test('ingested as git sync does, with the same caller metadata, every run after the first writes nothing', async () => {
    const metadata = { sourceIdentifier: 'src-1' };
    await ingestDoc(declared(DOC), metadata);

    for (let run = 0; run < 3; run++) expect(await ingestDoc(declared(DOC), metadata)).toMatchObject(UNCHANGED_RETIRED(1));
    expect(fake.store.size).toBe(3);
  });

  test.each([
    ['one chunk\'s text (its checksum)', { content: declared(DOC) }, { content: declared(DOC_EDITED) }],
    ['the chunk count', { content: declared(DOC) }, { content: declared(DOC_LONGER) }],
    ['the chunk order', { content: declared(DOC) }, { content: declared(DOC_REORDERED) }],
    ['the caller metadata', { content: declared(DOC), metadata: { sourceIdentifier: 'src-1' } }, { content: declared(DOC), metadata: { sourceIdentifier: 'src-2' } }],
    ['a frontmatter field (title)', { content: declared(DOC, { title: 'One' }) }, { content: declared(DOC, { title: 'Two' }) }],
  ])('a change of %s writes a new version, retired as the document declares', async (_what, first, second) => {
    await ingestDoc(first.content, (first as { metadata?: Record<string, unknown> }).metadata);

    const result = await ingestDoc(second.content, (second as { metadata?: Record<string, unknown> }).metadata);

    expect(result).toMatchObject({ success: true });
    expect(result.chunksCreated).toBeGreaterThan(0);
    expect(result.unchanged).toBeUndefined();
    expect(result.retiredVersion).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });
  });

  test('a change of embedding model writes a new version', async () => {
    await ingestDoc(declared(DOC));

    embedWith('model-b');
    const result = await ingestDoc(declared(DOC));

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });
  });

  test('only the highest version is compared: an older version\'s document is a change, the newest one\'s is not', async () => {
    await ingestDoc(declared(DOC));
    await ingestDoc(declared(DOC_EDITED));
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });

    expect(await ingestDoc(declared(DOC_EDITED))).toMatchObject(UNCHANGED_RETIRED(2));

    const back = await ingestDoc(declared(DOC));
    expect(back.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired', 3: 'retired' });
    expect(contentOf(3)).toEqual(['AAAAAA', 'BBBBBB', 'CCCCCC']);

    expect(await ingestDoc(declared(DOC))).toMatchObject(UNCHANGED_RETIRED(3));
  });

  test('a document that now declares lifecycle-state: active is written active over its retired version', async () => {
    await ingestDoc(declared(DOC));

    const result = await ingestDoc(declared(DOC, { lifecycle: 'active' }));

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
  });

  test('a document equal to a retired copy of itself, but that would be written active, is written and becomes the active version', async () => {
    // A frontmatter-less document is written active; its chunks were then retired outside the ingest
    // (as the integration helper setLifecycleStateByUri does in Qdrant), so the uri has no active version.
    await ingestDoc(DOC);
    for (const point of fake.store.values()) point.payload.lifecycleState = 'retired';

    const result = await ingestDoc(DOC);

    expect(result.unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'active' });
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('a highest version missing a chunk (an ingest still storing it, or one that stopped) is not unchanged', async () => {
    await ingestDoc(declared(DOC));
    fake.store.delete([...fake.store.keys()][2]);

    expect((await ingestDoc(declared(DOC))).unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });
  });

  test('a highest version with a stray chunk beyond its chunks is not unchanged', async () => {
    await ingestDoc(declared(DOC));
    const last = [...fake.store.values()][2];
    fake.seed([{ id: `${last.id}-stray`, payload: { ...last.payload, chunkIndex: 3 } }]);

    expect((await ingestDoc(declared(DOC))).unchanged).toBeUndefined();
    expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });
  });

  describe('beside concurrent ingests (#255 claim)', () => {
    const both = (a: () => Promise<unknown>, b: () => Promise<unknown>, script: string[]) => fake.interleave({ A: a, B: b }, script);

    test('two ingests of the stored pre-retired document that read at the same time: both unchanged, nothing written or refused', async () => {
      await ingestDoc(declared(DOC));
      const mark = markNow();

      const results = await both(() => ingestDoc(declared(DOC), undefined, 'req-a'), () => ingestDoc(declared(DOC), undefined, 'req-b'), ['A vector_query', 'B vector_query']);

      expect(results).toMatchObject({ A: UNCHANGED_RETIRED(1), B: UNCHANGED_RETIRED(1) });
      expect(writesSince(mark)).toEqual({ writes: 0, embeds: 0 });
      expect(fake.refusedWrites).toEqual([]);
    });

    test('an ingest whose claim is lost to an ingest of the same changed pre-retired document reads again, finds it stored, and writes nothing more', async () => {
      await ingestDoc(declared(DOC));
      const mark = markNow();

      const results = await both(() => ingestDoc(declared(DOC_EDITED), undefined, 'req-a'), () => ingestDoc(declared(DOC_EDITED), undefined, 'req-b'), [
        'A vector_query',
        'B vector_query', // both read version 1 and derive version 2
        'A vector_store', // A claims version 2
        'B vector_store', // B's claim of version 2 is lost: nothing stored
        'A vector_store',
        'A vector_store', // version 2 is complete, retired as declared
        'A vector_query', // A's cutover read: it stored nothing active, so it retires nothing; A is done
        'B vector_query', // B reads again: version 2 is the highest, complete, and holds B's document
      ]);

      expect(results).toMatchObject({ A: { success: true, chunksCreated: 3 }, B: UNCHANGED_RETIRED(2) });
      expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired' });
      // A's three chunks; B's lost claim stored nothing.
      expect(writesSince(mark).writes).toBe(3);
    });

    test('an ingest that reads while another ingest is storing a new pre-retired version is not unchanged, and its version is the newest', async () => {
      await ingestDoc(declared(DOC));

      const results = await both(() => ingestDoc(declared(DOC_EDITED), undefined, 'req-a'), () => ingestDoc(declared(DOC), undefined, 'req-b'), [
        'A vector_query',
        'A vector_store', // A claims version 2: chunk 0 of 3 is stored
        'B vector_query', // B reads version 2 as the highest, incomplete: not unchanged
        'B vector_store', // B claims version 3
      ]);

      expect((results.B as Record<string, unknown>).unchanged).toBeUndefined();
      expect(results).toMatchObject({ A: { success: true }, B: { success: true } });
      expect(versionStates()).toEqual({ 1: 'retired', 2: 'retired', 3: 'retired' });
      expect(contentOf(3)).toEqual(['AAAAAA', 'BBBBBB', 'CCCCCC']);
    });
  });
});

describe('a per-uri read that reaches URI_QUERY_LIMIT is never acted on as if it were complete', () => {
  /** A uri whose stored points fill the read limit with retired version 1, followed by active version 2 (3 chunks): the read returns version 1 only. */
  function seedPastTheCap(): void {
    fake.seed(buildVersion(URI, 1, { total: URI_QUERY_LIMIT, state: 'retired' }));
    fake.seed(buildVersion(URI, 2, { total: 3 }));
  }
  const capped = (operation: string) => ({
    success: false,
    error: { operation, code: KNOWLEDGE_URI_READ_CAPPED, uri: URI, readLimit: URI_QUERY_LIMIT },
  });

  test('ingest: a controlled error, nothing chunked, embedded or stored', async () => {
    seedPastTheCap();

    expect(await ingestDoc(DOC)).toMatchObject(capped('ingest'));
    expect(fake.writes).toEqual([]);
    expect(embeddings.generateEmbedding).not.toHaveBeenCalled();
    expect(fake.spy.mock.calls.filter(([, tool]) => tool === 'knowledge_chunk')).toEqual([]);
  });

  test('listVersions: a controlled error, not a partial list', async () => {
    seedPastTheCap();

    expect(await operate({ operation: 'listVersions' })).toMatchObject(capped('listVersions'));
  });

  test('rollback: a controlled error that says nothing was written, not "version does not exist"', async () => {
    seedPastTheCap();

    const result = await operate({ operation: 'rollback', version: 2 });

    expect(result).toMatchObject(capped('rollback'));
    expect((result.error as { message: string }).message).toContain('Nothing was written');
    expect(fake.writes).toEqual([]);
  });

  test('each refusal is one warning with the uri and the limit, not an error with a stack', async () => {
    seedPastTheCap();

    await ingestDoc(DOC);
    await operate({ operation: 'listVersions' });
    await operate({ operation: 'rollback', version: 2 });

    const refusals = vi.mocked(log.warn).mock.calls.filter(([message]) => message.includes('reached its limit'));
    expect(refusals.map(([message]) => message.split(':')[0])).toEqual([
      'Document ingestion refused',
      'ListVersions operation refused',
      'Rollback operation refused',
    ]);
    for (const [, context] of refusals) {
      expect(context).toMatchObject({ uri: URI, readLimit: URI_QUERY_LIMIT, reason: expect.stringContaining(`${URI_QUERY_LIMIT}`) });
    }
    expect(log.error).not.toHaveBeenCalled();
  });

  test('deleteByUri: deletes every point of the uri, reading again while a read was full', async () => {
    seedPastTheCap();

    expect(await operate({ operation: 'deleteByUri' })).toMatchObject({ success: true, chunksDeleted: URI_QUERY_LIMIT + 3 });
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('deleteChunksByUri (the git-sync delete of a file gone upstream): deletes every point', async () => {
    seedPastTheCap();

    expect(await deleteChunksByUri(URI, log, 'req-sync')).toBe(URI_QUERY_LIMIT + 3);
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('a delete whose full read returns a point it already deleted stops with an error instead of reading forever', async () => {
    seedPastTheCap();
    const firstPage = buildVersion(URI, 1, { total: URI_QUERY_LIMIT, state: 'retired' });
    // A plugin whose deletes do not take: every read returns the same full page.
    fake.rewriteQuery(() => true, (answer) => ({ ...answer, result: { success: true, data: firstPage } }));

    await expect(deleteChunksByUri(URI, log, 'req-sync')).rejects.toThrow('is still stored after its delete');
    expect(fake.queries).toHaveLength(2);
  });

  test('the ingest cutover\'s re-read at the cap falls back to the complete read from the start of the ingest', async () => {
    fake.seed(buildVersion(URI, 1, { total: URI_QUERY_LIMIT - 5, state: 'retired' }));
    fake.seed(buildVersion(URI, 2, { total: 3 }));

    const result = await ingestDoc(DOC); // 9998 points before, 10001 after its 3 chunks

    expect(result).toMatchObject({ success: true, chunksCreated: 3 });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expect(log.warn).toHaveBeenCalledWith(
      'Could not re-read the uri before the cutover; using the read from the start of the ingest',
      expect.objectContaining({ uri: URI, reason: expect.stringContaining(String(URI_QUERY_LIMIT)) })
    );
  });

  test('the cutover reconciler still skips such a uri as read-capped (its own check, unchanged)', async () => {
    seedPastTheCap();

    expect(await reconcileKnowledgeUri(URI, { logger: log, requestId: 'req-reconcile', graceMs: 3_600_000 })).toMatchObject({ status: 'skipped', reason: 'read-capped' });
  });
});

describe('a uri that holds more than URI_POINTS_WARN_THRESHOLD points is logged at each ingest', () => {
  const GROWTH = 'The uri holds many stored points: its retired versions are never removed (GitHub issue #264)';

  test('above the threshold: one warning with the uri and the counts, and the ingest goes on', async () => {
    fake.seed(buildVersion(URI, 1, { total: URI_POINTS_WARN_THRESHOLD - 2, state: 'retired' }));
    fake.seed(buildVersion(URI, 2, { total: 3 }));

    expect(await ingestDoc(DOC)).toMatchObject({ success: true });

    const warnings = vi.mocked(log.warn).mock.calls.filter(([message]) => message === GROWTH);
    expect(warnings).toEqual([[GROWTH, { requestId: 'req-ingest', uri: URI, points: URI_POINTS_WARN_THRESHOLD + 1, versions: 2, warnAbovePoints: URI_POINTS_WARN_THRESHOLD, readLimit: URI_QUERY_LIMIT }]]);
  });

  test('at the threshold: no warning', async () => {
    fake.seed(buildVersion(URI, 1, { total: URI_POINTS_WARN_THRESHOLD - 3, state: 'retired' }));
    fake.seed(buildVersion(URI, 2, { total: 3 }));

    await ingestDoc(DOC);

    expect(vi.mocked(log.warn).mock.calls.filter(([message]) => message === GROWTH)).toEqual([]);
  });

  test('the threshold is half the read limit', () => {
    expect(URI_POINTS_WARN_THRESHOLD).toBe(URI_QUERY_LIMIT / 2);
  });
});
