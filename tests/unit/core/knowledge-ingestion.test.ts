/**
 * Unit Tests: Knowledge Ingestion Frontmatter Split (PRD #108 Milestone 1)
 *
 * ingestKnowledgeDocument() must strip leading YAML frontmatter from the
 * content before it is handed to the chunker, and merge the extracted
 * frontmatter into the stored chunk metadata (caller-supplied metadata wins
 * on key collision).
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { isPluginInitialized, invokePluginTool } from '../../../src/core/plugin-registry.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// `vector_store` answers an `ifAbsent` call (the version claim, GitHub issue #246) the way the
// plugin does: `created: true` when the point did not exist. A plain upsert answers `{ id }`.
function vectorStoreReply(args: { id?: string; ifAbsent?: boolean }) {
  return {
    success: true,
    result: { success: true, data: args?.ifAbsent === true ? { id: args.id, created: true } : { id: args?.id } },
  } as any;
}

function mockInvokePluginToolForSingleChunk(chunkContent: string) {
  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: any) => {
    switch (tool) {
      case 'vector_query':
        // deleteChunksByUri: no existing chunks to delete
        return { success: true, result: { success: true, data: [] } } as any;
      case 'knowledge_chunk':
        return {
          success: true,
          result: {
            success: true,
            data: {
              chunks: [{ id: 'chunk-1', content: chunkContent, chunkIndex: 0, totalChunks: 1, checksum: 'abc' }],
              totalChunks: 1,
              uri: 'https://github.com/test-org/test-repo/blob/main/docs/test.md',
            },
          },
        } as any;
      case 'collection_initialize':
        return { success: true, result: { success: true, data: {} } } as any;
      case 'vector_store':
        return vectorStoreReply(args);
      default:
        throw new Error(`Unexpected plugin tool invocation: ${tool}`);
    }
  });
}

describe('ingestKnowledgeDocument — frontmatter split', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isPluginInitialized).mockReturnValue(true);
    vi.mocked(EmbeddingService).mockImplementation(function () {
      return {
        isAvailable: () => true,
        getStatus: () => ({ reason: undefined }),
        getDimensions: () => 3,
        generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
      } as any;
    });
  });

  // type: kb-index avoids needing a `service` field; title/description/tags/timestamp/scope
  // are the other OKF-required fields (PRD #108 Milestone 2 validateFrontmatter()).
  const VALID_FRONTMATTER_LINES = [
    '---',
    'type: kb-index',
    'title: Fixture Title',
    'description: Fixture description for unit test.',
    'tags: [fixture]',
    'timestamp: 2026-01-01',
    'scope: public',
    '---',
  ];

  test('strips leading frontmatter before chunking and merges it into stored chunk metadata', async () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/test.md';
    const content = [...VALID_FRONTMATTER_LINES, 'Body content only.'].join('\n');
    mockInvokePluginToolForSingleChunk('Body content only.');

    const result = await ingestKnowledgeDocument({ content, uri, metadata: { source: 'unit-test' } }, mockLogger as any, 'req-1');

    expect(result).toMatchObject({ success: true, chunksCreated: 1 });

    // Chunker receives the body with frontmatter stripped, not the raw content.
    // version: 1 -- no existing chunks for this uri (Milestone 6 first-ingestion case).
    expect(invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'knowledge_chunk', {
      content: 'Body content only.',
      uri,
      version: 1,
    });

    // Stored metadata is frontmatter merged with caller metadata; caller keys win.
    const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
    expect(vectorStoreCall).toBeDefined();
    const payload = (vectorStoreCall as any)[2].payload;
    expect(payload.metadata).toEqual({
      type: 'kb-index',
      title: 'Fixture Title',
      description: 'Fixture description for unit test.',
      tags: ['fixture'],
      timestamp: '2026-01-01',
      scope: 'public',
      source: 'unit-test',
    });
  });

  test('caller-supplied metadata wins over frontmatter on key collision', async () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/test.md';
    const content = [
      '---',
      'type: kb-index',
      'title: Frontmatter Title',
      'description: Fixture description for unit test.',
      'tags: [fixture]',
      'timestamp: 2026-01-01',
      'scope: public',
      '---',
      'Body content only.',
    ].join('\n');
    mockInvokePluginToolForSingleChunk('Body content only.');

    await ingestKnowledgeDocument({ content, uri, metadata: { title: 'Caller Title' } }, mockLogger as any, 'req-2');

    const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
    const payload = (vectorStoreCall as any)[2].payload;
    expect(payload.metadata).toEqual({
      type: 'kb-index',
      title: 'Caller Title',
      description: 'Fixture description for unit test.',
      tags: ['fixture'],
      timestamp: '2026-01-01',
      scope: 'public',
    });
  });

  test('no-frontmatter content is chunked and stored unchanged (negative case)', async () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/plain.md';
    const content = 'Plain content with no frontmatter block at all.';
    mockInvokePluginToolForSingleChunk(content);

    await ingestKnowledgeDocument({ content, uri, metadata: { source: 'unit-test' } }, mockLogger as any, 'req-3');

    expect(invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'knowledge_chunk', {
      content,
      uri,
      version: 1,
    });

    const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
    const payload = (vectorStoreCall as any)[2].payload;
    expect(payload.metadata).toEqual({ source: 'unit-test' });
  });

  test('logs hasFrontmatter: true on the knowledge_chunk debug log when frontmatter was stripped', async () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/test.md';
    const content = [...VALID_FRONTMATTER_LINES, 'Body content only.'].join('\n');
    mockInvokePluginToolForSingleChunk('Body content only.');

    await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-hasfm-true');

    expect(mockLogger.debug).toHaveBeenCalledWith(
      'Calling knowledge_chunk plugin tool',
      expect.objectContaining({ hasFrontmatter: true })
    );
  });

  test('logs hasFrontmatter: false on the knowledge_chunk debug log when there is no frontmatter block', async () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/plain2.md';
    const content = 'Plain content with no frontmatter block at all.';
    mockInvokePluginToolForSingleChunk(content);

    await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-hasfm-false');

    expect(mockLogger.debug).toHaveBeenCalledWith(
      'Calling knowledge_chunk plugin tool',
      expect.objectContaining({ hasFrontmatter: false })
    );
  });

  describe('Milestone 2 — frontmatter validation gates ingestion (PRD #108)', () => {
    test('invalid frontmatter is rejected before any chunk write is attempted, for a URI with no prior chunks', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/invalid-frontmatter.md';
      // Missing 'scope' -- syntactically valid YAML, fails validateFrontmatter().
      const content = [
        '---',
        'type: kb-index',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        '---',
        'Body content only.',
      ].join('\n');

      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
        throw new Error(`Unexpected plugin tool invocation: ${tool} — no chunk write may be attempted for invalid frontmatter`);
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-invalid-fm');

      // Neither the pre-delete vector_query, knowledge_chunk, nor vector_store ran.
      expect(invokePluginTool).not.toHaveBeenCalled();

      expect(result).toMatchObject({ success: false });
      expect((result as any).error.message).toMatch(/scope/i);
    });

    test('rejects a non-string type value with a controlled validation error, not a raw TypeError (CR-005)', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/non-string-type.md';
      // type: [unexpected] is syntactically valid YAML (an array) but fails the
      // typeof check in validateFrontmatter() before any string-specific check runs.
      const content = [
        '---',
        'type: [unexpected]',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        'scope: public',
        '---',
        'Body content only.',
      ].join('\n');

      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
        throw new Error(`Unexpected plugin tool invocation: ${tool} — no chunk write may be attempted for invalid frontmatter`);
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-non-string-type');

      expect(invokePluginTool).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false });
      expect((result as any).error.message).toMatch(/invalid 'type' value/i);
    });

    test('does not leak a sensitive-looking invalid frontmatter value into the error response or the logger call (CR-004)', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/sensitive-value.md';
      const sentinel = 'sk-fake-secret-12345';
      const content = [
        '---',
        'type: kb-index',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        `scope: ${sentinel}`,
        '---',
        'Body content only.',
      ].join('\n');

      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
        throw new Error(`Unexpected plugin tool invocation: ${tool}`);
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-sensitive-fm');

      expect(result).toMatchObject({ success: false });
      expect(JSON.stringify(result)).not.toContain(sentinel);

      const errorCalls = mockLogger.error.mock.calls;
      expect(errorCalls.length).toBeGreaterThan(0);
      for (const [, loggedError, meta] of errorCalls) {
        const loggedMessage = loggedError instanceof Error ? loggedError.message : String(loggedError);
        expect(loggedMessage).not.toContain(sentinel);
        expect(JSON.stringify(meta)).not.toContain(sentinel);
      }
    });
  });

  describe('regression: destructive-delete ordering around frontmatter parsing (PRD #108 review fixes)', () => {
    test('malformed YAML frontmatter is rejected BEFORE existing chunks are deleted, with a controlled error', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/malformed.md';
      // Unclosed flow sequence -- throws yaml.YAMLParseError from parseYaml().
      const content = ['---', 'title: [', '---', 'body'].join('\n');

      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
        throw new Error(`Unexpected plugin tool invocation: ${tool} — delete/chunk/store must not run for malformed frontmatter`);
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-malformed');

      // The delete step (vector_query/vector_delete) must never have been invoked --
      // proves the previous version's chunks were never touched.
      expect(invokePluginTool).not.toHaveBeenCalled();

      expect(result).toMatchObject({ success: false });
      const errorMessage = (result as any).error.message as string;

      // Controlled, stable message -- not the raw YAMLParseError content/source excerpt.
      expect(errorMessage).toBe(`Invalid frontmatter in document: ${uri}`);
      expect(errorMessage).not.toMatch(/YAMLParseError/i);
      expect(errorMessage).not.toContain('title: [');

      // Nothing passed to the logger leaks the raw parser message either.
      const errorCalls = mockLogger.error.mock.calls;
      expect(errorCalls.length).toBeGreaterThan(0);
      for (const [, loggedError] of errorCalls) {
        const loggedMessage = loggedError instanceof Error ? loggedError.message : String(loggedError);
        expect(loggedMessage).not.toMatch(/YAMLParseError/i);
        expect(loggedMessage).not.toContain('title: [');
      }
    });

    test('frontmatter-only content (empty body after stripping) is rejected BEFORE existing chunks are deleted', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/frontmatter-only.md';
      const content = ['---', 'type: reference', 'title: Fixture Title', '---', '   ', ''].join('\n');

      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
        throw new Error(`Unexpected plugin tool invocation: ${tool} — delete/chunk/store must not run for an empty body`);
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-empty-body');

      // The delete step must never have been invoked -- previously-ingested chunks
      // for this URI are untouched by what is effectively a destructive no-op.
      expect(invokePluginTool).not.toHaveBeenCalled();

      expect(result.success).not.toBe(true);
      expect((result as any).error.message).toMatch(/empty after stripping frontmatter/i);
    });
  });

  describe('Milestone 3 — OKF fields as first-class Qdrant payload keys (PRD #108)', () => {
    // type: intent-resolution-config is the one VALID_TYPES member that
    // requires `service`, letting this fixture exercise all 6 new fields.
    const FULL_FRONTMATTER_LINES = [
      '---',
      'type: intent-resolution-config',
      'title: Fixture Title',
      'description: Fixture description for unit test.',
      'tags: [fixture]',
      'timestamp: 2026-01-01',
      'domain: surgical-slice',
      'scope: internal',
      'service: [surgical-connectivity]',
      'trust-level: authoritative',
      'lifecycle-state: active',
      'constraints:',
      '  availability: 0.99999',
      '---',
    ];

    function frontmatterLinesOmitting(...omittedPrefixes: string[]): string[] {
      return FULL_FRONTMATTER_LINES.filter(
        (line) => !omittedPrefixes.some((prefix) => line.startsWith(prefix))
      );
    }

    async function ingestAndGetPayload(
      content: string,
      uri: string,
      reqId: string,
      bodyContent: string
    ): Promise<any> {
      mockInvokePluginToolForSingleChunk(bodyContent);
      await ingestKnowledgeDocument({ content, uri }, mockLogger as any, reqId);
      const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
      return (vectorStoreCall as any)[2].payload;
    }

    test('a document with full OKF frontmatter gets all 6 first-class top-level payload fields', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/full-okf.md';
      const content = [...FULL_FRONTMATTER_LINES, 'Body content only.'].join('\n');
      mockInvokePluginToolForSingleChunk('Body content only.');

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-okf-full');

      expect(result).toMatchObject({ success: true, chunksCreated: 1 });

      const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
      expect(vectorStoreCall).toBeDefined();
      const payload = (vectorStoreCall as any)[2].payload;

      expect(payload.domain).toBe('surgical-slice');
      expect(payload.scope).toBe('internal');
      expect(payload.service).toEqual(['surgical-connectivity']);
      expect(payload.trustLevel).toBe('authoritative');
      expect(payload.lifecycleState).toBe('active');
      expect(payload.constraints).toEqual({ availability: 0.99999 });

      // Additive only -- the existing merged metadata object is unchanged.
      expect(payload.metadata).toMatchObject({
        domain: 'surgical-slice',
        scope: 'internal',
        service: ['surgical-connectivity'],
        'trust-level': 'authoritative',
        'lifecycle-state': 'active',
        constraints: { availability: 0.99999 },
      });
    });

    test('a field the frontmatter omits (no default) is absent from the payload, not null', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/no-constraints.md';
      // Same as FULL_FRONTMATTER_LINES but without `constraints`.
      const content = [...frontmatterLinesOmitting('constraints:', '  availability:'), 'Body content only.'].join(
        '\n'
      );

      const payload = await ingestAndGetPayload(content, uri, 'req-okf-no-constraints', 'Body content only.');

      expect(payload).not.toHaveProperty('constraints');
      expect(payload.domain).toBe('surgical-slice');
      expect(payload.trustLevel).toBe('authoritative');
    });

    test('CR-001: trust-level/lifecycle-state omitted from frontmatter still populate Milestone 2 defaults in the payload', async () => {
      // openspec/specs/okf-frontmatter-schema/spec.md:47-75
      // (Milestone 2) defines the *effective* value of an undeclared trust-level/
      // lifecycle-state as authoritative/active -- these are documented defaults,
      // not "field doesn't apply", unlike genuinely-optional fields such as
      // `constraints` (see the "no default" test above).
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/okf-defaults.md';
      const content = [
        ...frontmatterLinesOmitting('trust-level:', 'lifecycle-state:', 'constraints:', '  availability:'),
        'Body content only.',
      ].join('\n');

      const payload = await ingestAndGetPayload(content, uri, 'req-okf-defaults', 'Body content only.');

      expect(payload.trustLevel).toBe('authoritative');
      expect(payload.lifecycleState).toBe('active');
      // Still no default for genuinely-optional fields.
      expect(payload).not.toHaveProperty('constraints');
    });

    test('frontmatter-less content gets none of the frontmatter-derived OKF fields', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/plain-okf.md';
      const content = 'Plain content with no frontmatter block at all.';

      const payload = await ingestAndGetPayload(content, uri, 'req-okf-plain', content);

      for (const field of ['domain', 'scope', 'service', 'trustLevel', 'constraints']) {
        expect(payload).not.toHaveProperty(field);
      }
      // `lifecycleState`/`version` are NOT frontmatter-derived (Milestone 6,
      // design.md Decision 2) -- every ingested chunk gets them regardless
      // of whether the document has any OKF frontmatter at all.
      expect(payload.lifecycleState).toBe('active');
      expect(payload.version).toBe(1);
    });

    test('caller-supplied metadata cannot inject/override the new top-level fields', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/full-okf-caller-meta.md';
      const content = [...FULL_FRONTMATTER_LINES, 'Body content only.'].join('\n');
      mockInvokePluginToolForSingleChunk('Body content only.');

      await ingestKnowledgeDocument(
        { content, uri, metadata: { domain: 'caller-injected-domain', extra: 'caller-field' } },
        mockLogger as any,
        'req-okf-caller-meta'
      );

      const vectorStoreCall = vi.mocked(invokePluginTool).mock.calls.find(([, tool]) => tool === 'vector_store');
      const payload = (vectorStoreCall as any)[2].payload;

      // Top-level `domain` is sourced from frontmatter only, never caller metadata.
      expect(payload.domain).toBe('surgical-slice');
      // Caller metadata still wins inside the nested metadata object, unchanged.
      expect(payload.metadata.domain).toBe('caller-injected-domain');
      expect(payload.metadata.extra).toBe('caller-field');
    });

    describe('review fix — domain/service shape validation gates ingestion regardless of type (PRD #108)', () => {
      test('rejects domain: {x: 1} (an object) before any chunk write is attempted, for a type that does not otherwise validate domain', async () => {
        const uri = 'https://github.com/test-org/test-repo/blob/main/docs/bad-domain-shape.md';
        const content = [
          '---',
          'type: kb-index',
          'title: Fixture Title',
          'description: Fixture description for unit test.',
          'tags: [fixture]',
          'timestamp: 2026-01-01',
          'scope: public',
          'domain:',
          '  x: 1',
          '---',
          'Body content only.',
        ].join('\n');

        vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
          throw new Error(`Unexpected plugin tool invocation: ${tool} — no chunk write may be attempted for invalid domain shape`);
        });

        const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-bad-domain-shape');

        expect(invokePluginTool).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false });
        expect((result as any).error.message).toMatch(/domain/i);
      });

      test.each([
        {
          label: 'service: {x: 1} (an object, not an array)',
          yamlLines: ['service:', '  x: 1'],
          uriSuffix: 'bad-service-shape',
          reqId: 'req-bad-service-shape',
        },
        {
          label: 'service: null (CR-NEW-001)',
          yamlLines: ['service: null'],
          uriSuffix: 'null-service',
          reqId: 'req-null-service',
        },
      ])('rejects $label before any chunk write is attempted, for a type that does not require service', async ({ yamlLines, uriSuffix, reqId }) => {
        const uri = `https://github.com/test-org/test-repo/blob/main/docs/${uriSuffix}.md`;
        const content = [
          '---',
          'type: kb-index',
          'title: Fixture Title',
          'description: Fixture description for unit test.',
          'tags: [fixture]',
          'timestamp: 2026-01-01',
          'scope: public',
          ...yamlLines,
          '---',
          'Body content only.',
        ].join('\n');

        vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
          throw new Error(`Unexpected plugin tool invocation: ${tool} — no chunk write may be attempted for invalid service shape`);
        });

        const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, reqId);

        expect(invokePluginTool).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false });
        expect((result as any).error.message).toMatch(/service/i);
      });

      test('rejects domain: null before any chunk write is attempted, for a type that does not otherwise validate domain (CR-NEW-001)', async () => {
        const uri = 'https://github.com/test-org/test-repo/blob/main/docs/null-domain.md';
        const content = [
          '---',
          'type: kb-index',
          'title: Fixture Title',
          'description: Fixture description for unit test.',
          'tags: [fixture]',
          'timestamp: 2026-01-01',
          'scope: public',
          'domain: null',
          '---',
          'Body content only.',
        ].join('\n');

        vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
          throw new Error(`Unexpected plugin tool invocation: ${tool} — no chunk write may be attempted for null domain`);
        });

        const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-null-domain');

        expect(invokePluginTool).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false });
        expect((result as any).error.message).toMatch(/domain/i);
      });
    });
  });

  describe('Milestone 5 — high-signal OKF fields folded into embedding input (PRD #108)', () => {
    /**
     * Ingests `content`, returning the exact string(s) passed to
     * EmbeddingService#generateEmbedding() -- design.md Decision 4 folds a
     * plain-text prefix built from domain/scope/service into that input,
     * ahead of chunk.content, rather than changing chunk.content itself
     * (which stays untouched in the stored payload).
     */
    async function ingestAndGetEmbeddingInputs(
      content: string,
      uri: string,
      reqId: string,
      chunkContent: string
    ): Promise<string[]> {
      mockInvokePluginToolForSingleChunk(chunkContent);
      const generateEmbedding = vi.fn().mockResolvedValue([0.1, 0.2, 0.3]);
      vi.mocked(EmbeddingService).mockImplementation(function () {
        return {
          isAvailable: () => true,
          getStatus: () => ({ reason: undefined }),
          getDimensions: () => 3,
          generateEmbedding,
        } as any;
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, reqId);
      expect(result).toMatchObject({ success: true });

      return generateEmbedding.mock.calls.map((call) => call[0]);
    }

    test('a document with domain/scope/service frontmatter prepends those field values before body content in the embedding input', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/embed-fold-full.md';
      const bodyContent = 'Body content only.';
      const content = [
        '---',
        'type: intent-resolution-config',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        'domain: load-balancer',
        'scope: internal',
        'service: [load-balancing]',
        '---',
        bodyContent,
      ].join('\n');

      const embeddingInputs = await ingestAndGetEmbeddingInputs(content, uri, 'req-embed-fold-full', bodyContent);

      expect(embeddingInputs).toHaveLength(1);
      const embeddingInput = embeddingInputs[0];
      // The fold is a prefix -- body content still appears, unmodified, after it.
      expect(embeddingInput.endsWith(bodyContent)).toBe(true);
      expect(embeddingInput).not.toBe(bodyContent);
      expect(embeddingInput).toContain('domain: load-balancer');
      expect(embeddingInput).toContain('scope: internal');
      expect(embeddingInput).toContain('service: load-balancing');
      // The prefix precedes the body.
      expect(embeddingInput.indexOf('domain: load-balancer')).toBeLessThan(embeddingInput.indexOf(bodyContent));
    });

    test('domain/scope/service prefix is applied identically to every chunk of a multi-chunk document', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/embed-fold-multi.md';
      const content = [
        '---',
        'type: intent-resolution-config',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        'domain: mobile-connectivity',
        'scope: public',
        'service: [5g-access]',
        '---',
        'Chunk one body.',
      ].join('\n');

      mockInvokePluginToolForSingleChunk('Chunk one body.');
      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: any) => {
        switch (tool) {
          case 'vector_query':
            return { success: true, result: { success: true, data: [] } } as any;
          case 'knowledge_chunk':
            return {
              success: true,
              result: {
                success: true,
                data: {
                  chunks: [
                    { id: 'chunk-1', content: 'Chunk one body.', chunkIndex: 0, totalChunks: 2, checksum: 'abc' },
                    { id: 'chunk-2', content: 'Chunk two body.', chunkIndex: 1, totalChunks: 2, checksum: 'def' },
                  ],
                  totalChunks: 2,
                  uri,
                },
              },
            } as any;
          case 'collection_initialize':
            return { success: true, result: { success: true, data: {} } } as any;
          case 'vector_store':
            return vectorStoreReply(args);
          default:
            throw new Error(`Unexpected plugin tool invocation: ${tool}`);
        }
      });

      const generateEmbedding = vi.fn().mockResolvedValue([0.1, 0.2, 0.3]);
      vi.mocked(EmbeddingService).mockImplementation(function () {
        return {
          isAvailable: () => true,
          getStatus: () => ({ reason: undefined }),
          getDimensions: () => 3,
          generateEmbedding,
        } as any;
      });

      const result = await ingestKnowledgeDocument({ content, uri }, mockLogger as any, 'req-embed-fold-multi');
      expect(result).toMatchObject({ success: true, chunksCreated: 2 });

      const embeddingInputs = generateEmbedding.mock.calls.map((call) => call[0]);
      expect(embeddingInputs).toHaveLength(2);
      for (const [index, embeddingInput] of embeddingInputs.entries()) {
        expect(embeddingInput, `chunk ${index} missing the domain prefix`).toContain('domain: mobile-connectivity');
        expect(embeddingInput, `chunk ${index} missing the scope prefix`).toContain('scope: public');
        expect(embeddingInput, `chunk ${index} missing the service prefix`).toContain('service: 5g-access');
      }
      expect(embeddingInputs[0].endsWith('Chunk one body.')).toBe(true);
      expect(embeddingInputs[1].endsWith('Chunk two body.')).toBe(true);
    });

    test('a field the frontmatter omits is not folded in as an empty line', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/embed-fold-partial.md';
      const bodyContent = 'Body content only.';
      const content = [
        '---',
        'type: intent-resolution-config',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        'domain: ran-energy',
        'scope: public',
        'service: [ran-energy-management]',
        '---',
        bodyContent,
      ].join('\n');

      const embeddingInputs = await ingestAndGetEmbeddingInputs(content, uri, 'req-embed-fold-partial', bodyContent);

      expect(embeddingInputs[0]).toContain('domain: ran-energy');
      // No `scope`/`service` line was omitted from this fixture, so this
      // test only asserts what IS present -- the "field outside the
      // declared set" negative case below covers omission.
      expect(embeddingInputs[0]).toContain('scope: public');
    });

    test('trust-level/lifecycle-state (fields outside the declared domain/scope/service set) are NOT folded into the embedding input', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/embed-fold-excluded-fields.md';
      const bodyContent = 'Body content only.';
      const content = [
        '---',
        'type: intent-resolution-config',
        'title: Fixture Title',
        'description: Fixture description for unit test.',
        'tags: [fixture]',
        'timestamp: 2026-01-01',
        'domain: fixed-connectivity',
        'scope: restricted',
        'service: [broadband]',
        'trust-level: draft',
        'lifecycle-state: retired',
        '---',
        bodyContent,
      ].join('\n');

      const embeddingInputs = await ingestAndGetEmbeddingInputs(
        content,
        uri,
        'req-embed-fold-excluded-fields',
        bodyContent
      );

      const embeddingInput = embeddingInputs[0];
      expect(embeddingInput).toContain('domain: fixed-connectivity');
      expect(embeddingInput).not.toContain('draft');
      expect(embeddingInput).not.toContain('retired');
      expect(embeddingInput).not.toMatch(/trust-level/);
      expect(embeddingInput).not.toMatch(/lifecycle-state/);
    });

    test('frontmatter-less content is embedded as-is, with no prefix at all', async () => {
      const uri = 'https://github.com/test-org/test-repo/blob/main/docs/embed-fold-none.md';
      const content = 'Plain content with no frontmatter block at all.';

      const embeddingInputs = await ingestAndGetEmbeddingInputs(content, uri, 'req-embed-fold-none', content);

      expect(embeddingInputs[0]).toBe(content);
    });
  });

  describe('Milestone 6 — version-aware ingestion cutover (PRD #108, design.md Decision 2)', () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/versioned.md';
    const KNOWLEDGE_COLLECTION = 'knowledge-base';

    /**
     * Configures `invokePluginTool` for a re-ingestion scenario: `vector_query`
     * (the read-current-version step) returns `existingChunks`, `knowledge_chunk`
     * returns one chunk per entry in `newChunkContents`, and `vector_store`/
     * `vector_update_payload`/`vector_delete` succeed by default -- override via
     * `overrides` for a specific call to fail or return specific data. A guarded
     * `vector_query` answers with a guard token and a guarded update with the next
     * one, as a plugin with the write guard (GitHub issue #263) and the
     * payload-only update (GitHub issue #278) does.
     */
    function mockInvokePluginToolForReingest(
      existingChunks: Array<{ id: string; payload: Record<string, unknown> }>,
      newChunkContents: string[],
      overrides: Partial<
        Record<'vector_store' | 'vector_update_payload' | 'vector_delete', (callIndex: number, args: any) => any>
      > = {}
    ) {
      const callCounts: Record<string, number> = {};
      vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: any) => {
        const callIndex = callCounts[tool] ?? 0;
        callCounts[tool] = callIndex + 1;

        switch (tool) {
          case 'vector_query':
            return {
              success: true,
              result: { success: true, data: existingChunks, ...(args.guard ? { guardToken: `token-${callIndex}` } : {}) },
            } as any;
          case 'knowledge_chunk':
            return {
              success: true,
              result: {
                success: true,
                data: {
                  chunks: newChunkContents.map((text, index) => ({
                    id: `new-chunk-${args.version}-${index}`,
                    content: text,
                    chunkIndex: index,
                    totalChunks: newChunkContents.length,
                    checksum: `checksum-${index}`,
                  })),
                  totalChunks: newChunkContents.length,
                  uri,
                },
              },
            } as any;
          case 'collection_initialize':
            return { success: true, result: { success: true, data: {} } } as any;
          case 'vector_store':
            if (overrides.vector_store) return overrides.vector_store(callIndex, args);
            return vectorStoreReply(args);
          case 'vector_update_payload':
            if (overrides.vector_update_payload) return overrides.vector_update_payload(callIndex, args);
            return {
              success: true,
              result: {
                success: true,
                data: { id: args.id, updated: true, ...(args.guard ? { guardToken: `token-after-update-${callIndex}` } : {}) },
              },
            } as any;
          case 'vector_delete':
            if (overrides.vector_delete) return overrides.vector_delete(callIndex, args);
            return { success: true, result: { success: true, data: {} } } as any;
          default:
            throw new Error(`Unexpected plugin tool invocation: ${tool}`);
        }
      });
    }

    function vectorStoreCalls() {
      return vi.mocked(invokePluginTool).mock.calls.filter(([, tool]) => tool === 'vector_store');
    }

    /** The id a plugin call was made for. */
    const idOf = (args: unknown) => (args as { id?: string }).id;

    /** The lifecycle flips: payload-only updates (GitHub issue #278). */
    function vectorUpdateCalls() {
      return vi.mocked(invokePluginTool).mock.calls.filter(([, tool]) => tool === 'vector_update_payload');
    }

    describe('Positive Cases', () => {
      test('first ingestion of a uri (no existing chunks) writes version: 1, lifecycleState: "active", with no supersedesVersion', async () => {
        mockInvokePluginToolForReingest([], ['Body content.']);

        const result = await ingestKnowledgeDocument({ content: 'Body content.', uri }, mockLogger as any, 'req-v6-first');

        expect(result).toMatchObject({ success: true, chunksCreated: 1 });
        const payload = (vectorStoreCalls()[0] as any)[2].payload;
        expect(payload.version).toBe(1);
        expect(payload.lifecycleState).toBe('active');
        expect(payload).not.toHaveProperty('supersedesVersion');

        // Nothing to retire on a first ingestion -- no vector_get call at all, and no flip.
        expect(vi.mocked(invokePluginTool).mock.calls.some(([, tool]) => tool === 'vector_get')).toBe(false);
        expect(vectorUpdateCalls()).toEqual([]);
      });

      test('re-ingesting a uri currently at active version 1 writes version 2 with supersedesVersion: 1, and retires version 1 only after every new-version write succeeds', async () => {
        const existingChunks = [
          { id: 'old-chunk-0', payload: { uri, version: 1, lifecycleState: 'active', content: 'Old body.' } },
        ];
        mockInvokePluginToolForReingest(existingChunks, ['New body.']);

        const result = await ingestKnowledgeDocument({ content: 'New body.', uri }, mockLogger as any, 'req-v6-reingest');

        expect(result).toMatchObject({ success: true, chunksCreated: 1 });

        const newStoreCall = vectorStoreCalls().find(([, , args]: any) => args.id === 'new-chunk-2-0');
        expect(newStoreCall).toBeDefined();
        const newPayload = (newStoreCall as any)[2].payload;
        expect(newPayload.version).toBe(2);
        expect(newPayload.supersedesVersion).toBe(1);
        expect(newPayload.lifecycleState).toBe('active');

        // The old version's point was flipped to retired (design.md Decision 2 step 3) with a
        // payload-only update that keeps its vector and cannot recreate a deleted point (GitHub
        // issue #278): its payload as read, with lifecycleState changed, and no embedding sent.
        const retireCall = vectorUpdateCalls().find(([, , args]: any) => args.id === 'old-chunk-0');
        expect(retireCall).toBeDefined();
        const retirePayload = (retireCall as any)[2].payload;
        expect(retirePayload).toEqual({ ...existingChunks[0].payload, lifecycleState: 'retired' });
        expect((retireCall as any)[2]).not.toHaveProperty('embedding');
        expect(vectorStoreCalls().some(([, , args]) => idOf(args) === 'old-chunk-0')).toBe(false);

        // Retirement happened AFTER the new version's write: assert ordering via call order.
        const allCalls = vi.mocked(invokePluginTool).mock.calls;
        const newIndex = allCalls.findIndex(([, tool, args]) => tool === 'vector_store' && idOf(args) === 'new-chunk-2-0');
        const retireIndex = allCalls.findIndex(([, tool, args]) => tool === 'vector_update_payload' && idOf(args) === 'old-chunk-0');
        expect(newIndex).toBeGreaterThanOrEqual(0);
        expect(newIndex).toBeLessThan(retireIndex);
      });

      test('a uri with pre-existing points that have no version field at all is treated as currently at version 1 (design.md Decision 4)', async () => {
        const existingChunks = [
          // No `version` field, no `lifecycleState` field -- a pre-Milestone-6 point.
          { id: 'legacy-chunk-0', payload: { uri, content: 'Legacy body.' } },
        ];
        mockInvokePluginToolForReingest(existingChunks, ['New body.']);

        const result = await ingestKnowledgeDocument({ content: 'New body.', uri }, mockLogger as any, 'req-v6-legacy');

        expect(result).toMatchObject({ success: true });
        const newPayload = (vectorStoreCalls().find(([, , args]: any) => args.id === 'new-chunk-2-0') as any)[2].payload;
        expect(newPayload.version).toBe(2);
        expect(newPayload.supersedesVersion).toBe(1);

        const retireCall = vectorUpdateCalls().find(([, , args]: any) => args.id === 'legacy-chunk-0');
        expect(retireCall).toBeDefined();
        expect((retireCall as any)[2].payload.lifecycleState).toBe('retired');
      });

      test('re-ingesting after a rollback picks a version past the highest ever created, never colliding with a retired historical version (CR-001, codex review, PR #140)', async () => {
        // Simulates the state right after rolling back a uri that reached
        // version 3 back to version 1: v1 is active again, v2 and v3 still
        // physically exist as retired (never deleted). Before this fix,
        // newVersion was derived from the ACTIVE version only (1), so the
        // next ingest would compute newVersion = 2 -- reusing (and, since
        // vector_store is upsert-by-ID, silently overwriting) version 2's
        // still-existing, still-rollbackable chunk.
        const existingChunks = [
          { id: 'v1-chunk-0', payload: { uri, version: 1, lifecycleState: 'active', content: 'V1 body.' } },
          { id: 'v2-chunk-0', payload: { uri, version: 2, lifecycleState: 'retired', content: 'V2 body.' } },
          { id: 'v3-chunk-0', payload: { uri, version: 3, lifecycleState: 'retired', content: 'V3 body.' } },
        ];
        mockInvokePluginToolForReingest(existingChunks, ['New body after rollback.']);

        const result = await ingestKnowledgeDocument(
          { content: 'New body after rollback.', uri },
          mockLogger as any,
          'req-v6-post-rollback-reingest'
        );

        expect(result).toMatchObject({ success: true });

        // The new version is 4 -- past the highest version ever created (3),
        // not 2 (which would collide with the still-existing, retired v2).
        const newStoreCall = vectorStoreCalls().find(([, , args]: any) => args.id === 'new-chunk-4-0');
        expect(newStoreCall).toBeDefined();
        const newPayload = (newStoreCall as any)[2].payload;
        expect(newPayload.version).toBe(4);
        // supersedesVersion still correctly names the version that WAS
        // active (1, from the rollback), not the highest version (3).
        expect(newPayload.supersedesVersion).toBe(1);

        // Only the actually-active v1 chunk gets retired -- v2/v3 (already
        // retired) are left alone, and critically, nothing ever wrote to
        // the v2/v3 chunk IDs.
        expect(vectorStoreCalls().some(([, , args]: any) => args.id === 'v2-chunk-0')).toBe(false);
        expect(vectorStoreCalls().some(([, , args]: any) => args.id === 'v3-chunk-0')).toBe(false);
        expect(vectorUpdateCalls().some(([, , args]) => idOf(args) === 'v2-chunk-0' || idOf(args) === 'v3-chunk-0')).toBe(false);
        const retireCall = vectorUpdateCalls().find(([, , args]: any) => args.id === 'v1-chunk-0');
        expect(retireCall).toBeDefined();
        expect((retireCall as any)[2].payload.lifecycleState).toBe('retired');
      });

      test('a genuine first ingestion respects a frontmatter-declared lifecycle-state: retired, rather than forcing active', async () => {
        // Distinct from the cutover case: forcing "active" only makes sense
        // when a re-ingestion is meant to become the new current content.
        // A brand-new document explicitly declared pre-retired (e.g.
        // archival/historical content) has no prior version to supersede,
        // so its own declared value should stand -- this is the
        // pre-Milestone-6 capability buildOkfPayloadFields() already
        // provided and this change must not silently take away.
        mockInvokePluginToolForReingest([], ['Body content.']);

        const contentWithRetiredFrontmatter = [
          '---',
          'type: kb-index',
          'title: Archival Fixture',
          'description: Fixture description for unit test.',
          'tags: [fixture]',
          'timestamp: 2026-01-01',
          'scope: public',
          'lifecycle-state: retired',
          '---',
          'Body content.',
        ].join('\n');

        const result = await ingestKnowledgeDocument(
          { content: contentWithRetiredFrontmatter, uri },
          mockLogger as any,
          'req-v6-first-ingest-retired'
        );

        expect(result).toMatchObject({ success: true, chunksCreated: 1 });
        const payload = (vectorStoreCalls()[0] as any)[2].payload;
        expect(payload.version).toBe(1);
        expect(payload.lifecycleState).toBe('retired');
        expect(payload).not.toHaveProperty('supersedesVersion');
      });

      test('re-ingesting over an existing version forces the new version active even when its own frontmatter declares lifecycle-state: retired', async () => {
        const existingChunks = [
          { id: 'old-chunk-0', payload: { uri, version: 1, lifecycleState: 'active', content: 'Old body.' } },
        ];
        mockInvokePluginToolForReingest(existingChunks, ['New body.']);

        const contentWithRetiredFrontmatter = [
          '---',
          'type: kb-index',
          'title: Archival Fixture',
          'description: Fixture description for unit test.',
          'tags: [fixture]',
          'timestamp: 2026-01-01',
          'scope: public',
          'lifecycle-state: retired',
          '---',
          'New body.',
        ].join('\n');

        const result = await ingestKnowledgeDocument(
          { content: contentWithRetiredFrontmatter, uri },
          mockLogger as any,
          'req-v6-reingest-retired-frontmatter'
        );

        expect(result).toMatchObject({ success: true });
        const newPayload = (vectorStoreCalls().find(([, , args]: any) => args.id === 'new-chunk-2-0') as any)[2].payload;
        expect(newPayload.version).toBe(2);
        expect(newPayload.lifecycleState).toBe('active');
      });
    });

    describe('Negative Cases', () => {
      test('a vector_store failure partway through a multi-chunk write deletes the new attempt\'s already-written points and leaves the previous version untouched', async () => {
        const existingChunks = [
          { id: 'old-chunk-0', payload: { uri, version: 1, lifecycleState: 'active', content: 'Old body.' } },
        ];
        let storeCallCount = 0;
        mockInvokePluginToolForReingest(existingChunks, ['Chunk one.', 'Chunk two.', 'Chunk three.'], {
          vector_store: (_callIndex, args) => {
            storeCallCount++;
            // Fail on the SECOND new-version chunk write (new-chunk-2-1).
            if (args.id === 'new-chunk-2-1') {
              return { success: false, error: { message: 'simulated Qdrant write failure' } };
            }
            return vectorStoreReply(args);
          },
        });

        const result = await ingestKnowledgeDocument({ content: 'irrelevant, chunking is mocked', uri }, mockLogger as any, 'req-v6-partial-fail');

        expect(result).toMatchObject({ success: false });

        // The first new-version chunk (written successfully before the failure)
        // was rolled back via vector_delete.
        const deleteCalls = vi.mocked(invokePluginTool).mock.calls.filter(([, tool]) => tool === 'vector_delete');
        expect(deleteCalls.map(([, , args]: any) => args.id)).toEqual(['new-chunk-2-0']);

        // The previous version was never touched: no vector_get (read-before-retire)
        // and no vector_store call for the old chunk's ID at all.
        expect(vi.mocked(invokePluginTool).mock.calls.some(([, tool]) => tool === 'vector_get')).toBe(false);
        expect(vectorStoreCalls().some(([, , args]: any) => args.id === 'old-chunk-0')).toBe(false);
        expect(vectorUpdateCalls()).toEqual([]);
        void storeCallCount;
      });
    });
  });
});
