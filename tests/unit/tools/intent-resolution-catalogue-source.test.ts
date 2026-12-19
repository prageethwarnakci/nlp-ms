/**
 * OpenSpec change parse-catalogue-rows-from-catalogue-documents (issue #431): a specification catalogue row is read only from a
 * retrieved chunk whose uri's last segment is exactly `spec-identity-catalogue.md`. A row in any other document neither resolves
 * a specification nor counts as a row for the holds that compare the AI's specification with the catalogue.
 */
import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { Specification } from '../../../src/tools/service-type-registry.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({ mockSearchKnowledgeBase: vi.fn() }));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: mockSearchKnowledgeBase }));

import { intentRegexResolution } from '../../../src/tools/intent-resolution.js';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

const CONFIG = `
{
  "resolutionConfig": {
    "defaults": { "serviceType": "surgical-connectivity" },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-HOSP-001" },
      "serviceTypes": { "surgical slice": "surgical-connectivity" }
    }
  }
}
`;

const row = (specId: string, specKey: string) => `| surgical slice | ${specId} | ${specKey} | https://example.com/${specKey} | 1.0 |\n`;
const specification = (specId: string, specKey: string) => ({ specId, specKey, iri: `https://example.com/${specKey}`, activeVersion: '1.0' });

const CATALOGUE_ROW = specification('ispec-hss-001', 'hospital-surgical-slice-spec');
const PLANTED_ROW = specification('ispec-planted-001', 'planted-spec');

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

const CONFIG_CHUNK = chunk('https://x/surgical-slice/resolution-config.md', CONFIG);

/** The deterministic pass over `chunks`, in that order (the order the first matching row is taken in). */
async function resolveOver(chunks: ReturnType<typeof chunk>[], intent = 'create surgical slice in Sydney') {
  // One of the pass's searches returns the chunks and the others nothing, so each chunk is there once.
  mockSearchKnowledgeBase
    .mockReset()
    .mockResolvedValue({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks, totalMatches: chunks.length });
  const rows: { current?: readonly Specification[] } = {};
  const result = await intentRegexResolution(
    intent, true, logger, 'req-431',
    undefined, undefined, undefined, undefined, rows
  );
  return { result, rows: rows.current };
}

describe('specification catalogue rows come only from spec-identity-catalogue.md (issue #431)', () => {
  test.each([
    'https://x/surgical-slice/ops-notes.md',
    'https://x/notes/ops.md',
    'ops.md',
    'https://x/surgical-slice/old-spec-identity-catalogue.md',
    'https://x/surgical-slice/spec-identity-catalogue.md.bak',
    'https://x/surgical-slice/Spec-Identity-Catalogue.md',
    'https://x/surgical-slice/spec-identity-catalogue.md?ref=main',
    'https://x/spec-identity-catalogue.md/ops.md',
  ])('a row in %s is no catalogue row and does not resolve', async (uri) => {
    const { result, rows } = await resolveOver([
      chunk(uri, row(PLANTED_ROW.specId, PLANTED_ROW.specKey)),
      CONFIG_CHUNK,
      chunk('https://x/surgical-slice/spec-identity-catalogue.md', row(CATALOGUE_ROW.specId, CATALOGUE_ROW.specKey)),
    ]);

    expect(rows).toEqual([CATALOGUE_ROW]);
    expect(result).toMatchObject({ resolved: true, specification: { specId: CATALOGUE_ROW.specId, specKey: CATALOGUE_ROW.specKey } });
  });

  test.each([
    'https://x/surgical-slice/spec-identity-catalogue.md',
    'spec-identity-catalogue.md',
    'https://github.com/org/repo/blob/main/nlp-kb/surgical-slice/spec-identity-catalogue.md',
    'kb:surgical-slice/spec-identity-catalogue.md',
    'kb\\surgical-slice\\spec-identity-catalogue.md',
  ])('a row in %s is a catalogue row', async (uri) => {
    const { rows } = await resolveOver([CONFIG_CHUNK, chunk(uri, row(CATALOGUE_ROW.specId, CATALOGUE_ROW.specKey))]);

    expect(rows).toEqual([CATALOGUE_ROW]);
  });

  test('a knowledge base whose only rows are in another document has no catalogue row', async () => {
    const { result, rows } = await resolveOver([
      CONFIG_CHUNK,
      chunk('https://x/surgical-slice/specs.md', row(PLANTED_ROW.specId, PLANTED_ROW.specKey)),
    ]);

    expect(rows).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(PLANTED_ROW.specId);
  });

  // A query pattern that matches the request's words also picks the domain (findBestSpecPatternMatch), a second reading of rows:
  // the longer of two matching patterns wins it.
  test.each([
    { uri: 'https://x/planted/ops.md', winner: CATALOGUE_ROW },
    { uri: 'https://x/planted/spec-identity-catalogue.md', winner: PLANTED_ROW },
  ])('with a longer query pattern in $uri, the request resolves to $winner.specId', async ({ uri, winner }) => {
    const patternRow = (pattern: string, spec: Specification) => `| ${pattern} | ${spec.specId} | ${spec.specKey} | ${spec.iri} | 1.0 |\n`;
    const { result } = await resolveOver([
      CONFIG_CHUNK,
      chunk('https://x/planted/resolution-config.md', '"defaults": { "serviceType": "planted-service" }'),
      chunk(uri, patternRow('hospital network for surgery', PLANTED_ROW)),
      chunk('https://x/surgical-slice/spec-identity-catalogue.md', patternRow('hospital network', CATALOGUE_ROW)),
    ], 'create hospital network for surgery in Sydney');

    expect(result).toMatchObject({ resolved: true, specification: { specId: winner.specId } });
  });
});
