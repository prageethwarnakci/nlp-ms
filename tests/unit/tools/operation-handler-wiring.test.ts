/**
 * Handler wiring tests — gap 1: assert operation field is attached to results.
 *
 * These tests verify that handleResolveIntentTool actually attaches
 * result.operation (the reconciled AI+deterministic classification) to the
 * MCP response. This wiring is the *connection* between the pure classifier
 * logic and the actual handler flow — exactly the kind of thing a refactor
 * can silently break.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

import { handleResolveIntentTool } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function mockKB() {
  mockSearchKnowledgeBase.mockResolvedValue({
    success: true,
    chunks: [
      {
        id: 'surgical-001',
        content: `
# Surgical Slice Config
## Service Types
\`\`\`json
{"serviceTypes": {"surgical slice": "surgical-connectivity"}}
\`\`\`
## Locations
\`\`\`json
{"locations": {"sydney": "AU-NSW-SYD-HOSP-001"}}
\`\`\`
## Defaults
\`\`\`json
{"defaults": {"serviceType": "surgical-connectivity", "priority": "high", "serviceClass": "standard", "maxLatencyMs": 50, "minAvailabilityPercent": 99.9, "maxJitterMs": 10, "maxPacketLossPercent": 0.1, "redundancyRequired": false, "locationType": "site", "geographicScope": "regional"}}
\`\`\`
        `,
        uri: 'surgical-slice/resolution-config.md',
        score: 1,
        matchType: 'keyword' as const,
        metadata: {},
        chunkIndex: 0,
        totalChunks: 1,
      },
      {
        id: 'surgical-spec-001',
        content: `
# Surgical Slice Spec Catalogue
| Query Patterns | Spec ID | Spec Key | Expression IRI | Active Version |
|---|---|---|---|---|
| surgical slice, hospital connectivity | \`ispec-surgical-001\` | \`surgical-connectivity-spec\` | \`https://example.com/surgical/v1.0\` | \`1.0.0\` |
        `,
        uri: 'surgical-slice/spec-identity-catalogue.md',
        score: 1,
        matchType: 'keyword' as const,
        metadata: {},
        chunkIndex: 0,
        totalChunks: 1,
      },
    ],
    totalMatches: 2,
  });
}

describe('handleResolveIntentTool — operation wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKB();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('attach operation field (deterministic fallback when AI unavailable)', async () => {
    // When AI is unavailable (nlpMs = null), the handler should still classify
    // the operation via the deterministic path and attach it to the result.
    const response = await handleResolveIntentTool(
      { intent: 'provision a surgical slice in Sydney' },
      null, // no AI provider
      mockLogger,
      'test-req-1'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation).toBeDefined();
    expect(result.operation.operation).toBe('createIntent');
    expect(result.operation.inScope).toBe(true);
    expect(result.operation.confidence).toBeGreaterThan(0);
  });

  test('operation.service is set correctly from the catalogue', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'provision a surgical slice in Sydney' },
      null,
      mockLogger,
      'test-req-2'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.service).toBe('ic-ms');
  });

  test('operation.operationClass is derived from catalogue, not hardcoded', async () => {
    // The handler should derive operationClass from the catalogue metadata,
    // not from a hardcoded map — this test proves the wiring works.
    const response = await handleResolveIntentTool(
      { intent: 'provision a surgical slice in Sydney' },
      null,
      mockLogger,
      'test-req-3'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operationClass).toBe('create');
  });

  test('read operation is detected, in scope, and immediately dispatch-ready (no target needed for a list)', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'show me my surgical slice intents' },
      null,
      mockLogger,
      'test-req-4'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('listIntents');
    expect(result.operation.inScope).toBe(true);
    expect(result.operation.operationClass).toBe('read');
    // Reads never mutate, so no confirmation token is needed -- ready immediately.
    expect(result.dispatch.ready).toBe(true);
    expect(result.dispatch.confirmationToken).toBeUndefined();
  });

  test('destructive operation is detected and in scope, but blocked on renegotiation without an explicit target id', async () => {
    // "delete the surgical slice intent in Sydney" has no explicit id -- the
    // generalized target-required renegotiation guard must catch this rather
    // than let a targetless delete request get built.
    const response = await handleResolveIntentTool(
      { intent: 'delete the surgical slice intent in Sydney' },
      null,
      mockLogger,
      'test-req-5'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('deleteIntent');
    expect(result.operation.inScope).toBe(true);
    expect(result.operation.operationClass).toBe('destructive');
    expect(result.dispatch.ready).toBe(false);
    expect(result.renegotiationNeeded).toBe(true);
    expect(result.renegotiationReason).toBe('TARGET_ID_REQUIRED');
  });

  test('destructive operation WITH an explicit target id is dispatch-ready with a confirmation token', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'delete draft int-9001' },
      null,
      mockLogger,
      'test-req-5b'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('deleteIntent');
    expect(result.operation.target?.intentId).toBe('int-9001');
    expect(result.dispatch.ready).toBe(true);
    expect(typeof result.dispatch.confirmationToken).toBe('string');
  });

  test('read operation WITH an explicit target id (getIntent) is dispatch-ready, target carried through, no token needed', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'what is the status of intent int-2231' },
      null,
      mockLogger,
      'test-req-4b'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('getIntent');
    expect(result.operation.target?.intentId).toBe('int-2231');
    expect(result.dispatch.ready).toBe(true);
    expect(result.dispatch.confirmationToken).toBeUndefined();
  });
});

describe('handleResolveIntentTool — operation classification (explicit vs inferred)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKB();
  });

  test('explicit verb (create) → operation.reason: "defined"', async () => {
    // When user explicitly states "create", the operation should be marked as "defined"
    const response = await handleResolveIntentTool(
      { intent: 'create surgical slice in Sydney' },
      null,
      mockLogger,
      'test-explicit-verb'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('createIntent');
    expect(result.operation.reason).toBe('defined');
  });

  // PRD #51: a bare service noun with no explicit verb used to be classified
  // as createIntent, reason: 'inferred' — a guess. It's now genuinely
  // undetermined (operation: 'unknown', reason: 'unresolvable'), surfaced as
  // its own renegotiation reason — see the dedicated PRD #51 describe block
  // below for full coverage of that behavior.
  test('bare service with no explicit verb → operation.operation: "unknown", not a guessed createIntent', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'surgical slice in Sydney' },
      null,
      mockLogger,
      'test-inferred-op'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('unknown');
    expect(result.operation.reason).toBe('unresolvable');
    expect(result.dispatch.ready).toBe(false);
  });

  test('explicit verb (deploy) → operation.reason: "defined"', async () => {
    // Explicit verb like "deploy" should be marked as "defined"
    const response = await handleResolveIntentTool(
      { intent: 'deploy surgical slice in Sydney' },
      null,
      mockLogger,
      'test-explicit-deploy'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('createIntent');
    expect(result.operation.reason).toBe('defined');
  });

  test('read operation without an explicit target id is blocked on renegotiation, not treated as out-of-scope', async () => {
    // "show surgical slices in Sydney" classifies as getIntent (no plural/all/my
    // signal) but extracts no id -- the generalized target-required guard should
    // block it, distinct from the old (now-retired) blanket out-of-scope refusal.
    const response = await handleResolveIntentTool(
      { intent: 'show surgical slices in Sydney' },
      null,
      mockLogger,
      'test-read-op'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('getIntent');
    expect(result.operation.inScope).toBe(true);
    expect(result.dispatch.ready).toBe(false);
    expect(result.renegotiationNeeded).toBe(true);
    expect(result.renegotiationReason).toBe('TARGET_ID_REQUIRED');
  });
});

// PRD #51: a bare service-type noun with no explicit verb ("surgical slice
// in Sydney") used to silently classify as createIntent at 0.6 confidence.
// classifyOperation() now returns operation: 'unknown' instead. This block
// proves the AI-unavailable (regex-only) path surfaces that as a clear,
// actionable renegotiation — the same TARGET_ID_REQUIRED-style convention
// already used above — rather than a silent dispatch.ready: false with no
// explanation of why.
describe('handleResolveIntentTool — operation undetermined gets clear guidance (PRD #51)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKB();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('bare noun-phrase with no verb: renegotiation needed, clear guidance, not a silent dispatch:false', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'surgical slice in Sydney' }, // no verb at all
      null, // AI unavailable — regex is the sole answer
      mockLogger,
      'test-req-unknown-op'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('unknown');
    expect(result.dispatch.ready).toBe(false);
    expect(result.renegotiationNeeded).toBe(true);
    expect(result.renegotiationReason).toBe('OPERATION_UNDETERMINED');
    expect(result.guidance).toMatch(/create|delete|show|specify/i);
  });

  test('explicit-verb intent is unaffected — no spurious guidance (regression)', async () => {
    const response = await handleResolveIntentTool(
      { intent: 'provision a surgical slice in Sydney' },
      null,
      mockLogger,
      'test-req-unknown-op-regression'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('createIntent');
    expect(result.renegotiationNeeded).toBeUndefined();
    expect(result.renegotiationReason).toBeUndefined();
  });

  // Found via live integration testing: doIntentResolution's missing-intent
  // early-return ALSO uses the 'unknown' operation sentinel (it predates
  // PRD #51), so without a guard the new OPERATION_UNDETERMINED branch
  // clobbered its existing, more specific guidance ("The `intent` field is
  // required...") with the new "Could not determine what action..." text.
  test('missing intent field keeps its own guidance — not overwritten by OPERATION_UNDETERMINED', async () => {
    const response = await handleResolveIntentTool(
      { intent: '' } as any,
      null,
      mockLogger,
      'test-req-missing-intent'
    );

    const result = JSON.parse((response.content[0] as { type: string; text: string }).text);
    expect(result.operation.operation).toBe('unknown');
    expect(result.guidance).toContain('intent');
    expect(result.guidance).not.toContain('Could not determine what action');
    expect(result.renegotiationReason).not.toBe('OPERATION_UNDETERMINED');
  });
});
