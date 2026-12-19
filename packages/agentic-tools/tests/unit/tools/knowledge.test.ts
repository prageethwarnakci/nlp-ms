/**
 * Unit tests: version-aware chunk ID generation (PRD #108 Milestone 6,
 * openspec/changes/archive/2026-09-18-okf-document-lifecycle-versioning/design.md Decision 1).
 *
 * `generateChunkId(uri, chunkIndex)` was deterministic and version-oblivious
 * -- the same uri+chunkIndex always produced the same Qdrant point ID,
 * regardless of how many times the document was re-ingested. Since
 * `vector_store` is a plain upsert-by-ID, this meant a new version's writes
 * would silently overwrite the previous version's points in place, leaving
 * nothing to observe during a cutover window or roll back to. These tests
 * pin the new `generateChunkId(uri, chunkIndex, version)` contract: the seed
 * now incorporates `version`, so different versions of the same uri/chunk
 * produce different, independently-addressable point IDs.
 */

import { describe, test, expect } from 'vitest';
import { generateChunkId, knowledgeChunk } from '../../../src/tools/knowledge.js';

describe('generateChunkId', () => {
  describe('Positive Cases', () => {
    test('is deterministic: same uri/chunkIndex/version always produces the same ID', () => {
      const id1 = generateChunkId('https://example.com/doc.md', 0, 1);
      const id2 = generateChunkId('https://example.com/doc.md', 0, 1);
      const id3 = generateChunkId('https://example.com/doc.md', 0, 1);

      expect(id1).toBe(id2);
      expect(id2).toBe(id3);
    });

    test('different chunkIndex values (same uri/version) produce different IDs', () => {
      const chunk0 = generateChunkId('https://example.com/doc.md', 0, 1);
      const chunk1 = generateChunkId('https://example.com/doc.md', 1, 1);

      expect(chunk0).not.toBe(chunk1);
    });
  });

  describe('Negative Cases — the actual bug this change fixes', () => {
    test('different version values (same uri/chunkIndex) produce different IDs', () => {
      // This is the load-bearing case: before this change, generateChunkId
      // had no version parameter at all, so this pair would have collided
      // (identical ID), which is exactly what let a re-ingestion silently
      // overwrite the previous version's Qdrant point in place.
      const v1 = generateChunkId('https://example.com/doc.md', 0, 1);
      const v2 = generateChunkId('https://example.com/doc.md', 0, 2);

      expect(v1).not.toBe(v2);
    });

    test('every version 1..5 of the same uri/chunkIndex produces a unique ID (no collisions across a realistic version range)', () => {
      const ids = new Set<string>();
      for (let version = 1; version <= 5; version++) {
        ids.add(generateChunkId('https://example.com/doc.md', 0, version));
      }

      expect(ids.size).toBe(5);
    });
  });
});

describe('knowledgeChunk handler (version now required, no silent default)', () => {
  describe('Positive Cases', () => {
    test('accepts an explicit version and produces chunk IDs that incorporate it', async () => {
      const result = await knowledgeChunk.handler({
        content: 'A short document body that fits in a single chunk.',
        uri: 'https://example.com/versioned-doc.md',
        version: 1,
      });

      expect(result.success).toBe(true);
      const data = result.data as { chunks: Array<{ id: string; chunkIndex: number }> };
      expect(data.chunks).toHaveLength(1);

      const expectedId = generateChunkId('https://example.com/versioned-doc.md', 0, 1);
      expect(data.chunks[0].id).toBe(expectedId);
    });

    test('re-chunking identical content at a different version produces different chunk IDs', async () => {
      const content = 'A short document body that fits in a single chunk.';
      const uri = 'https://example.com/versioned-doc.md';

      const v1Result = await knowledgeChunk.handler({ content, uri, version: 1 });
      const v2Result = await knowledgeChunk.handler({ content, uri, version: 2 });

      const v1Data = v1Result.data as { chunks: Array<{ id: string }> };
      const v2Data = v2Result.data as { chunks: Array<{ id: string }> };

      expect(v1Data.chunks[0].id).not.toBe(v2Data.chunks[0].id);
    });
  });

  describe('Negative Cases', () => {
    test('rejects a call with no version at all, rather than silently defaulting (which would reintroduce the collision bug)', async () => {
      const result = await knowledgeChunk.handler({
        content: 'Some content',
        uri: 'https://example.com/doc.md',
        // version deliberately omitted
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('version');
    });

    test('rejects a non-positive-integer version', async () => {
      const result = await knowledgeChunk.handler({
        content: 'Some content',
        uri: 'https://example.com/doc.md',
        version: 0,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('version');
    });

    test('rejects a non-integer version', async () => {
      const result = await knowledgeChunk.handler({
        content: 'Some content',
        uri: 'https://example.com/doc.md',
        version: 1.5,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('version');
    });
  });
});
