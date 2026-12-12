/**
 * AI classifier fallback tests — gap 2: assert AI failures never block resolution.
 *
 * These tests verify that classifyOperationAI fails gracefully when:
 *   - the model returns unparseable JSON
 *   - the model returns an out-of-set operation
 *   - the AI provider throws
 *
 * In all cases, classifyOperationAI should return null (not rethrow), so the
 * resolver's fallback (deterministic classifier) takes over. The resolver must
 * never block on an AI call failing.
 */

import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { AIProvider, AIResponse } from '../../../src/core/ai-provider.interface.js';
import { classifyOperationAI, extractJson } from '../../../src/tools/operation-classifier-ai.js';
import { reconcileOperation, classifyOperation } from '../../../src/tools/operation-classifier.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

describe('classifyOperationAI — fallback on AI failure', () => {
  test('returns null when AI returns unparseable JSON', async () => {
    const mockAI: AIProvider = {
      sendMessage: vi.fn().mockResolvedValue({
        content: 'not valid json at all!!!',
        usage: { input_tokens: 10, output_tokens: 10 },
      } as AIResponse),
      isInitialized: () => true,
      getDefaultModel: () => 'fake-model',
      getProvider: () => 'fake',
    } as unknown as AIProvider;

    const result = await classifyOperationAI('provision surgical slice in Sydney', mockAI, mockLogger, 'test-1');
    expect(result).toBeNull();
  });

  test('returns null when AI returns out-of-set operation', async () => {
    const mockAI: AIProvider = {
      sendMessage: vi.fn().mockResolvedValue({
        content: JSON.stringify({ operation: 'deleteAllTheThings', confidence: 0.9 }),
        usage: { input_tokens: 10, output_tokens: 10 },
      } as AIResponse),
      isInitialized: () => true,
      getDefaultModel: () => 'fake-model',
      getProvider: () => 'fake',
    } as unknown as AIProvider;

    const result = await classifyOperationAI('delete everything', mockAI, mockLogger, 'test-2');
    expect(result).toBeNull();
  });

  test('returns null when AI provider throws', async () => {
    const mockAI: AIProvider = {
      sendMessage: vi.fn().mockRejectedValue(new Error('API rate limit exceeded')),
      isInitialized: () => true,
      getDefaultModel: () => 'fake-model',
      getProvider: () => 'fake',
    } as unknown as AIProvider;

    const result = await classifyOperationAI('provision surgical slice', mockAI, mockLogger, 'test-3');
    expect(result).toBeNull();
  });

  test('returns null when provider is not initialized', async () => {
    const mockAI: AIProvider = {
      sendMessage: vi.fn(),
      isInitialized: () => false,
      getDefaultModel: () => 'fake-model',
      getProvider: () => 'fake',
    } as unknown as AIProvider;

    const result = await classifyOperationAI('any intent', mockAI, mockLogger, 'test-4');
    expect(result).toBeNull();
  });

  test('reconcile falls back to deterministic when AI returns null', async () => {
    // When AI fails (null), reconcileOperation should use the deterministic
    // result, so the resolver never blocks.
    const det = classifyOperation('submit my existing draft in Sydney');
    const aiNull = null;

    const result = reconcileOperation(aiNull, det);
    expect(result.operation).toBe('submitExistingDraft');
    expect(result.inScope).toBe(true);
    // The confidence should be deterministic (not AI-calibrated)
    expect(result.confidence).toBe(det.confidence);
  });

  test('AI provider null never crashes the classifier', async () => {
    const result = await classifyOperationAI('any intent', null, mockLogger, 'test-5');
    expect(result).toBeNull();
  });

  test('AI provider undefined never crashes the classifier', async () => {
    const result = await classifyOperationAI('any intent', undefined, mockLogger, 'test-6');
    expect(result).toBeNull();
  });
});

// PRD #57: mirrors intent-resolution.ts's parseAIResponse fix — same bug
// class, same fix shape (prefer the last fenced ```json block).
describe('extractJson', () => {
  test('parses a plain JSON object with no surrounding text (regression)', () => {
    expect(extractJson('{"operation": "createIntent", "confidence": 0.9}')).toEqual({ operation: 'createIntent', confidence: 0.9 });
  });

  test('parses a single fenced ```json block with prose around it (regression)', () => {
    const text = 'Here is my answer:\n\n```json\n{"operation": "createIntent", "confidence": 0.9}\n```\n\nDone.';
    expect(extractJson(text)).toEqual({ operation: 'createIntent', confidence: 0.9 });
  });

  test('uses the LAST fenced json block when an earlier intermediate JSON-like snippet appears mid-reasoning', () => {
    const text = `
## Reasoning
\`\`\`json
{"note": "intermediate, not the real answer"}
\`\`\`

## Final Answer
\`\`\`json
{"operation": "createIntent", "confidence": 0.9}
\`\`\`
`;
    expect(extractJson(text)).toEqual({ operation: 'createIntent', confidence: 0.9 });
  });

  test('falls back to brace-matching when no fenced block is present (regression)', () => {
    expect(extractJson('The answer is {"operation": "deleteIntent"} as shown.')).toEqual({ operation: 'deleteIntent' });
  });

  test('returns null when no JSON can be found at all (regression)', () => {
    expect(extractJson('I could not determine an answer.')).toBeNull();
  });
});
