/**
 * Tool Execution Tracing for MCP Tools
 *
 * Provides generic tracing wrapper for all MCP tool executions,
 * creating INTERNAL spans with GenAI semantic conventions.
 *
 * Supports both STDIO (MCP) and HTTP (REST) transports transparently.
 */

import { trace, context, SpanStatusCode, SpanKind } from '@opentelemetry/api';
import { getTelemetry, McpClientInfo } from '../telemetry';

/**
 * Options for tool tracing
 */
export interface ToolTracingOptions {
  /** MCP client info for telemetry attribution */
  mcpClient?: McpClientInfo;
  /**
   * What the span records as the tool's input, in place of `args`, when defined. The handler still receives `args`
   * unchanged. The interfaces layer passes a copy in which values the tool will refuse are replaced by markers
   * (toolInputForTrace, src/interfaces/request-limits.ts; GitHub issue #345, design D8), so they never reach a trace.
   */
  traceInput?: unknown;
}

/**
 * The most characters of serialized input a tool span records in `gen_ai.tool.input` (GitHub issue #345, design D8).
 * It bounds what any tool's input can put into a trace, whatever its fields: a large ingest's content, or a field no
 * tool checks. An OTLP exporter would likely drop a span much larger anyway (gRPC's default message limit is 4 MiB).
 */
export const MAX_TRACED_TOOL_INPUT_LENGTH = 65_536;

/**
 * `serialized` as `gen_ai.tool.input` records it: whole when it is at most MAX_TRACED_TOOL_INPUT_LENGTH characters;
 * otherwise its first MAX_TRACED_TOOL_INPUT_LENGTH characters followed by the marker `…[truncated: N characters]`, N
 * being the full length. A surrogate pair the cut would split is left out whole, so the kept text stays valid UTF-16.
 * `undefined` (what JSON.stringify gives for undefined arguments) is returned as it is.
 */
function boundTracedInput(serialized: string | undefined): string | undefined {
  if (serialized === undefined || serialized.length <= MAX_TRACED_TOOL_INPUT_LENGTH) return serialized;
  let end = MAX_TRACED_TOOL_INPUT_LENGTH;
  const last = serialized.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${serialized.slice(0, end)}…[truncated: ${serialized.length} characters]`;
}

/**
 * Wraps a tool handler with OpenTelemetry tracing
 *
 * Creates an INTERNAL span for tool execution with:
 * - Tool name and input arguments
 * - Execution duration and success status
 * - Exception tracking for errors
 * - GenAI semantic conventions (gen_ai.tool.*)
 *
 * `gen_ai.tool.input` is `options.traceInput` when defined, else `args`, serialized as pretty-printed JSON and recorded
 * up to MAX_TRACED_TOOL_INPUT_LENGTH (65,536) characters. A longer serialization is cut there and ends with the marker
 * `…[truncated: N characters]`, where N is its full length, e.g. `…[truncated: 10485800 characters]`.
 *
 * @param toolName - Name of the MCP tool being executed
 * @param args - Tool input arguments, passed to the handler unchanged (serialized for the span unless traceInput is given)
 * @param handler - Async function that implements the tool logic
 * @param options - Optional tracing options (MCP client info, the input to record)
 * @returns Promise resolving to the tool handler result
 *
 * @example
 * ```typescript
 * const result = await withToolTracing('recommend', { intent: 'deploy postgres' }, async (args) => {
 *   return await handleRecommendTool(args);
 * }, { mcpClient: { name: 'claude-code', version: '1.0.0' } });
 * ```
 */
export async function withToolTracing<T, A = unknown>(
  toolName: string,
  args: A,
  handler: (args: A) => Promise<T>,
  options?: ToolTracingOptions
): Promise<T> {
  const tracer = trace.getTracer('nlp-ms-mcp');
  const tracedInput = options?.traceInput !== undefined ? options.traceInput : args;

  // Create INTERNAL span for tool execution
  // Using INTERNAL kind since this is business logic within the server process
  const span = tracer.startSpan(
    `execute_tool ${toolName}`,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        // GenAI semantic conventions for tool execution
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.input': boundTracedInput(JSON.stringify(tracedInput, null, 2)),
        // MCP client info (if available)
        ...(options?.mcpClient && {
          'mcp.client.name': options.mcpClient.name,
          'mcp.client.version': options.mcpClient.version,
        }),
      },
    }
  );

  // Execute handler within active span context
  // This ensures any child spans (AI calls, K8s operations) become children of this span
  return await context.with(trace.setSpan(context.active(), span), async () => {
    const startTime = Date.now();
    try {
      const result = await handler(args);
      const duration = Date.now() - startTime;

      // Record success metrics
      span.setAttributes({
        'gen_ai.tool.duration_ms': duration,
        'gen_ai.tool.success': true,
      });
      span.setStatus({ code: SpanStatusCode.OK });

      // Track telemetry (fire-and-forget, async)
      getTelemetry().trackToolExecution(toolName, true, duration, options?.mcpClient);

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorType = (error as Error).constructor?.name || 'Error';

      // Record error details without disrupting original error flow
      span.recordException(error as Error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: (error as Error).message,
      });

      // Track telemetry for failed execution (fire-and-forget, async)
      getTelemetry().trackToolExecution(toolName, false, duration, options?.mcpClient);
      getTelemetry().trackToolError(toolName, errorType, options?.mcpClient);

      // Re-throw to preserve original error handling behavior
      throw error;
    } finally {
      // Always end span regardless of success/failure
      span.end();
    }
  });
}
