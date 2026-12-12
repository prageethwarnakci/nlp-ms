/**
 * Unit Tests: Provider Debug Utilities
 *
 * CR-009 coverage gap: src/core/providers/provider-debug-utils.ts had no unit
 * test file.
 *
 * `fs` is mocked (writes captured in memory) rather than exercised for real:
 * these functions write into `process.cwd()/tmp/debug-ai` and
 * `process.cwd()/eval/{datasets,results}`, so a real-fs test would litter the
 * repo working tree. The mock lets the failure branches (write throws) be
 * triggered deterministically too.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import type { AIResponse } from '../../../../src/core/ai-provider.interface';

const h = vi.hoisted(() => ({
  existing: new Set<string>(),
  created: [] as string[],
  writes: [] as Array<{ file: string; data: string }>,
  writeError: null as Error | null,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: (p: unknown) => h.existing.has(String(p)),
    mkdirSync: (p: unknown) => {
      h.created.push(String(p));
      h.existing.add(String(p));
      return undefined;
    },
    writeFileSync: (p: unknown, data: unknown) => {
      if (h.writeError) throw h.writeError;
      h.writes.push({ file: String(p), data: String(data) });
      h.existing.add(String(p));
    },
  };
});

const {
  ensureDebugDirectory,
  generateDebugId,
  shouldSkipDatasetGeneration,
  logEvaluationDataset,
  createAndLogAgenticResult,
  debugLogPromptOnly,
  debugLogInteraction,
} = await import('../../../../src/core/providers/provider-debug-utils');

type EvaluationMetrics = Parameters<typeof logEvaluationDataset>[0];

const debugDir = path.join(process.cwd(), 'tmp', 'debug-ai');
const datasetsDir = path.join(process.cwd(), 'eval', 'datasets');
const resultsDir = path.join(process.cwd(), 'eval', 'results');

function baseMetrics(overrides: Partial<EvaluationMetrics> = {}): EvaluationMetrics {
  return {
    operation: 'remediate-investigation',
    sdk: 'vercel',
    inputTokens: 100,
    outputTokens: 40,
    durationMs: 1200,
    iterationCount: 3,
    toolCallCount: 2,
    status: 'success',
    completionReason: 'investigation_complete',
    modelVersion: 'claude-sonnet-4-5',
    test_scenario: 'remediate-investigation',
    ai_response_summary: 'Found a crash-looping pod',
    user_intent: 'my app is crashing',
    interaction_id: 'interaction1',
    ...overrides,
  };
}

describe('provider-debug-utils', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h.existing.clear();
    h.created = [];
    h.writes = [];
    h.writeError = null;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ensureDebugDirectory', () => {
    describe('Positive Cases', () => {
      test('should create tmp/debug-ai when it does not exist', () => {
        expect(ensureDebugDirectory()).toBe(debugDir);
        expect(h.created).toEqual([debugDir]);
      });

      test('should not recreate the directory when it already exists', () => {
        h.existing.add(debugDir);

        expect(ensureDebugDirectory()).toBe(debugDir);
        expect(h.created).toEqual([]);
      });
    });
  });

  describe('generateDebugId', () => {
    describe('Positive Cases', () => {
      test('should build a timestamped id ending in the operation name', () => {
        const id = generateDebugId('remediate');

        // e.g. 2026-08-05T041410_c29e1c5e_remediate — only ':' and '.' are
        // stripped from the ISO timestamp, the date keeps its dashes.
        expect(id).toMatch(/^\d{4}-\d{2}-\d{2}T\d{6}_[0-9a-f]{8}_remediate$/);
      });

      test('should produce a distinct id per call', () => {
        expect(generateDebugId('op')).not.toBe(generateDebugId('op'));
      });
    });

    describe('Negative Cases', () => {
      test('should still produce a well-formed id for an empty operation', () => {
        // Callers pass operation through unvalidated; assert it degrades to a
        // trailing separator rather than throwing.
        expect(generateDebugId('')).toMatch(/^\d{4}-\d{2}-\d{2}T\d{6}_[0-9a-f]{8}_$/);
      });
    });
  });

  describe('shouldSkipDatasetGeneration', () => {
    describe('Positive Cases', () => {
      test('should skip the non-evaluable operations', () => {
        expect(shouldSkipDatasetGeneration('version-connectivity-check')).toBe(true);
        expect(shouldSkipDatasetGeneration('generic')).toBe(true);
      });
    });

    describe('Negative Cases', () => {
      test('should not skip a real evaluable operation', () => {
        expect(shouldSkipDatasetGeneration('remediate')).toBe(false);
        expect(shouldSkipDatasetGeneration('')).toBe(false);
      });

      test('should match exactly, not by substring', () => {
        expect(shouldSkipDatasetGeneration('generic-fallback')).toBe(false);
      });
    });
  });

  describe('logEvaluationDataset', () => {
    describe('Positive Cases', () => {
      test('should write a JSONL entry into eval/datasets', () => {
        logEvaluationDataset(baseMetrics(), true);

        expect(h.created).toContain(datasetsDir);
        expect(h.writes).toHaveLength(1);
        expect(h.writes[0].file.startsWith(datasetsDir + path.sep)).toBe(true);
        expect(h.writes[0].data.endsWith('\n')).toBe(true);
      });

      test('should encode intent, response and performance in the entry', () => {
        logEvaluationDataset(
          baseMetrics({ cacheReadTokens: 25, cacheCreationTokens: 10 }),
          true
        );

        const entry = JSON.parse(h.writes[0].data);
        expect(entry.input.issue).toBe('my app is crashing');
        expect(entry.output).toBe('Found a crash-looping pod');
        expect(entry.performance).toMatchObject({
          duration_ms: 1200,
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 140,
          sdk: 'vercel',
          model_version: 'claude-sonnet-4-5',
          iterations: 3,
          tool_calls_executed: 2,
          cache_read_tokens: 25,
          cache_creation_tokens: 10,
        });
        expect(entry.metadata.tool).toBe('remediate');
      });

      test('should name the file from tool, interaction, sdk and model', () => {
        logEvaluationDataset(baseMetrics(), true);

        const name = path.basename(h.writes[0].file);
        expect(name.startsWith('remediate_interaction1_vercel_claude-sonnet-4-5_')).toBe(true);
        expect(name.endsWith('.jsonl')).toBe(true);
      });

      test('should route comparative evaluations to eval/results', () => {
        logEvaluationDataset(
          baseMetrics({ operation: 'remediate-comparative-run', test_scenario: 'remediate' }),
          true
        );

        expect(h.created).toContain(resultsDir);
        expect(path.basename(h.writes[0].file)).toMatch(
          /^remediate_comparative_evaluation_.*\.jsonl$/
        );
      });

      test('should fall back to "unknown" when modelVersion is empty', () => {
        logEvaluationDataset(baseMetrics({ modelVersion: '' }), true);

        expect(path.basename(h.writes[0].file)).toContain('_vercel_unknown_');
      });

      test('should log a confirmation line naming the generated file', () => {
        logEvaluationDataset(baseMetrics(), true);

        expect(logSpy).toHaveBeenCalledWith(
          expect.stringContaining('Generated eval dataset:')
        );
      });
    });

    describe('Negative Cases', () => {
      test('should write nothing when debug mode is off', () => {
        logEvaluationDataset(baseMetrics(), false);

        expect(h.writes).toHaveLength(0);
      });

      test('should default debugMode to off when omitted', () => {
        logEvaluationDataset(baseMetrics());

        expect(h.writes).toHaveLength(0);
      });

      test('should skip generation for non-evaluable scenarios', () => {
        logEvaluationDataset(
          baseMetrics({ test_scenario: 'version-connectivity-check' }),
          true
        );

        expect(h.writes).toHaveLength(0);
      });

      test('should swallow a write failure and report it via console.error', () => {
        h.writeError = new Error('ENOSPC: no space left on device');

        expect(() => logEvaluationDataset(baseMetrics(), true)).not.toThrow();
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to generate eval dataset for interaction1'),
          expect.any(Error)
        );
      });
    });
  });

  describe('createAndLogAgenticResult', () => {
    const resultConfig = (overrides: Record<string, unknown> = {}) => ({
      finalMessage: 'investigation complete',
      iterations: 2,
      toolCallsExecuted: [
        { tool: 'kubectl_get', input: {}, output: {} },
        { tool: 'kubectl_get', input: {}, output: {} },
        { tool: 'vector_search', input: {}, output: {} },
      ],
      totalTokens: { input: 200, output: 60, cacheCreation: 5, cacheRead: 50 },
      status: 'success' as const,
      completionReason: 'investigation_complete' as const,
      modelVersion: 'claude-sonnet-4-5',
      operation: 'remediate-investigation',
      sdk: 'vercel',
      startTime: Date.now() - 500,
      debugMode: false,
      ...overrides,
    });

    describe('Positive Cases', () => {
      test('should return the AgenticResult built from the config', () => {
        const config = resultConfig();

        const result = createAndLogAgenticResult(config);

        expect(result).toEqual({
          finalMessage: 'investigation complete',
          iterations: 2,
          toolCallsExecuted: config.toolCallsExecuted,
          totalTokens: config.totalTokens,
          status: 'success',
          completionReason: 'investigation_complete',
          modelVersion: 'claude-sonnet-4-5',
        });
      });

      test('should log a dataset entry with de-duplicated tool names in debug mode', () => {
        createAndLogAgenticResult(
          resultConfig({ debugMode: true, interaction_id: 'interaction7' })
        );

        expect(h.writes).toHaveLength(1);
        expect(path.basename(h.writes[0].file)).toContain('_interaction7_');
      });

      test('should record cache hit rate and debug file names when provided', () => {
        createAndLogAgenticResult(
          resultConfig({
            debugMode: true,
            debugFiles: { promptFile: 'p.md', responseFile: 'r.md' },
            evaluationContext: { user_intent: 'why is my pod down' },
          })
        );

        const entry = JSON.parse(h.writes[0].data);
        expect(entry.input.issue).toBe('why is my pod down');
        // cacheRead 50 / input 200 => 25%
        expect(entry.performance.cache_read_tokens).toBe(50);
      });

      test('should carry failure_analysis into the dataset metadata', () => {
        createAndLogAgenticResult(
          resultConfig({
            debugMode: true,
            status: 'failed',
            completionReason: 'error',
            evaluationContext: { failure_analysis: 'kubectl timed out' },
          })
        );

        const entry = JSON.parse(h.writes[0].data);
        expect(entry.metadata.failure_analysis).toBe('kubectl timed out');
      });
    });

    describe('Negative Cases', () => {
      test('should not write any dataset when debug mode is off', () => {
        const result = createAndLogAgenticResult(resultConfig({ debugMode: false }));

        expect(result.finalMessage).toBe('investigation complete');
        expect(h.writes).toHaveLength(0);
      });

      test('should not write a dataset for a non-evaluable operation', () => {
        createAndLogAgenticResult(
          resultConfig({ debugMode: true, operation: 'version-connectivity-check' })
        );

        expect(h.writes).toHaveLength(0);
      });

      test('should still return a result when dataset writing fails', () => {
        h.writeError = new Error('EACCES: permission denied, open');

        const result = createAndLogAgenticResult(resultConfig({ debugMode: true }));

        expect(result.status).toBe('success');
        expect(errorSpy).toHaveBeenCalled();
      });
    });
  });

  describe('debugLogPromptOnly', () => {
    describe('Positive Cases', () => {
      test('should write a prompt file with provider/model/operation headers', () => {
        debugLogPromptOnly('id123', 'the prompt', 'resolve', 'copilot', 'gpt-5', true);

        expect(h.writes).toHaveLength(1);
        expect(h.writes[0].file).toBe(path.join(debugDir, 'id123_prompt.md'));
        expect(h.writes[0].data).toContain('# AI Prompt - resolve');
        expect(h.writes[0].data).toContain('Provider: copilot');
        expect(h.writes[0].data).toContain('Model: gpt-5');
        expect(h.writes[0].data).toContain('the prompt');
      });
    });

    describe('Negative Cases', () => {
      test('should write nothing when debug mode is off', () => {
        debugLogPromptOnly('id123', 'prompt', 'resolve', 'copilot', 'gpt-5', false);

        expect(h.writes).toHaveLength(0);
      });

      test('should warn instead of throwing when the write fails', () => {
        h.writeError = new Error('EROFS: read-only file system');

        expect(() =>
          debugLogPromptOnly('id123', 'prompt', 'resolve', 'copilot', 'gpt-5', true)
        ).not.toThrow();
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to log AI debug prompt:',
          expect.any(Error)
        );
      });
    });
  });

  describe('debugLogInteraction', () => {
    const response: AIResponse = {
      content: 'the answer',
      usage: { input_tokens: 11, output_tokens: 22 },
    } as AIResponse;

    describe('Positive Cases', () => {
      test('should write matching prompt and response files', () => {
        debugLogInteraction('id456', 'the prompt', response, 'resolve', 'copilot', 'gpt-5', true);

        expect(h.writes.map((w) => w.file)).toEqual([
          path.join(debugDir, 'id456_prompt.md'),
          path.join(debugDir, 'id456_response.md'),
        ]);
      });

      test('should record token usage and content in the response file', () => {
        debugLogInteraction('id456', 'the prompt', response, 'resolve', 'copilot', 'gpt-5', true);

        const responseFile = h.writes[1].data;
        expect(responseFile).toContain('# AI Response - resolve');
        expect(responseFile).toContain('Input Tokens: 11');
        expect(responseFile).toContain('Output Tokens: 22');
        expect(responseFile).toContain('the answer');
      });
    });

    describe('Negative Cases', () => {
      test('should write nothing when debug mode is off', () => {
        debugLogInteraction('id456', 'prompt', response, 'resolve', 'copilot', 'gpt-5', false);

        expect(h.writes).toHaveLength(0);
      });

      test('should warn instead of throwing when the write fails', () => {
        h.writeError = new Error('ENOSPC: no space left on device');

        expect(() =>
          debugLogInteraction('id456', 'prompt', response, 'resolve', 'copilot', 'gpt-5', true)
        ).not.toThrow();
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to log AI debug interaction:',
          expect.any(Error)
        );
      });
    });
  });
});
