/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D8, review finding CR-001): what
 * `withToolTracing` records as a tool span's `gen_ai.tool.input`.
 *
 * - `options.traceInput`, when given, is recorded instead of the arguments; the handler still receives the arguments.
 * - The recorded serialization is at most 65,536 characters. A longer one is cut there and ends with the marker
 *   `…[truncated: <full length> characters]`.
 *
 * Spans go to an in-memory exporter behind a tracer provider registered globally for this file, and removed after it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { MAX_TRACED_TOOL_INPUT_LENGTH, withToolTracing } from '../../../src/core/tracing/tool-tracing';

const LIMIT = 65_536;

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  trace.disable();
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
});

/** The `gen_ai.tool.input` of the one `execute_tool <toolName>` span exported. */
async function tracedInput(toolName: string): Promise<unknown> {
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans().filter((span) => span.name === `execute_tool ${toolName}`);
  expect(spans).toHaveLength(1);
  return spans[0].attributes['gen_ai.tool.input'];
}

/** Arguments `{ x: 'a…a' }` whose pretty-printed serialization, as the span records it, is exactly `length` characters. */
function argsSerializedTo(length: number): { x: string } {
  const overhead = JSON.stringify({ x: '' }, null, 2).length;
  const args = { x: 'a'.repeat(length - overhead) };
  expect(JSON.stringify(args, null, 2)).toHaveLength(length);
  return args;
}

describe('withToolTracing: traceInput (#345 D8)', () => {
  test('traceInput is recorded instead of the arguments, and the handler receives the arguments unchanged', async () => {
    const args = { sessionId: 'SECRETSESSIONCANARY', intent: 'deploy' };
    let received: unknown;

    const result = await withToolTracing(
      'traceInputTool',
      args,
      async (handlerArgs) => {
        received = handlerArgs;
        return 'done';
      },
      { traceInput: { sessionId: '[refused: 19 characters]', intent: 'deploy' } }
    );

    expect(result).toBe('done');
    expect(received).toBe(args);
    expect(received).toEqual({ sessionId: 'SECRETSESSIONCANARY', intent: 'deploy' });
    const recorded = await tracedInput('traceInputTool');
    expect(JSON.parse(recorded as string)).toEqual({ sessionId: '[refused: 19 characters]', intent: 'deploy' });
    expect(recorded).not.toContain('SECRETSESSIONCANARY');
  });

  test('without traceInput the arguments are recorded, as before', async () => {
    const args = { intent: 'deploy', sessionId: 'abc' };

    await withToolTracing('plainTool', args, async () => 'done');

    expect(await tracedInput('plainTool')).toBe(JSON.stringify(args, null, 2));
  });
});

describe('withToolTracing: the recorded input is at most 65,536 characters (#345 D8)', () => {
  test('the limit is 65,536', () => {
    expect(MAX_TRACED_TOOL_INPUT_LENGTH).toBe(LIMIT);
  });

  test('a serialization of exactly 65,536 characters is recorded whole', async () => {
    const args = argsSerializedTo(LIMIT);

    await withToolTracing('atLimitTool', args, async () => 'done');

    expect(await tracedInput('atLimitTool')).toBe(JSON.stringify(args, null, 2));
  });

  test('a serialization of 65,537 characters is cut at 65,536 and ends with a marker giving the full length', async () => {
    const args = argsSerializedTo(LIMIT + 1);
    const serialized = JSON.stringify(args, null, 2);
    let received: unknown;

    await withToolTracing('overLimitTool', args, async (handlerArgs) => {
      received = handlerArgs;
      return 'done';
    });

    expect(await tracedInput('overLimitTool')).toBe(`${serialized.slice(0, LIMIT)}…[truncated: 65537 characters]`);
    expect(received).toBe(args);
    expect((received as { x: string }).x).toHaveLength(args.x.length);
  });

  test('a large input is cut the same way, the marker giving its full length', async () => {
    const args = argsSerializedTo(10_485_800);

    await withToolTracing('largeTool', args, async () => 'done');

    const recorded = (await tracedInput('largeTool')) as string;
    expect(recorded).toHaveLength(LIMIT + '…[truncated: 10485800 characters]'.length);
    expect(recorded.endsWith('…[truncated: 10485800 characters]')).toBe(true);
  });

  test('a traceInput is cut the same way', async () => {
    const traceInput = argsSerializedTo(LIMIT + 1);

    await withToolTracing('tracedInputTool', { small: true }, async () => 'done', { traceInput });

    expect(await tracedInput('tracedInputTool')).toBe(`${JSON.stringify(traceInput, null, 2).slice(0, LIMIT)}…[truncated: 65537 characters]`);
  });

  test('a cut never splits a surrogate pair: one that would straddle the limit is left out whole', async () => {
    // `{\n  "x": "` is 10 characters; padding puts the pair's high surrogate at index 65,535, the last one kept.
    const args = { x: `${'a'.repeat(LIMIT - 11)}😀${'b'.repeat(10)}` };
    const serialized = JSON.stringify(args, null, 2);
    expect(serialized.charCodeAt(LIMIT - 1)).toBeGreaterThanOrEqual(0xd800);
    expect(serialized.charCodeAt(LIMIT - 1)).toBeLessThanOrEqual(0xdbff);

    await withToolTracing('surrogateTool', args, async () => 'done');

    expect(await tracedInput('surrogateTool')).toBe(`${serialized.slice(0, LIMIT - 1)}…[truncated: ${serialized.length} characters]`);
  });
});
