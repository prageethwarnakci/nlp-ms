/**
 * The `tools/list` answer, built once per tool set instead of once per request (GitHub #435, found while working on #406).
 *
 * The SDK's `McpServer` converts every registered tool's input and output schema to JSON Schema inside its `tools/list`
 * handler, on every call, and the stateless fallback builds a new `McpServer` for every request, so each follow-up paid that
 * conversion again. The answer depends on nothing but the registered tools, so it is built once per tool set and every server
 * with that tool set answers from it.
 *
 * The answer is never written by this module: it is what the SDK itself returns for the tools, taken from a reference
 * `McpServer` over an in-memory transport pair, so it is the SDK's own output and cannot drift from it on an SDK upgrade. Each
 * session server then has its `tools/list` handler replaced through the SDK's public `removeRequestHandler` and
 * `setRequestHandler`; nothing of the SDK is patched.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js';

/** What of a tool decides its entry in the answer. The handler does not: `tools/list` never runs it. */
export interface ToolSetMember {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

const schemaIds = new WeakMap<object, number>();
let nextSchemaId = 1;

/** A schema is told apart by identity: the tools share module-level schema objects, and a replaced one is a new tool set. */
function schemaId(schema: object | undefined): number {
  if (!schema) return 0;
  let id = schemaIds.get(schema);
  if (id === undefined) {
    id = nextSchemaId;
    nextSchemaId += 1;
    schemaIds.set(schema, id);
  }
  return id;
}

/**
 * A key that changes when the registered tool set changes: a tool added, removed or renamed, a changed description or
 * annotations, or a replaced input or output schema. Two servers get the same key only when they register the same tools.
 */
export function toolSetKey(members: readonly ToolSetMember[]): string {
  return JSON.stringify(
    members.map(member => [
      member.name,
      member.description,
      member.annotations ?? null,
      schemaId(member.schema),
      schemaId(member.outputSchema),
    ])
  );
}

/** Freeze a plain JSON value, so the one answer that every server hands out cannot be changed by what receives it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** How long the reference server may take to answer. It answers from memory in milliseconds; this only bounds a reply that never comes. */
export const TOOLS_LIST_BUILD_TIMEOUT_MS = 10_000;

/** The id of the one request this module sends, so a reply is told from any other message on the transport. */
const REQUEST_ID = 1;

/**
 * Ask a server that has its tools registered, and no transport yet, for its `tools/list` answer through the SDK's own handler.
 * The server is always closed afterwards, whether it answered, failed to connect, answered with an error or never answered.
 * `tools/list` needs no `initialize`; the stateless fallback relies on the same. Only the message that answers the request
 * counts; anything else on the transport is ignored. A reply that does not come within `timeoutMs` rejects.
 */
export async function listToolsFromSdk(server: McpServer, timeoutMs = TOOLS_LIST_BUILD_TIMEOUT_MS): Promise<ListToolsResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The timeout covers everything, connecting and sending included, and is raced against the build in the same turn it is
  // created: a rejection with no handler ends the process, so nothing may be awaited between creating it and racing it.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The SDK did not answer tools/list within ${timeoutMs} ms`)), timeoutMs);
  });
  const build = askForToolsList(server);
  try {
    return await Promise.race([build, timeout]);
  } finally {
    clearTimeout(timer);
    try {
      await server.server.close();
    } catch {
      // The reference server is not used again; a close that fails must not replace the answer or the error that is on its way out.
    }
  }
}

async function askForToolsList(server: McpServer): Promise<ListToolsResult> {
  const [asker, answerer] = InMemoryTransport.createLinkedPair();
  // The protocol server underneath, not `McpServer.connect` and `close`: this server is a tool set's, not a session's or a request's.
  await server.server.connect(answerer);
  const answer = new Promise<ListToolsResult>((resolve, reject) => {
    asker.onmessage = message => {
      const reply = message as { id?: unknown; result?: ListToolsResult; error?: { message?: string } };
      if (reply.id !== REQUEST_ID) return;
      if (reply.result) resolve(deepFreeze(reply.result));
      else reject(new Error(`The SDK answered tools/list with an error: ${reply.error?.message ?? 'no result'}`));
    };
  });
  await asker.start();
  await asker.send({ jsonrpc: '2.0', id: REQUEST_ID, method: 'tools/list' });
  return answer;
}

/**
 * The answers built so far, one tool set at a time. A server whose tool set differs from the held one builds its own and
 * replaces the held one, so a tool set that changed is never answered from the old list. A build that fails is not kept: the
 * next request builds again.
 */
export class ToolsListCache {
  private held?: { key: string; answer: Promise<ListToolsResult> };

  get(key: string, build: () => Promise<ListToolsResult>): Promise<ListToolsResult> {
    if (this.held?.key === key) return this.held.answer;
    const answer = build();
    const entry = { key, answer };
    this.held = entry;
    answer.catch(() => {
      if (this.held === entry) this.held = undefined;
    });
    return answer;
  }
}

/** Answer `tools/list` on a server whose tools are registered from `answer`, instead of converting the schemas again. */
export function answerToolsListFrom(server: McpServer, answer: () => Promise<ListToolsResult>): void {
  server.server.removeRequestHandler('tools/list');
  server.server.setRequestHandler(ListToolsRequestSchema, answer);
}
