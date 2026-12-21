import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';

// ── Mock KB search module (mirrors intent-resolution.test.ts) ──────────────

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

import { intentRegexResolution, handleResolveIntentTool, IntentResolutionResult } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// ── Canned KB content: surgical-slice domain, WITH a Spec Authoring Template ─

const SURGICAL_CONFIG_CONTENT = [
  '# Surgical Network Slice Intent Resolution Configuration',
  '',
  '## Service Types',
  '',
  '```json',
  '{',
  '  "serviceTypes": {',
  '    "surgical slice, hospital connectivity, surgical network slice": "surgical-connectivity"',
  '  }',
  '}',
  '```',
  '',
  '## Resolution Defaults',
  '',
  '```json',
  '{',
  '  "defaults": {',
  '    "serviceType": "surgical-connectivity",',
  '    "priority": "critical",',
  '    "serviceClass": "critical-gold",',
  '    "maxLatencyMs": 10,',
  '    "minAvailabilityPercent": 99.99,',
  '    "maxJitterMs": 2,',
  '    "maxPacketLossPercent": 0.01,',
  '    "redundancyRequired": true,',
  '    "locationType": "hospital",',
  '    "geographicScope": "campus"',
  '  }',
  '}',
  '```',
].join('\n');

const SURGICAL_SPEC_CONTENT = [
  '# Surgical Network Slice Intent Specification Catalogue',
  '',
  '| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |',
  '|---|---|---|---|---|',
  '| surgical slice, hospital connectivity, surgical network slice | `ispec-hss-001` | `hospital-surgical-slice-spec` | `https://mycsp.com.au/tio/hospital-surgical-slice/v1.0` | `1.20` |',
  '',
  '### Spec Authoring Template: hospital-surgical-slice-spec',
  '',
  '```json',
  '{',
  '  "expressionSpecification": {',
  '    "expressionLanguage": "JSON-LD",',
  '    "iri": "https://mycsp.com.au/tio/hospital-surgical-slice/v1.0"',
  '  },',
  '  "targetEntitySchema": {',
  '    "@schemaLocation": "https://mycsp.com.au/schemas/intentExpression/hospital-surgical-slice.expression.schema.json"',
  '  },',
  '  "specCharacteristic": [',
  '    { "id": "context", "name": "context", "valueType": "object", "configurable": true, "minCardinality": 1, "maxCardinality": 1 }',
  '  ]',
  '}',
  '```',
].join('\n');

// Domain with identity but deliberately NO authoring template — used to
// prove createSpecification fails cleanly (SPEC_TEMPLATE_NOT_FOUND) rather
// than silently falling back to an Intent-shaped body.
const LOAD_BALANCER_SPEC_CONTENT = [
  '# Load Balancer Intent Specification Catalogue',
  '',
  '| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |',
  '|---|---|---|---|---|',
  '| load balancer, LB | `ispec-lb-001` | `application-load-balancer-spec` | `https://mycsp.com.au/tio/lb/v1.0` | `1.0` |',
].join('\n');

const LOAD_BALANCER_CONFIG_CONTENT = [
  '## Service Types',
  '',
  '```json',
  '{ "serviceTypes": { "load balancer, LB": "load-balancer" } }',
  '```',
].join('\n');

function chunk(content: string, uri: string) {
  return { id: uri, content, score: 0.9, matchType: 'semantic', uri, metadata: {} as Record<string, unknown>, chunkIndex: 0, totalChunks: 1 };
}

function chunkAt(content: string, uri: string, chunkIndex: number, totalChunks: number) {
  return { id: `${uri}#${chunkIndex}`, content, score: 0.9, matchType: 'semantic', uri, metadata: {} as Record<string, unknown>, chunkIndex, totalChunks };
}

// Reproduces a real cluster bug found 2026-07-15: a single KB document (here,
// spec-identity-catalogue.md) gets split by ingestion into multiple chunks,
// and vector search's independent per-chunk relevance scoring does not keep
// same-document chunks adjacent in the returned order — a DIFFERENT
// document's chunk (with its own unrelated ```json fence) can score higher
// and land between our heading chunk and our real json-body chunk. The
// existing SpecCatalogueResolver guard (service-type-registry.test.ts:564)
// correctly rejects the wrong pairing that results — but that means the
// whole resolution fails (SPEC_TEMPLATE_NOT_FOUND) even though the correct
// data was present all along, just chunked and reordered. The fix is to
// restore same-document chunk contiguity (sort by uri, then chunkIndex)
// before concatenating into text, so chunks are joined in this
// interleaved order but the parser sees them back in document order.
const SURGICAL_SPEC_HEADING_CHUNK = [
  '# Surgical Network Slice Intent Specification Catalogue',
  '',
  '| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |',
  '|---|---|---|---|---|',
  '| surgical slice, hospital connectivity, surgical network slice | `ispec-hss-001` | `hospital-surgical-slice-spec` | `https://mycsp.com.au/tio/hospital-surgical-slice/v1.0` | `1.20` |',
  '',
  '### Spec Authoring Template: hospital-surgical-slice-spec',
  '',
].join('\n');

const SURGICAL_SPEC_JSON_CONTINUATION_CHUNK = [
  '```json',
  '{',
  '  "expressionSpecification": {',
  '    "expressionLanguage": "JSON-LD",',
  '    "iri": "https://mycsp.com.au/tio/hospital-surgical-slice/v1.0"',
  '  },',
  '  "targetEntitySchema": {',
  '    "@schemaLocation": "https://mycsp.com.au/schemas/intentExpression/hospital-surgical-slice.expression.schema.json"',
  '  },',
  '  "specCharacteristic": [',
  '    { "id": "context", "name": "context", "valueType": "object", "configurable": true, "minCardinality": 1, "maxCardinality": 1 }',
  '  ]',
  '}',
  '```',
].join('\n');

const SURGICAL_KB_RESULT_INTERLEAVED_CHUNKS = {
  success: true,
  chunks: [
    chunkAt(SURGICAL_SPEC_HEADING_CHUNK, 'https://x/surgical-slice/spec-identity-catalogue.md', 0, 2),
    // Interloper: a DIFFERENT document, own unrelated ```json fence, scored
    // higher by vector search and returned between the two real chunks.
    chunk(SURGICAL_CONFIG_CONTENT, 'https://x/surgical-slice/resolution-config.md'),
    chunkAt(SURGICAL_SPEC_JSON_CONTINUATION_CHUNK, 'https://x/surgical-slice/spec-identity-catalogue.md', 1, 2),
  ],
  totalMatches: 3,
};

const SURGICAL_KB_RESULT = {
  success: true,
  chunks: [
    chunk(SURGICAL_CONFIG_CONTENT, 'https://x/surgical-slice/resolution-config.md'),
    chunk(SURGICAL_SPEC_CONTENT, 'https://x/surgical-slice/spec-identity-catalogue.md'),
  ],
  totalMatches: 2,
};

const LOAD_BALANCER_KB_RESULT = {
  success: true,
  chunks: [
    chunk(LOAD_BALANCER_CONFIG_CONTENT, 'https://x/lb/resolution-config.md'),
    chunk(LOAD_BALANCER_SPEC_CONTENT, 'https://x/lb/spec-identity-catalogue.md'),
  ],
  totalMatches: 2,
};

const EMPTY_KB_RESULT = { success: true, chunks: [], totalMatches: 0 };

describe('intentRegexResolution — spec creation (createSpecification)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Positive cases', () => {
    test('resolves a spec-authoring intent into a POST /intentSpecification body, bypassing location entirely', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const result = await intentRegexResolution(
        'create an intent specification for surgical slice',
        undefined,
        mockLogger,
        'test-spec-1',
      );

      expect(result.resolved).toBe(true);
      expect(result.operation?.operation).toBe('createSpecification');
      expect(result.operation?.reason).toBe('defined');
      expect(result.requestBody).toMatchObject({
        specKey: 'surgical-connectivity-spec', // no explicit specKey in NLP -> defaulted from the canonical service type
        '@type': 'IntentSpecification',
        '@baseType': 'EntitySpecification',
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
        targetEntitySchema: expect.objectContaining({ '@schemaLocation': expect.stringContaining('hospital-surgical-slice') }),
        specCharacteristic: [expect.objectContaining({ id: 'context' })],
      });
      // Never Intent-shaped fields.
      expect(result.requestBody).not.toHaveProperty('humanExpression');
      expect(result.requestBody).not.toHaveProperty('intentSpecification');
      expect(result.requestBody).not.toHaveProperty('expression');
    });

    test('extracts an explicit "spec key <key>" from the NLP text', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const result = await intentRegexResolution(
        'create an intent specification for surgical slice with spec key hospital-surgical-slice-spec',
        undefined,
        mockLogger,
        'test-spec-2',
      );

      expect(result.requestBody).toMatchObject({ specKey: 'hospital-surgical-slice-spec' });
    });

    test('does not require a location — a spec-authoring intent with no location succeeds', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const result = await intentRegexResolution(
        'create an intent specification for surgical slice',
        undefined,
        mockLogger,
        'test-spec-3',
      );

      expect(result.resolved).toBe(true);
      expect(result.errors).toBeUndefined();
    });

    test('resolves correctly even when the authoring template heading and its json body arrive as separate, non-adjacent chunks (real cluster bug, 2026-07-15)', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT_INTERLEAVED_CHUNKS);

      const result = await intentRegexResolution(
        'create an intent specification for surgical slice with spec key hospital-surgical-slice-spec',
        undefined,
        mockLogger,
        'test-spec-interleaved-chunks',
      );

      expect(result.resolved).toBe(true);
      expect(result.errors).toBeUndefined();
      expect(result.requestBody).toMatchObject({
        specKey: 'hospital-surgical-slice-spec',
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
        targetEntitySchema: expect.objectContaining({ '@schemaLocation': expect.stringContaining('hospital-surgical-slice') }),
        specCharacteristic: [expect.objectContaining({ id: 'context' })],
      });
    });
  });

  describe('Negative cases', () => {
    test('domain has identity but no authoring template -> SPEC_TEMPLATE_NOT_FOUND, not a fallback to an Intent body', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(LOAD_BALANCER_KB_RESULT);

      const result = await intentRegexResolution(
        'create an intent specification for load balancer',
        undefined,
        mockLogger,
        'test-spec-4',
      );

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ code: 'SPEC_NOT_FOUND', reason: 'SPEC_TEMPLATE_NOT_FOUND' })
      );
      expect(result.requestBody).toBeUndefined();
    });

    test('unrecognized domain returns a refinement error, not a crash', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(EMPTY_KB_RESULT);

      const result = await intentRegexResolution(
        'create an intent specification for something',
        undefined,
        mockLogger,
        'test-spec-5',
      );

      expect(result.resolved).toBe(false);
    });

    test('createIntent (not createSpecification) is unaffected — still builds an Intent-shaped body', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const result = await intentRegexResolution(
        'create surgical slice in Sydney',
        true,
        mockLogger,
        'test-spec-6',
      );

      expect(result.operation?.operation).toBe('createIntent');
      expect(result.requestBody).toHaveProperty('humanExpression');
      expect(result.requestBody).not.toHaveProperty('expressionSpecification');
    });
  });
});

// ── End-to-end via the tool handler: dispatch gate + field stripping ───────
//
// Closes the loop for the dispatch-gate bug fixed in operation-classifier.ts
// (task 1) — proves dispatch.ready actually flips true for a real
// createSpecification resolution now that the body builder (task 3) and
// spec-shaped field stripper (task 4) exist, using the real
// handleResolveIntentTool orchestration rather than calling the pieces in
// isolation.
describe('handleResolveIntentTool — spec creation end-to-end', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  describe('Positive cases', () => {
    test('dispatch.ready is true with a spec-shaped confirmationBody.requestBody, and the Intent-only stripper never runs on it', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const response = await handleResolveIntentTool(
        { intent: 'create an intent specification for surgical slice' },
        null, // nlpMs=null forces the regex path
        mockLogger,
        'test-e2e-spec-1',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      expect(result.resolved).toBe(true);
      expect(result.operation).toMatchObject({ operation: 'createSpecification', service: 'id-ms', reason: 'defined' });
      expect(result.dispatch?.ready).toBe(true);
      expect(result.dispatch?.confirmationToken).toEqual(expect.any(String));

      const confirmationBody = result.dispatch?.confirmationBody as { method: string; path: string; requestBody: Record<string, unknown> };
      expect(confirmationBody.method).toBe('POST');
      expect(confirmationBody.path).toBe('/intentManagement/v5/intentSpecification');
      expect(confirmationBody.requestBody).toMatchObject({
        specKey: 'surgical-connectivity-spec',
        '@type': 'IntentSpecification',
        '@baseType': 'EntitySpecification',
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
      });
      // Never Intent-shaped fields — proves stripUnknownSpecFields (not
      // stripUnknownRequestFields) ran on this result.
      expect(confirmationBody.requestBody).not.toHaveProperty('humanExpression');
      expect(confirmationBody.requestBody).not.toHaveProperty('intentSpecification');
    });

    test('confirmationToken round-trips through dispatchIntent-style verification (signed over the exact confirmationBody)', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

      const response = await handleResolveIntentTool(
        { intent: 'create an intent specification for surgical slice' },
        null,
        mockLogger,
        'test-e2e-spec-2',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      // Re-derive the signature the way verifyConfirmation does, without
      // importing dispatch-intent.ts (keeps this test scoped to resolveIntent).
      const { verifyConfirmation } = await import('../../../src/tools/confirmation-tokens.js');
      expect(
        verifyConfirmation(result.dispatch!.confirmationToken!, result.dispatch!.confirmationBody, process.env.DISPATCH_TOKEN_SECRET!)
      ).toBe(true);
    });
  });

  describe('Negative cases', () => {
    test('dispatch.ready stays false (not just requestBody missing) when the domain has no authoring template', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(LOAD_BALANCER_KB_RESULT);

      const response = await handleResolveIntentTool(
        { intent: 'create an intent specification for load balancer' },
        null,
        mockLogger,
        'test-e2e-spec-3',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ code: 'SPEC_NOT_FOUND', reason: 'SPEC_TEMPLATE_NOT_FOUND' })
      );
      expect(result.dispatch?.ready).toBe(false);
      expect(result.dispatch?.confirmationToken).toBeUndefined();
    });

    test('dispatch.ready stays false for an unrecognized domain, with no requestBody leaking through', async () => {
      mockSearchKnowledgeBase.mockResolvedValue(EMPTY_KB_RESULT);

      const response = await handleResolveIntentTool(
        { intent: 'create an intent specification for something' },
        null,
        mockLogger,
        'test-e2e-spec-4',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      expect(result.resolved).toBe(false);
      expect(result.dispatch?.ready).toBe(false);
      expect(result.requestBody).toBeUndefined();
    });
  });
});
