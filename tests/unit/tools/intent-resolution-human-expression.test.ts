/**
 * Regression: requestBody.humanExpression must be a deterministic, verbatim
 * echo of the caller's raw intent — never the AI's own copy of it.
 *
 * The AI prompt instructs the model to "copy the user's original NL
 * verbatim" (prompts/intent-resolution.md), but that's a soft instruction,
 * not a guarantee: live testing found the model paraphrasing/sanitizing
 * content that looks like an XSS payload (e.g. dropping a literal
 * `<script>` tag) instead of echoing it unchanged. Since the server already
 * has the raw intent string in hand, there's no reason to trust the model to
 * correctly round-trip it — pin it deterministically instead.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { NlpMs } from '../../../src/core/index.js';
import type { ToolLoopConfig, AgenticResult } from '../../../src/core/ai-provider.interface.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
}));

import { handleResolveIntentTool } from '../../../src/tools/intent-resolution.js';

const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

const SURGICAL_CONFIG = `
{
  "resolutionConfig": {
    "defaults": { "serviceType": "surgical-connectivity", "serviceClass": "critical-gold", "priority": "critical" },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-HOSP-001" },
      "serviceTypes": { "surgical slice": "surgical-connectivity" }
    }
  }
}
`;
const SURGICAL_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

function mockSurgicalOnlyKb() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({ success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 });
}

/** AI "succeeds" but paraphrases/sanitizes humanExpression instead of
 *  echoing the raw intent verbatim — reproduces the live XSS-content bug. */
function makeSanitizingNlpMs(): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => {
    const finalMessage = JSON.stringify({
      resolved: true,
      confidence: 0.95,
      entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
      constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity' },
      specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
      operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
      requestBody: { submit: true, humanExpression: 'surgical slice in Sydney' },
    });
    return { finalMessage, iterations: 1, toolCallsExecuted: [] };
  });
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

describe('requestBody.humanExpression fidelity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('is pinned to the raw intent verbatim even when AI paraphrases/sanitizes it', async () => {
    mockSurgicalOnlyKb();
    const nlpMs = makeSanitizingNlpMs();
    const intent = '<script>alert("xss")</script> surgical slice in Sydney';

    const response = await handleResolveIntentTool({ intent, submit: true }, nlpMs, mockLogger as any, 'req-human-expr');

    const body = JSON.parse((response as any).content[0].text);
    expect(body.resolved).toBe(true);
    expect(body.requestBody.humanExpression).toBe(intent);
  });
});
