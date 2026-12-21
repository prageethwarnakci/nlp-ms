/**
 * Tool Registry
 *
 * Aggregates all kubectl, vector, and knowledge tools and exports them for the describe and invoke hooks.
 *
 * PRD #66: helm_* tools, most kubectl_* tools, collection_list/collection_delete, and
 * shell_exec were removed here — zero callers anywhere in nlp-ms's src/ (verified via
 * per-tool grep, not sampled). Only the tools nlp-ms's actual intent/KB flows use remain.
 */

import { ToolDefinition } from '../types';
import { KubectlTool } from './base';
import { QdrantTool } from './qdrant-base';

// Kubectl tools actually used by nlp-ms (see prds/66-remove-dead-weight-agentic-tools-plugin.md):
// - kubectlApply/kubectlExec/kubectlLogs: KB-ingestion Job orchestration (src/core/knowledge-ingestion-job.ts)
// - kubectlVersion/kubectlGetResourceJson: system diagnostics (src/tools/version.ts)
import { kubectlGetResourceJson } from './kubectl-get-resource-json';
import { kubectlVersion } from './kubectl-version';
import { kubectlApply } from './kubectl-apply';
import { kubectlExec } from './kubectl-exec';
import { kubectlLogs } from './kubectl-logs';

// PRD #359: Vector database tools (Qdrant operations)
import { VECTOR_TOOLS } from './vector';

// PRD #356: Knowledge base tools (document chunking)
import { KNOWLEDGE_TOOLS, KnowledgeTool } from './knowledge';

/**
 * All kubectl tools in a single array
 * Add new tools here to register them automatically
 */
const ALL_KUBECTL_TOOLS: KubectlTool[] = [
  kubectlGetResourceJson,
  kubectlVersion,
  kubectlApply,
  kubectlExec,
  kubectlLogs,
];

/**
 * Union type for all tool types
 */
type AnyTool = KubectlTool | QdrantTool | KnowledgeTool;

/**
 * Combined list of all tools
 */
const ALL_TOOLS: AnyTool[] = [...ALL_KUBECTL_TOOLS, ...VECTOR_TOOLS, ...KNOWLEDGE_TOOLS];

/**
 * Tool definitions for the describe hook
 * Extracted from each tool's definition property
 */
export const TOOLS: ToolDefinition[] = ALL_TOOLS.map((tool) => tool.definition);

/**
 * Tool handler function type
 */
export type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

/**
 * Map of tool names to their handlers for the invoke hook
 * Built automatically from the ALL_TOOLS array
 *
 * It has no prototype (GitHub #619): a tool name comes from the caller, and on a plain object
 * `TOOL_HANDLERS['constructor']` is a function. Read it through `getToolHandler`, which also checks
 * that the name is an own property.
 */
export const TOOL_HANDLERS: Record<string, ToolHandler> = Object.assign(
  Object.create(null) as Record<string, ToolHandler>,
  Object.fromEntries(ALL_TOOLS.map((tool) => [tool.definition.name, tool.handler]))
);

/**
 * The handler of a registered tool, or undefined for any other name: a name that is not a string, one that
 * is not registered, and one that is a property of every object (`constructor`, `toString`, ...).
 */
export function getToolHandler(name: unknown): ToolHandler | undefined {
  if (typeof name !== 'string' || !Object.hasOwn(TOOL_HANDLERS, name)) {
    return undefined;
  }
  return TOOL_HANDLERS[name];
}

/**
 * Whether `name` is the name of a tool this plugin registers. Used to decide whether a name may appear in
 * a log line: only a registered name may, because the caller chooses the string.
 */
export function isRegisteredTool(name: unknown): name is string {
  return typeof name === 'string' && Object.hasOwn(TOOL_HANDLERS, name);
}
