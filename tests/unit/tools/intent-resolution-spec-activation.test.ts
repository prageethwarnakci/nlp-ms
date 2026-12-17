import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';

// authorSpecDraft activation needs zero KB/domain info (the body is a
// fixed constant), so unlike spec creation this file never needs to mock
// searchKnowledgeBase returning real content — but intentRegexResolution
// still imports it, so the mock module must exist to avoid a real network
// call if the branch placement is ever wrong.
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

describe('intentRegexResolution — spec draft activation (authorSpecDraft)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Positive Cases', () => {
    test('resolves an activation intent with a draft id into the fixed {lifecycleStatus: "ACTIVE"} body, without touching the knowledge base', async () => {
      const result = await intentRegexResolution(
        'submit the draft intent specification ispec-edge-001',
        undefined,
        mockLogger,
        'test-activation-1',
      );

      expect(result.resolved).toBe(true);
      expect(result.operation?.operation).toBe('authorSpecDraft');
      expect(result.operation?.reason).toBe('defined');
      expect(result.requestBody).toEqual({ lifecycleStatus: 'ACTIVE' });
      expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
    });

    test('the activation body has no other fields — never Intent-shaped, never AI-hallucinated extras', async () => {
      const result = await intentRegexResolution(
        'activate the intent specification draft ispec-9',
        undefined,
        mockLogger,
        'test-activation-2',
      );

      expect(Object.keys(result.requestBody!)).toEqual(['lifecycleStatus']);
      expect(result.requestBody).not.toHaveProperty('humanExpression');
      expect(result.requestBody).not.toHaveProperty('name');
    });
  });

  describe('Negative Cases', () => {
    test('an activation intent with no extractable draft id still resolves (does not error out) — renegotiation is handleResolveIntentTool\'s job, not this function\'s', async () => {
      const result = await intentRegexResolution(
        'submit my intent specification draft',
        undefined,
        mockLogger,
        'test-activation-3',
      );

      expect(result.operation?.operation).toBe('authorSpecDraft');
      expect(result.operation?.target?.draftId).toBeUndefined();
      expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
    });

    test('createIntent is unaffected — still goes through the normal KB-backed path', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney',
        true,
        mockLogger,
        'test-activation-4',
      );

      expect(result.operation?.operation).toBe('createIntent');
      expect(mockSearchKnowledgeBase).toHaveBeenCalled();
    });
  });
});

describe('handleResolveIntentTool — spec draft activation end-to-end', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  describe('Positive Cases', () => {
    test('dispatch.ready is true with the activation body when a draft id is present', async () => {
      const response = await handleResolveIntentTool(
        { intent: 'submit the draft intent specification ispec-edge-001' },
        null, // nlpMs=null forces the regex path
        mockLogger,
        'test-e2e-activation-1',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      expect(result.operation).toMatchObject({ operation: 'authorSpecDraft', service: 'id-ms', reason: 'defined' });
      expect(result.renegotiationNeeded).toBeUndefined();
      expect(result.dispatch?.ready).toBe(true);
      expect(result.dispatch?.confirmationToken).toEqual(expect.any(String));

      const confirmationBody = result.dispatch?.confirmationBody as { method: string; path: string; requestBody: Record<string, unknown> };
      expect(confirmationBody.method).toBe('PATCH');
      expect(confirmationBody.path).toBe('/intentManagement/v5/intentSpecification/draft/ispec-edge-001');
      expect(confirmationBody.requestBody).toEqual({ lifecycleStatus: 'ACTIVE' });
    });
  });

  describe('Negative Cases', () => {
    test('renegotiation is requested (not a broken dispatch attempt) when no draft id is present', async () => {
      const response = await handleResolveIntentTool(
        { intent: 'submit my intent specification draft' },
        null,
        mockLogger,
        'test-e2e-activation-2',
      );
      const result = JSON.parse(response.content[0].text) as IntentResolutionResult;

      expect(result.operation?.operation).toBe('authorSpecDraft');
      expect(result.renegotiationNeeded).toBe(true);
      expect(result.renegotiationReason).toBe('TARGET_DRAFT_REQUIRED');
      expect(result.guidance).toContain('draft ID');
      expect(result.dispatch?.ready).toBe(false);
      expect(result.dispatch?.confirmationToken).toBeUndefined();
    });
  });
});
