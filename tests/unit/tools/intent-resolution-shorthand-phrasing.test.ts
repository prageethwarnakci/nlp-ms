/**
 * Shorthand / abbreviated natural-language phrasing — regex resolver.
 *
 * Documents CURRENT behavior, confirmed 2026-07-21 (see Engram
 * architecture/regex-resolver-abbreviation-scope): the regex path
 * deliberately does not chase every abbreviation a user might type. Alias
 * matching is a static, KB-curated list per domain (scoreAliasMatch) — "lb"
 * for load-balancer IS registered and works; "slc"/"syd"/"avail" are NOT.
 * The expected behavior for unregistered shorthand is a clean refinement or
 * an unverified-location passthrough — never a crash and never a silently
 * wrong resolution. Exhaustive abbreviation understanding is the AI path's
 * job, not regex's.
 *
 * KB content is read from the real submodule (examples/knowledgebase/im)
 * rather than hand-copied, so these tests can't drift from the actual
 * alias lists they're documenting — same approach as
 * operation-catalogue-spec-drift.test.ts.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Logger } from '../../../src/core/error-handling.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

import { intentRegexResolution } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const KB_ROOT = path.join(REPO_ROOT, 'examples/knowledgebase/im/baseline/nlp-kb');

function readKb(relPath: string): string | null {
  const full = path.join(KB_ROOT, relPath);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

function makeChunk(uri: string, content: string) {
  return {
    id: uri,
    content,
    score: 0.9,
    matchType: 'semantic' as const,
    uri,
    metadata: {} as Record<string, unknown>,
    chunkIndex: 0,
    totalChunks: 1,
  };
}

const surgicalConfig = readKb('surgical-slice/resolution-config.md');
const surgicalSpec = readKb('surgical-slice/spec-identity-catalogue.md');
const lbConfig = readKb('load-balancer/resolution-config.md');
const lbSpec = readKb('load-balancer/spec-identity-catalogue.md');
const locationRegistry = readKb('location-registry.md');

const kbAvailable = Boolean(surgicalConfig && surgicalSpec && lbConfig && lbSpec && locationRegistry);

const SURGICAL_KB_RESULT = kbAvailable
  ? {
      success: true,
      chunks: [
        makeChunk('https://x/surgical-slice/resolution-config.md', surgicalConfig!),
        makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', surgicalSpec!),
        makeChunk('https://x/location-registry.md', locationRegistry!),
      ],
      totalMatches: 3,
    }
  : null;

const LB_KB_RESULT = kbAvailable
  ? {
      success: true,
      chunks: [
        makeChunk('https://x/load-balancer/resolution-config.md', lbConfig!),
        makeChunk('https://x/load-balancer/spec-identity-catalogue.md', lbSpec!),
        makeChunk('https://x/location-registry.md', locationRegistry!),
      ],
      totalMatches: 3,
    }
  : null;

describe.skipIf(!kbAvailable)('Shorthand phrasing — regex resolver (real KB content)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sanity: submodule KB content actually loaded (fails loud if the submodule is missing, not silently skipped)', () => {
    expect(kbAvailable).toBe(true);
  });

  // ── "lb" — a REGISTERED shorthand alias: locks in working behavior ─────

  test('"lb" (registered alias, plus "sydney dc" registered location alias) resolves fully', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(LB_KB_RESULT);

    const result = await intentRegexResolution('create lb in sydney dc', true, mockLogger, 'test-lb-shorthand');

    expect(result.resolved).toBe(true);
    expect(result.entityConfidence!.serviceType).toBe(1.0);
    expect(result.entityConfidence!.location).toBe(1.0);
    expect(result.entityConfidence!.locationStatus).toBe('grounded');
    expect(result.constraints!.serviceType).toBe('load-balancing');
    expect(result.constraints!.locationId).toBe('AU-NSW-SYD-DC-001');
  });

  // ── "slc" — NOT a registered alias for surgical-connectivity ───────────

  test('"slc" (unregistered abbreviation for "slice") does not match any domain — refines rather than misresolving', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

    const result = await intentRegexResolution('create surgical slc in sydney', true, mockLogger, 'test-slc-shorthand');

    // "surgical slc" contains neither of surgical-connectivity's registered
    // aliases ("surgical slice, hospital connectivity, ..." / "hospital
    // surgical, medical network, surgical network") nor its spec-catalogue
    // Query Patterns as a substring, so domain selection itself fails.
    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
  });

  // ── "syd" — NOT a registered location alias ─────────────────────────────

  test('"syd" (unregistered location abbreviation) passes through unverified, does not block resolution', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

    const result = await intentRegexResolution('create surgical slice in syd', true, mockLogger, 'test-syd-shorthand');

    expect(result.resolved).toBe(true);
    expect(result.entityConfidence!.location).toBe(0.85);
    expect(result.entityConfidence!.locationStatus).toBe('unverified');
    // Verbatim passthrough — never silently rewritten to a guessed real location.
    expect(result.constraints!.locationId).toBe('syd');
  });

  // ── "avail" — not recognized by the availability regex at all ──────────

  test('"avail" (unparsed abbreviation) is silently ignored — falls back to the domain default, not the NL value', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

    // Deliberately a value that DIFFERS from surgical-slice's own default
    // (99.99), so a pass here can only mean the regex genuinely ignored
    // "avail" — not that the default and the input happened to coincide.
    const result = await intentRegexResolution(
      'create surgical slice in Sydney with 95 avail',
      true,
      mockLogger,
      'test-avail-shorthand'
    );

    expect(result.resolved).toBe(true);
    expect(result.targets!.minAvailabilityPercent).toBe(99.99);
  });

  // ── The exact combined phrase from the original session ────────────────

  test('the literal combined phrase "create surgical slc in syd with 99.99 avail" fails to resolve via regex (falls to AI/refinement), does not crash or silently misresolve', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(SURGICAL_KB_RESULT);

    const result = await intentRegexResolution(
      'create surgical slc in syd with 99.99 avail',
      true,
      mockLogger,
      'test-combined-shorthand'
    );

    // "slc" alone is enough to fail domain selection — "syd" and "avail"
    // never even get evaluated once serviceType/spec can't be determined.
    expect(result.resolved).toBe(false);
    expect(result.refinementNeeded).toBe(true);
  });
});
