/**
 * Model Context Protocol (MCP) Interface for nlp-ms
 *
 * Provides MCP server capabilities that expose nlp-ms functionality
 * to AI assistants through standardized protocol
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  isInitializeRequest,
  type ListToolsResult,
  type ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { NlpMs } from '../core/index';
import { ConsoleLogger, Logger } from '../core/error-handling';
import {
  VERSION_TOOL_NAME,
  VERSION_TOOL_DESCRIPTION,
  VERSION_TOOL_INPUT_SCHEMA,
  handleVersionTool,
} from '../tools/version';
import {
  MANAGE_KNOWLEDGE_TOOL_NAME,
  MANAGE_KNOWLEDGE_TOOL_DESCRIPTION,
  MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA,
  handleManageKnowledgeTool,
  type ManageKnowledgeInput,
} from '../tools/manage-knowledge';
import {
  KNOWLEDGE_ASK_TOOL_NAME,
  KNOWLEDGE_ASK_TOOL_DESCRIPTION,
  KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA,
  KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA,
  handleKnowledgeAskTool,
  type KnowledgeAskInput,
} from '../tools/knowledge-ask';
import {
  DISPATCH_INTENT_TOOL_NAME,
  DISPATCH_INTENT_TOOL_DESCRIPTION,
  DISPATCH_INTENT_TOOL_INPUT_SCHEMA,
  DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA,
  handleDispatchIntentTool,
  type DispatchIntentInput,
} from '../tools/dispatch-intent';

import {
  RESOLVE_INTENT_TOOL_NAME,
  RESOLVE_INTENT_TOOL_DESCRIPTION,
  RESOLVE_INTENT_TOOL_INPUT_SCHEMA,
  RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA,
  handleResolveIntentTool,
  type ResolveIntentInput,
} from '../tools/intent-resolution';

import { RestToolRegistry } from './rest-registry';
import {
  isPublicOpenApiRead,
  normalizedRequestPathname,
  RestApiRouter,
  sanitizeRequestUrlForLogging,
} from './rest-api';
import { MCP_CORS_ALLOW_HEADERS } from './cors-headers';
import { redactSensitiveHeaders } from './header-redaction';
import { authMode, checkBearerAuth } from './bearer-auth';
import { CallerConfigError, loadCallerAuth, startCallersFileWatch, type CallerAuth } from './callers';
import { refuseTool } from './authorization';
import { getCurrentCallerId, getCurrentIdentity, requestContext, type UserIdentity } from './request-context';
import { sendErrorResponse } from './error-response';
import { guardRequestHandler } from './request-handler-guard';
import { requestBodyLimitBytes, toolInputForTrace } from './request-limits';
import { isMalformedHostHeader, UNPARSEABLE_URL_PATH, withoutUserInfoPath } from '../core/request-target';
import { createHttpServerSpan, withToolTracing } from '../core/tracing';
import { context, trace } from '@opentelemetry/api';
import { getTelemetry, McpClientInfo } from '../core/telemetry';
import { PluginManager } from '../core/plugin-manager';
import { logUnexpectedError, unexpectedErrorMessage } from '../core/unexpected-error';
import { generateRequestId } from '../core/request-id';
import { answerToolsListFrom, listToolsFromSdk, toolSetKey, ToolsListCache } from './mcp-tools-list-cache';
import {
  claimRequestIds,
  MAX_SESSIONS_INVALID_LOG_MESSAGE,
  parseMaxSessions,
  REQUEST_ID_REFUSED_LOG_MESSAGE,
  requestIdRefusal,
  SESSION_LIMIT_LOG_MESSAGE,
  SESSION_LIMIT_LOG_INTERVAL_MS,
  SESSION_LIMIT_RETRY_AFTER_SECONDS,
  sendJsonRpcError,
  shortSessionRef,
  UNUSED_SESSION_TTL_MS,
} from './mcp-session-limits';
import { SESSION_REFUSED_LOG_MESSAGE, sessionSigningKey, signSessionId, verifySessionId } from './mcp-session-id';

/**
 * Tool handler function type
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Flexible handler type for various tool signatures
type ToolHandler = (args: any, ...rest: any[]) => Promise<unknown>;

/**
 * Tool arguments passed to handlers
 */
type ToolArgs = Record<string, unknown>;

export interface MCPServerConfig {
  name: string;
  version: string;
  description: string;
  author?: string;
  port?: number;
  host?: string;
  /** Optional PluginManager for plugin-based tools (PRD #343) */
  pluginManager?: PluginManager;
  /**
   * Serve a POST whose `Mcp-Session-Id` this process does not hold with a per-request server, instead of answering 404
   * (GitHub #406, OpenSpec change lift-single-replica-guard, design D2). Only for a deployment that runs more than one
   * server replica: the replica that did not create a session cannot hold it. Left out, it is read once, here, from the
   * environment variable `MCP_STATELESS_FALLBACK`, and only the exact value `true` turns it on, so a mistyped value fails
   * toward the behaviour a single replica has always had. Given, it overrides the environment, so a test can run two
   * servers with different settings in one process.
   */
  statelessFallback?: boolean;
  /**
   * The most sessions this process holds (GitHub #438, OpenSpec change harden-mcp-session-handling, design D3). An
   * `initialize` past it is refused with 503. Left out, it is read once, here, from `MCP_MAX_SESSIONS`; a value that is not
   * a positive integer keeps the default, 10000. Given, it overrides the environment, so a test can run a small cap.
   */
  maxSessions?: number;
}

/**
 * Per-session MCP state: each client gets its own McpServer + transport.
 * The SDK's Protocol class only supports one transport at a time,
 * so multi-user requires separate McpServer instances.
 */
interface McpSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  clientInfo?: McpClientInfo;
  lastActivity: number;
  /** False until the first request routed to the session after its `initialize`; a session never used is reaped sooner (D4). */
  used: boolean;
  /** The JSON-RPC request ids in flight on this session: a second request with one of them is refused (D2). */
  inFlight: Set<string | number>;
  /** In per-caller mode, the caller that initialized the session: the only one it serves. Unset otherwise. */
  owner?: string;
}

/** Sessions inactive for 1 hour are reaped (matches JWT expiry). */
const SESSION_TTL_MS = 60 * 60 * 1000;
/** How often to check for expired sessions. */
const SESSION_GC_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Thrown by parseRequestBody when the raw request body exceeds the cap (PRD #647
 * F1; since issue #318 the server-wide cap, requestBodyLimitBytes), so the HTTP
 * handler can map it to a 413 (matching the mock server's read-json-body.ts)
 * instead of buffering an unbounded body.
 */
class RequestBodyTooLargeError extends Error {
  public readonly limit: number;
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = 'RequestBodyTooLargeError';
    this.limit = limit;
  }
}

/** The tools an MCP server registers, as `getToolDefs` returns them. */
type ToolDefs = ReturnType<MCPServer['getToolDefs']>;

export class MCPServer {
  private nlpMs: NlpMs;
  private initialized: boolean = false;
  private logger: Logger;
  private config: MCPServerConfig;
  private httpServer?: ReturnType<typeof createServer>;
  /** Per-session state: each MCP client gets its own McpServer + transport */
  private sessions = new Map<string, McpSession>();
  private sessionGcTimer?: ReturnType<typeof setInterval>;
  private restRegistry: RestToolRegistry;
  private restApiRouter: RestApiRouter;
  private pluginManager?: PluginManager;
  private issuerUrl?: URL;
  /** Whether a POST for a session this process does not hold is served statelessly. Fixed when the server is built. */
  private readonly statelessFallback: boolean;
  /**
   * Closes of per-request fallback servers and transports that are under way. `stop()` waits for them (design D2,
   * "Cleanup"), so a shutdown does not leave a close running behind it.
   */
  private readonly pendingFallbackCloses = new Set<Promise<void>>();
  /** The `tools/list` answer for the registered tool set, built once and shared by every session server (GitHub #435). */
  private readonly toolsListCache = new ToolsListCache();
  /** The most sessions this process holds (design D3). Fixed when the server is built. */
  private readonly maxSessions: number;
  /** The named callers (NLP_MS_CALLERS_FILE), read once when the server is built; undefined in single-token mode. */
  private readonly callers: CallerAuth | undefined;
  private callersFileTimer?: ReturnType<typeof setInterval>;
  /** In per-caller mode, the key session ids are signed with (design D8); undefined in single-token mode. */
  private readonly sessionKey: Buffer | undefined;
  /** `initialize` calls that passed the cap check and have not stored their session yet; they count against the cap. */
  private pendingInitializations = 0;
  /** Refusals for the cap since the last log line, and when that line was written: the refusal log is rate-limited. */
  private refusedSinceLastLog = 0;
  private lastRefusalLogAt = 0;

  constructor(nlpMs: NlpMs, config: MCPServerConfig) {
    this.nlpMs = nlpMs;
    this.config = config;
    this.logger = new ConsoleLogger('MCPServer');
    this.pluginManager = config.pluginManager;
    // Before anything else: a callers file the server cannot use stops it here (design D11).
    this.callers = loadCallerAuth();
    // PRD #359: Plugin manager connected to unified registry in server.ts

    // Read once, here (design D2, "The flag"): exactly `true` turns it on, so `1`, `yes`, `True` and an empty value are off.
    this.statelessFallback = config.statelessFallback ?? process.env.MCP_STATELESS_FALLBACK === 'true';
    this.sessionKey = this.callers && this.loadSessionKey();

    const configuredCap = config.maxSessions;
    if (configuredCap !== undefined && Number.isInteger(configuredCap) && configuredCap > 0) {
      this.maxSessions = configuredCap;
    } else {
      const parsedCap = parseMaxSessions(process.env.MCP_MAX_SESSIONS);
      this.maxSessions = parsedCap.maxSessions;
      if (parsedCap.rejected) {
        // Operator-supplied configuration, not a secret; cut so a huge value cannot flood the line.
        this.logger.warn(MAX_SESSIONS_INVALID_LOG_MESSAGE, {
          value: String(process.env.MCP_MAX_SESSIONS).slice(0, 40),
          maxSessions: this.maxSessions,
        });
      }
    }

    this.logger.info('Initializing MCP Server', {
      name: config.name,
      version: config.version,
      author: config.author,
    });
    if (this.statelessFallback) {
      this.logger.info(
        'MCP stateless fallback is on: a POST for a session this process does not hold is served by a per-request server'
      );
    }

    // Initialize REST API components (shared across all sessions)
    this.restRegistry = new RestToolRegistry(this.logger);
    this.restApiRouter = new RestApiRouter(
      this.restRegistry,
      this.nlpMs,
      this.logger,
      this.pluginManager,
      { perCallerAccess: this.callers !== undefined }
    );

    // Log AI provider info
    this.configureHostProvider();

    // Register tools with REST registry (one-time, shared)
    this.registerRestTools();
  }

  /**
   * The key of per-caller mode's session ids. With the stateless fallback another replica must check an id this one signed,
   * so a key of this process's own would refuse it: the server does not start without the shared secret.
   */
  private loadSessionKey(): Buffer {
    const secret = process.env.DISPATCH_TOKEN_SECRET;
    if (!secret && this.statelessFallback) {
      throw new CallerConfigError(
        'NLP_MS_CALLERS_FILE is set and MCP_STATELESS_FALLBACK is true, but DISPATCH_TOKEN_SECRET is unset or empty. Every replica needs that secret to check the MCP session ids another one issued.'
      );
    }
    return sessionSigningKey(secret);
  }

  /** The id of a new session: bound to the request's caller in per-caller mode, a plain UUID otherwise. */
  private newSessionId(): string {
    return this.sessionKey ? signSessionId(this.sessionKey, getCurrentCallerId()) : randomUUID();
  }

  /** Whether this held session is another caller's (design D8). A refusal is logged here. */
  private isAnotherCallers(session: McpSession, sessionId: string): boolean {
    if (!this.sessionKey || session.owner === getCurrentCallerId()) return false;
    this.logSessionRefused(sessionId);
    return true;
  }

  /** Whether an id this process does not hold may be served statelessly: in per-caller mode, only for the caller it names. */
  private mayServeUnheld(sessionId: string): boolean {
    if (!this.sessionKey || verifySessionId(this.sessionKey, sessionId, getCurrentCallerId())) return true;
    this.logSessionRefused(sessionId);
    return false;
  }

  /** The reference and the caller, never the id. */
  private logSessionRefused(sessionId: string): void {
    this.logger.warn(SESSION_REFUSED_LOG_MESSAGE, { sessionRef: shortSessionRef(sessionId), caller: getCurrentCallerId() });
  }

  /**
   * Get the current MCP client info (available after client connects).
   * Returns info from the most recently connected session.
   */
  getMcpClientInfo(): McpClientInfo | undefined {
    // Return the last connected client's info (for telemetry compatibility)
    for (const session of this.sessions.values()) {
      if (session.clientInfo) return session.clientInfo;
    }
    return undefined;
  }

  /**
   * Register a tool with the REST registry only (shared, one-time).
   */
  private registerRestTool(
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: ToolHandler,
    category?: string,
    tags?: string[]
  ): void {
    // Issue #345 (design D8): the span records the input with any value the tool will refuse replaced by a marker.
    const restTracedHandler = async (args: ToolArgs) => {
      return await withToolTracing(name, args, handler, {
        mcpClient: { name: 'http', version: 'rest-api' },
        traceInput: toolInputForTrace(name, args),
      });
    };
    this.restRegistry.registerTool({
      name,
      description,
      inputSchema: inputSchema as Record<string, z.ZodSchema>,
      handler: restTracedHandler as (...args: unknown[]) => Promise<unknown>,
      category,
      tags,
    });
  }

  /**
   * Register a tool on a per-session McpServer instance.
   */
  private registerMcpTool(
    server: McpServer,
    session: McpSession,
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: ToolHandler,
    annotations?: ToolAnnotations,
    outputSchema?: Record<string, unknown>
  ): void {
    // Issue #345 (design D8): the span records the input with any value the tool will refuse replaced by a marker.
    const mcpTracedHandler = async (args: ToolArgs) => {
      // Before the handler, so a refused call does no work (design D5).
      const refused = this.callers && this.refusedToolCall(name, args);
      if (refused) return refused;
      try {
        return await withToolTracing(name, args, handler, {
          mcpClient: session.clientInfo,
          traceInput: toolInputForTrace(name, args),
        });
      } catch (error) {
        // GitHub issue #385: the backstop for an exception that escapes the tool handler (the REST tool routes have had
        // theirs since #375). The SDK would answer the exception's message as isError content; this answers the same shape
        // with a fixed text naming a requestId, and logs the exception under it and the tool's name. The handler's own
        // requestId is minted inside it and not visible here, so the backstop mints its own. Outside the tracing, so the
        // span still records the failure.
        const requestId = this.generateRequestId();
        logUnexpectedError(this.logger, 'MCP tool handler failed', error, { requestId, toolName: name });
        return {
          content: [{ type: 'text' as const, text: unexpectedErrorMessage(`running the ${name} tool`, requestId) }],
          isError: true,
        };
      }
    };
    /* eslint-disable @typescript-eslint/no-explicit-any -- MCP SDK type compatibility */
    server.registerTool(
      name,
      {
        description,
        inputSchema: inputSchema as any,
        ...(annotations ? { annotations } : {}),
        ...(outputSchema ? { outputSchema: outputSchema as any } : {}),
      },
      mcpTracedHandler as any
    );
    /* eslint-enable @typescript-eslint/no-explicit-any */
  }

  /** The answer to a tool call the caller may not make, or undefined when it may. */
  private refusedToolCall(name: string, args: ToolArgs) {
    const identity = getCurrentIdentity();
    const refusal = refuseTool(name, args, identity);
    if (!refusal) return undefined;
    this.logger.warn('Access refused', { caller: identity?.userId ?? null, tool: name, role: refusal.role ?? null });
    return { content: [{ type: 'text' as const, text: refusal.message }], isError: true };
  }

  /**
   * Tool definitions — shared between REST (registered once) and MCP (registered per session).
   */
  private getToolDefs(): Array<{
    name: string;
    description: string;
    schema: Record<string, unknown>;
    handler: ToolHandler;
    category?: string;
    tags?: string[];
    annotations?: ToolAnnotations;
    outputSchema?: Record<string, unknown>;
  }> {
    return [
      {
        name: VERSION_TOOL_NAME,
        description: VERSION_TOOL_DESCRIPTION,
        schema: VERSION_TOOL_INPUT_SCHEMA,
        handler: async (args: ToolArgs) => {
          const requestId = this.generateRequestId();
          this.logger.info(`Processing ${VERSION_TOOL_NAME} tool request`, {
            requestId,
          });
          return await handleVersionTool(args, this.logger, requestId);
        },
        category: 'System',
        tags: ['version', 'diagnostics', 'status'],
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      {
        name: MANAGE_KNOWLEDGE_TOOL_NAME,
        description: MANAGE_KNOWLEDGE_TOOL_DESCRIPTION,
        schema: MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA,
        handler: async (args: ToolArgs) => {
          const requestId = this.generateRequestId();
          this.logger.info(
            `Processing ${MANAGE_KNOWLEDGE_TOOL_NAME} tool request`,
            { requestId }
          );
          return await handleManageKnowledgeTool(
            args as unknown as ManageKnowledgeInput,
            this.nlpMs,
            this.logger,
            requestId
          );
        },
        category: 'Knowledge',
        tags: ['knowledge', 'documents', 'ingest', 'semantic', 'search'],
        // Supports delete/deleteByUri in addition to ingest/search — not read-only.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      {
        name: KNOWLEDGE_ASK_TOOL_NAME,
        description: KNOWLEDGE_ASK_TOOL_DESCRIPTION,
        schema: KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA,
        handler: async (args: ToolArgs) => {
          const requestId = this.generateRequestId();
          this.logger.info(
            `Processing ${KNOWLEDGE_ASK_TOOL_NAME} tool request`,
            { requestId }
          );
          const result = await handleKnowledgeAskTool(
            args as unknown as KnowledgeAskInput,
            this.nlpMs,
            this.logger,
            requestId
          );
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
        },
        category: 'Knowledge',
        tags: ['knowledge', 'ask', 'question-answering', 'synthesis', 'search'],
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        outputSchema: KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA,
      },
      {
        name: DISPATCH_INTENT_TOOL_NAME,
        description: DISPATCH_INTENT_TOOL_DESCRIPTION,
        schema: DISPATCH_INTENT_TOOL_INPUT_SCHEMA,
        handler: async (args: ToolArgs) => {
          const requestId = this.generateRequestId();
          this.logger.info(`Processing ${DISPATCH_INTENT_TOOL_NAME} tool request`, {
            requestId,
          });
          const result = await handleDispatchIntentTool(
            this.nlpMs,
            this.logger,
            args as unknown as DispatchIntentInput
          );
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
        },
        category: 'Intent',
        tags: ['dispatch', 'intent', 'resolution', 'write', 'm3'],
        // Executes writes against IC-MS/ID-MS (create/conditional
        // operations) when not in dry-run mode — never treat as read-only.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        outputSchema: DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA,
      },
      {
        name: RESOLVE_INTENT_TOOL_NAME,
        description: RESOLVE_INTENT_TOOL_DESCRIPTION,
        schema: RESOLVE_INTENT_TOOL_INPUT_SCHEMA,
        handler: async (args: ToolArgs) => {
          const requestId = this.generateRequestId();
          this.logger.info(
            `Processing ${RESOLVE_INTENT_TOOL_NAME} tool request`,
            { requestId }
          );
          return await handleResolveIntentTool(
            args as unknown as ResolveIntentInput,
            this.nlpMs,
            this.logger,
            requestId
          );
        },
        category: 'Intent',
        tags: ['intent', 'resolution', 'nlp', 'api'],
        // Pure resolution — never dispatches or mutates state, only
        // returns structured data plus a confirmation token for a
        // subsequent, separate dispatchIntent call.
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        // handleResolveIntentTool already returns structuredContent
        // internally (see wrapMcpResponse in intent-resolution.ts) — no
        // handler change needed here, unlike askQueries/dispatchIntent.
        outputSchema: RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA,
      },
    ];
  }

  /**
   * Register tools with the shared REST registry (called once at startup).
   */
  private registerRestTools(): void {
    for (const def of this.getToolDefs()) {
      this.registerRestTool(
        def.name,
        def.description,
        def.schema,
        def.handler,
        def.category,
        def.tags
      );
    }
    const pluginToolCount =
      this.pluginManager?.getDiscoveredTools().length || 0;
    this.logger.info('Registered tools with REST registry', {
      totalRegistered: this.getToolDefs().length,
      pluginToolsAvailableInternally: pluginToolCount,
    });
  }

  /**
   * Create a new McpServer instance with all tools and prompts registered.
   * Each MCP client session gets its own server instance (SDK limitation:
   * Protocol only supports one transport per server).
   *
   * If anything after the allocation throws (collecting the definitions, registering a tool), the server never reaches the
   * caller, which keeps its handle only once this returns, so neither `serveWithoutSession` nor the `initialize` path could
   * close it (GitHub #406, code review CR-002). It is closed here, once, on that path only; a failing `close()` is logged
   * and never replaces the error that is rethrown. A build that succeeds returns the server open, as before.
   */
  private async createSessionServer(
    session: McpSession
  ): Promise<McpServer> {
    const server = this.newSdkServer();

    try {
      // Track client info per session
      server.server.oninitialized = () => {
        const clientVersion = server.server.getClientVersion();
        if (clientVersion) {
          session.clientInfo = {
            name: clientVersion.name,
            version: clientVersion.version,
          };
          getTelemetry().trackClientConnected(session.clientInfo);
          this.logger.info('MCP client connected', {
            client: clientVersion.name,
            version: clientVersion.version,
          });
        }
      };

      // Register all tools on this session server.
      const defs = this.getToolDefs();
      this.registerToolDefs(server, session, defs);
      // `tools/list` is answered from the one answer built for this tool set, not converted from the schemas again.
      const toolSet = toolSetKey(defs);
      answerToolsListFrom(server, () => this.toolsListCache.get(toolSet, () => this.buildToolsListAnswer(defs)));

      return server;
    } catch (error) {
      try {
        await server.close();
      } catch (closeError) {
        logUnexpectedError(this.logger, 'MCP session server: closing a server whose construction failed also failed', closeError);
      }
      throw error;
    }
  }

  private newSdkServer(): McpServer {
    return new McpServer(
      { name: this.config.name, version: this.config.version },
      { capabilities: { tools: {} } }
    );
  }

  private registerToolDefs(
    server: McpServer,
    session: McpSession,
    defs: ToolDefs
  ): void {
    for (const def of defs) {
      this.registerMcpTool(
        server,
        session,
        def.name,
        def.description,
        def.schema,
        def.handler,
        def.annotations,
        def.outputSchema
      );
    }
  }

  /**
   * What the SDK answers to `tools/list` for these tools, taken from a server that exists only for this (GitHub #435). Its
   * handlers never run: `tools/list` calls none, so it has no session.
   */
  private async buildToolsListAnswer(defs: ToolDefs): Promise<ListToolsResult> {
    const reference = this.newSdkServer();
    this.registerToolDefs(reference, { lastActivity: Date.now() } as McpSession, defs);
    return listToolsFromSdk(reference);
  }

  private configureHostProvider(): void {
    const aiProvider = this.nlpMs.ai as { getProviderType?: () => string };
    this.logger.info('Using configured AI Provider', {
      type: aiProvider.getProviderType
        ? aiProvider.getProviderType()
        : 'unknown',
    });
  }

  /**
   * Reap sessions that have been inactive for longer than SESSION_TTL_MS.
   */
  private reapStaleSessions(): void {
    const now = Date.now();
    for (const [sid, session] of this.sessions) {
      // A session that never received a request after `initialize` is reaped sooner (design D4).
      const ttl = session.used ? SESSION_TTL_MS : UNUSED_SESSION_TTL_MS;
      if (now - session.lastActivity > ttl) {
        this.sessions.delete(sid);
        this.logger.info('Reaping inactive session', {
          sessionRef: shortSessionRef(sid),
          used: session.used,
          heldSessions: this.sessions.size,
        });
        session.server.close().catch(() => {});
      }
    }
  }

  /**
   * Serve a POST that carries an `Mcp-Session-Id` this process does not hold, with a server and a transport that live for
   * this request only (GitHub #406, OpenSpec change lift-single-replica-guard, design D2 (d)).
   *
   * Why this works. The server advertises only `tools` and sends nothing unprompted, and identity is per request (bearer
   * authentication ran before this and the caller runs inside `requestContext.run`), so a session holds nothing a request
   * needs: only `clientInfo` (span attribute `mcp.client`, `trackClientConnected`) and `lastActivity`. The SDK serves
   * `notifications/initialized`, `ping`, `tools/list`, `tools/call` and a batch of them without an `initialize`, and answers a
   * POST of only notifications or responses with 202. A stateless transport (`sessionIdGenerator: undefined`) puts no
   * `Mcp-Session-Id` on the response, so the client keeps the id the replica that created the session issued. The SDK
   * refuses to reuse a stateless transport or to connect a server twice, so both are built fresh for each request.
   *
   * What it loses, on purpose:
   * - No `clientInfo`: the throwaway session has none, so the span has no `mcp.client` and `trackClientConnected` does not
   *   fire for a request served here (design D4, a known limitation).
   * - Cancellation: the abort controller of a request lives on the `Protocol` that received it, so a
   *   `notifications/cancelled` that reaches another server finds nothing and has no effect. That loses nothing a client has:
   *   the tool wrapper in `registerMcpTool` never passes the SDK's signal to tool work, so a cancel does not stop a tool on
   *   the replica that holds the session either. Keep it that way here; if tool work is ever made cancellable, a cancel
   *   across servers needs routing or shared correlation, and that change owns it.
   * - The specification's 404 for a terminated session: a process cannot tell an id it terminated (a DELETE, or the idle
   *   reaper) from one that lives on another replica, and it keeps no tombstones, so with the fallback on it serves both
   *   (design D2, "Accepted deviation"). A session holds no state or permission that outlives a request, and authentication
   *   is per request, so nothing is granted by it.
   * - The owning replica's `lastActivity` is not refreshed, so it reaps a session that is active only through other
   *   replicas after the idle hour, and later requests are then served here too (design D2, "Owner reaping").
   *
   * Cleanup (security review CR-003). One idempotent close, registered before the first `await` so a client that disconnects
   * early still triggers it, runs from the response's `close` event and from a `finally` over build, connect and handle. Each
   * resource is closed exactly once, whichever runs first and however often they run, and a failure of `close()` is logged
   * and swallowed: it must not become an unhandled rejection or skip the other resource. A close that fires while a resource
   * is still being built or connected cannot find it, so after each `await` the code checks whether the close has fired and,
   * if so, returns and lets the `finally` close what exists by then. `stop()` waits for the closes under way.
   */
  private async serveWithoutSession(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const requestId = this.generateRequestId();
    // Debug, not info: with N replicas and no affinity most follow-ups take this path, so an info line per request would be
    // the loudest line the server writes (design D2, "Logging"). The start line says the fallback is on.
    // No session id, not even a prefix (code review CR-001): the header is caller-supplied, so any slice of it is the
    // caller's own text, and a value of the slice's length or less is logged whole. The function is not given the id at all,
    // so no line below can carry it. Nor the token or the body.
    this.logger.debug('MCP stateless fallback: serving a follow-up for a session this process does not hold', { requestId });

    const held: { server?: McpServer; transport?: StreamableHTTPServerTransport } = {};
    const closing: { server?: Promise<void>; transport?: Promise<void> } = {};
    let closeFired = false;

    const closeResource = (kind: 'server' | 'transport'): Promise<void> => {
      const existing = closing[kind];
      if (existing) return existing;
      const closed = (async () => {
        try {
          await held[kind]!.close();
        } catch (error) {
          logUnexpectedError(this.logger, `MCP stateless fallback: closing the per-request ${kind} failed`, error, { requestId });
        }
      })();
      closing[kind] = closed;
      this.trackFallbackClose(closed);
      return closed;
    };
    // The transport first: closing it ends the server's hold on it, so closing the server afterwards closes it no second time.
    const closeAllocated = async (): Promise<void> => {
      if (held.transport) await closeResource('transport');
      if (held.server) await closeResource('server');
    };

    // Registered before the first await. A response that is already closed (the client left while the body was read) never
    // emits it again, so that is checked here too.
    const onResponseClose = (): void => {
      closeFired = true;
      this.trackFallbackClose(closeAllocated());
    };
    res.once('close', onResponseClose);
    if (res.destroyed || res.socket?.destroyed === true) closeFired = true;

    try {
      if (closeFired) return;
      // A throwaway session: no clientInfo, and never stored, so nothing here is reaped, listed or reused.
      const session = { lastActivity: Date.now() } as McpSession;
      held.server = await this.createSessionServer(session);
      if (closeFired) return;
      held.transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
      await held.server.connect(held.transport);
      if (closeFired) return;
      await held.transport.handleRequest(req, res, body);
    } finally {
      res.off('close', onResponseClose);
      await closeAllocated();
    }
  }

  /** Remember a close that is under way, until it settles, so `stop()` can wait for it. */
  private trackFallbackClose(closing: Promise<void>): void {
    this.pendingFallbackCloses.add(closing);
    const settled = (): void => {
      this.pendingFallbackCloses.delete(closing);
    };
    closing.then(settled, settled);
  }

  /**
   * Take a slot for an `initialize` (design D3): undefined when this process holds, or is about to hold, as many sessions as
   * the cap allows. The slot counts against the cap until `release` runs, which is idempotent: when the session is stored, or
   * when the request ends without storing one.
   */
  private reserveSessionSlot(): { release(): void } | undefined {
    if (this.sessions.size + this.pendingInitializations >= this.maxSessions) return undefined;
    this.pendingInitializations += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.pendingInitializations -= 1;
      },
    };
  }

  /**
   * Undo an `initialize` whose `server.connect` or first `transport.handleRequest` threw (GitHub #468). The SDK does not
   * clean up for us: its transport turns most failures into a 400 reply and returns, and what does reach the handler's
   * catch leaves the server, the transport and, once `onsessioninitialized` ran, the map entry in place.
   *
   * The session leaves the map first and synchronously, so a request that arrives while a close is under way finds nothing.
   * `server.close()` closes the transport it is attached to; a server that never attached (`connect` threw first) leaves the
   * transport to us, so each of the two is closed once. A close that throws is logged and never replaces the error the
   * caller rethrows, and the other close still runs. The cap slot is not touched here: the caller's `finally` releases it.
   */
  private async discardFailedInitialize(session: McpSession, server: McpServer, transport: StreamableHTTPServerTransport): Promise<void> {
    try {
      const sid = transport.sessionId;
      if (sid && this.sessions.get(sid) === session) this.sessions.delete(sid);
    } catch (error) {
      logUnexpectedError(this.logger, 'MCP initialize failed: removing its session from the map failed', error);
    }
    let attached = false;
    try {
      attached = server.server.transport === transport;
    } catch {
      // Unknown: closing the transport a second time below is harmless (its close is idempotent).
    }
    try {
      await server.close();
    } catch (error) {
      logUnexpectedError(this.logger, 'MCP initialize failed: closing its session server also failed', error);
    }
    if (attached) return;
    try {
      await transport.close();
    } catch (error) {
      logUnexpectedError(this.logger, 'MCP initialize failed: closing its transport also failed', error);
    }
  }

  /** Answer an `initialize` the cap refuses: 503, a JSON-RPC error, `Retry-After`; log it at most once a minute (design D3). */
  private refuseInitializeForCap(res: ServerResponse): void {
    this.refusedSinceLastLog += 1;
    const now = Date.now();
    if (now - this.lastRefusalLogAt >= SESSION_LIMIT_LOG_INTERVAL_MS) {
      this.logger.warn(SESSION_LIMIT_LOG_MESSAGE, {
        heldSessions: this.sessions.size,
        maxSessions: this.maxSessions,
        refusedSinceLastLog: this.refusedSinceLastLog,
      });
      this.refusedSinceLastLog = 0;
      this.lastRefusalLogAt = now;
    }
    sendJsonRpcError(res, 503, -32000, `Server busy: this server already holds its limit of ${this.maxSessions} MCP sessions. Retry later.`, {
      'Retry-After': SESSION_LIMIT_RETRY_AFTER_SECONDS,
    });
  }

  private generateRequestId(): string {
    return generateRequestId('mcp');
  }

  /** One line at start that says who may use this server, and, when nobody or anybody may, what to do (GitHub #806). */
  private logAuthMode(): void {
    if (this.callers) {
      this.logger.info('Authentication: named callers (NLP_MS_CALLERS_FILE)', { ...this.callers.summary() });
      if (process.env.NLP_MS_AUTH_DISABLED === 'true') {
        this.logger.warn('NLP_MS_AUTH_DISABLED=true is ignored: a callers file is configured, so a token is required');
      }
      return;
    }
    switch (authMode()) {
      case 'unconfigured':
        this.logger.error(
          'NLP_MS_AUTH_TOKEN is not set: every request that needs authentication is refused with 401. Set NLP_MS_AUTH_TOKEN, or NLP_MS_AUTH_DISABLED=true to run without authentication.'
        );
        return;
      case 'disabled':
        this.logger.warn(
          'AUTHENTICATION IS DISABLED (NLP_MS_AUTH_DISABLED=true): any caller that can reach this port can use every REST route and MCP tool, dispatch included'
        );
        return;
      case 'token':
        this.logger.info('Authentication: bearer token required (NLP_MS_AUTH_TOKEN)');
        if (process.env.NLP_MS_AUTH_DISABLED === 'true') {
          this.logger.warn('NLP_MS_AUTH_DISABLED=true is ignored: NLP_MS_AUTH_TOKEN is set, so the token is required');
        }
    }
  }

  async start(): Promise<void> {
    this.logger.info('Starting MCP Server');
    this.logAuthMode();

    await this.startHttpTransport();

    // Start periodic session cleanup
    this.sessionGcTimer = setInterval(
      () => this.reapStaleSessions(),
      SESSION_GC_INTERVAL_MS
    );
    this.sessionGcTimer.unref(); // Don't prevent process exit

    if (this.callers) this.callersFileTimer = startCallersFileWatch(this.callers, this.logger);

    this.initialized = true;
  }

  private async startHttpTransport(): Promise<void> {
    const port = process.env.PORT
      ? parseInt(process.env.PORT)
      : this.config.port !== undefined
        ? this.config.port
        : 3456;
    const host = process.env.HOST || this.config.host || '0.0.0.0';
    this.logger.info('Using HTTP/SSE transport', { port, host });

    // Issuer URL, still used for the WWW-Authenticate header on 401 responses.
    // NLP_MS_EXTERNAL_URL for production (HTTPS), localhost for dev/test.
    const externalUrl =
      process.env.NLP_MS_EXTERNAL_URL || `http://localhost:${port}`;
    this.issuerUrl = new URL(externalUrl);

    // Create HTTP server. guardRequestHandler is the backstop for anything that escapes the handler's own error
    // handling: unguarded, it would be an unhandled rejection, on which the process exits (issue #365).
    this.httpServer = createServer(
      guardRequestHandler(this.logger, async (req: IncomingMessage, res: ServerResponse) => {
        // Create HTTP SERVER span for distributed tracing. Never throws, whatever the URL and Host hold (issue #365).
        const { span, endSpan } = createHttpServerSpan(req);

        // Execute entire request within the span's context for proper propagation
        await context.with(trace.setSpan(context.active(), span), async () => {
          try {
            // PRD #621: the forwarded token must never appear in logs. Redact
            // credential-bearing headers (HIGH-1) AND scrub credentials from the
            // request URL — a ?repo= value with basic-auth credentials embedded
            // in the host portion, or a credential-bearing query param, would
            // otherwise leak verbatim
            // (CodeRabbit Finding 1). sanitizeRequestUrlForLogging is the shared
            // helper already used by the REST layer.
            this.logger.debug('HTTP request received', {
              method: req.method,
              url: sanitizeRequestUrlForLogging(req.url),
              headers: redactSensitiveHeaders(req.headers),
            });

            // Handle CORS for browser-based clients
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader(
              'Access-Control-Allow-Methods',
              'GET, POST, DELETE, OPTIONS'
            );
            // PRD #621 M2 / Decision 1: includes X-Nlp-Ms-Git-Token, kept in
            // sync with the REST allowlist via cors-headers.ts.
            res.setHeader(
              'Access-Control-Allow-Headers',
              MCP_CORS_ALLOW_HEADERS
            );

            // The path the REST router matches: dot segments (`..`, `%2e%2e`) resolved, query removed. Parsed once,
            // the router's own way, and used for both the authentication exemption and the REST-or-MCP decision
            // below, so neither can disagree with the router about which route a request is for (issue #345 design
            // D7 H1). `undefined` when the URL does not parse: such a request is refused just below.
            const requestPathname = normalizedRequestPathname(req.url);

            // Issue #365: a request-target the router cannot parse (`//`, `//:99999/x`, `http://x:99999/`), or a Host
            // header that is not a valid authority (`x:99999`, `[`, `a:b:c`), gets a controlled 400 before
            // authentication and before any body is read. Nothing further down has to handle either.
            const malformedPart =
              requestPathname === undefined
                ? 'URL'
                : isMalformedHostHeader(req.headers.host)
                  ? 'Host header'
                  : undefined;
            if (malformedPart) {
              // Never the raw request-target, nor the Host value: an absolute-form target can carry user info and a
              // fragment (review finding CR-001). Only the router's normalized path, when the URL parsed, which holds
              // neither authority, query nor fragment (withoutUserInfoPath for user info an ingress made part of it).
              this.logger.warn('Malformed request refused', {
                malformed: malformedPart,
                method: req.method,
                ...(requestPathname !== undefined && { path: withoutUserInfoPath(requestPathname) }),
              });
              sendErrorResponse(
                res,
                400,
                'INVALID_REQUEST',
                malformedPart === 'URL'
                  ? 'Malformed request URL'
                  : 'Malformed Host header'
              );
              endSpan(400);
              return;
            }

            if (req.method === 'OPTIONS') {
              res.writeHead(204);
              res.end();
              endSpan(204);
              return;
            }

            // Health check endpoint (unauthenticated, for Kubernetes probes)
            if (req.url === '/healthz' && req.method === 'GET') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'ok' }));
              endSpan(200);
              return;
            }

            // Check Bearer token authentication, unless it is switched off (NLP_MS_AUTH_DISABLED=true with no token). With
            // neither a token nor the switch, checkBearerAuth refuses every request (GitHub issue #806).
            // Skip authentication for OpenAPI specification endpoint (public documentation).
            // Issue #345 design D7 (audit M1): reads only. POST/PUT bodies are read below before routing, so any other
            // method on these paths must pass the bearer check first, or an unauthenticated caller could make the
            // server buffer a body of up to the cap. Audit H1: only the exact route, matched on the normalized path;
            // a raw prefix match let `/api/v1/openapi/../<route>` reach any GET route without a token.
            const isOpenApiEndpoint = isPublicOpenApiRead(
              req.method,
              requestPathname
            );
            let authIdentity: UserIdentity | undefined;
            if (!isOpenApiEndpoint && (this.callers || authMode() !== 'disabled')) {
              const authResult = checkBearerAuth(req, this.callers);
              if (!authResult.authorized) {
                this.logger.warn('Authentication failed', {
                  message: authResult.message,
                });
                const issuerHref = this.issuerUrl!.href.replace(/\/$/, '');
                const resourceMetadataUrl = `${issuerHref}/.well-known/oauth-protected-resource`;
                sendErrorResponse(
                  res,
                  401,
                  'UNAUTHORIZED',
                  authResult.message || 'Authentication required',
                  undefined,
                  {
                    'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
                  }
                );
                endSpan(401);
                return;
              }
              authIdentity = authResult.identity;
            }

            // Propagate identity to all downstream tool handlers (PRD #380)
            await requestContext.run({ identity: authIdentity }, async () => {
              // Parse request body for methods that carry JSON payloads, under
              // the one body cap (issue #318): every REST route and /mcp, whose
              // transport is handed this parsed body and reads nothing itself.
              let body: unknown = undefined;
              if (req.method === 'POST' || req.method === 'PUT') {
                try {
                  body = await this.parseRequestBody(req, requestBodyLimitBytes());
                } catch (error) {
                  if (error instanceof RequestBodyTooLargeError) {
                    this.logger.warn('Request body too large', {
                      url: sanitizeRequestUrlForLogging(req.url),
                      limit: error.limit,
                    });
                    // Connection: close — Node then closes the socket once the
                    // 413 is written, instead of reading the rest of the body
                    // to keep the connection alive.
                    sendErrorResponse(
                      res,
                      413,
                      'PAYLOAD_TOO_LARGE',
                      error.message,
                      undefined,
                      { Connection: 'close' }
                    );
                    endSpan(413);
                    return;
                  }
                  if (error instanceof SyntaxError) {
                    this.logger.warn('Request body is not valid JSON', {
                      url: sanitizeRequestUrlForLogging(req.url),
                    });
                    sendErrorResponse(
                      res,
                      400,
                      'INVALID_REQUEST',
                      'Request body must be valid JSON'
                    );
                    endSpan(400);
                    return;
                  }
                  throw error;
                }
              }

              // Check if this is a REST API request (on the normalized path, as authentication was decided)
              if (
                requestPathname !== undefined &&
                this.restApiRouter.isApiRequest(requestPathname)
              ) {
                this.logger.debug('Routing to REST API handler', {
                  // PRD #647 M5 (F2): scrub credential-bearing ?repo=/?source=
                  // values before they reach the log (matches the REST handler).
                  url: sanitizeRequestUrlForLogging(req.url),
                });
                // Mark span as REST API request
                span.setAttribute('request.type', 'rest-api');
                try {
                  await this.restApiRouter.handleRequest(req, res, body);
                  endSpan(res.statusCode || 200);
                  return;
                } catch (error) {
                  this.logger.error('REST API request failed', error as Error);
                  if (!res.headersSent) {
                    sendErrorResponse(
                      res,
                      500,
                      'INTERNAL_ERROR',
                      'REST API internal server error'
                    );
                  }
                  endSpan(500);
                  return;
                }
              }

              // Handle MCP protocol requests — route to per-session transport
              span.setAttribute('request.type', 'mcp-protocol');
              // The router's path, as the span's url.path: never the raw request-target, whose query or, in absolute
              // form, user info would go to the tracing backend (issue #368).
              span.updateName('MCP ' + withoutUserInfoPath(requestPathname ?? UNPARSEABLE_URL_PATH));
              try {
                // Determine if this is an initialize request (needs new transport)
                const isInit =
                  req.method === 'POST' &&
                  body != null &&
                  (Array.isArray(body)
                    ? (body as unknown[]).some(m => isInitializeRequest(m))
                    : isInitializeRequest(body));

                if (isInit) {
                  // Past the cap an `initialize` is refused before anything is built for it (design D3). The slot is taken
                  // here, before the first await, so concurrent initializations cannot pass the cap together.
                  const slot = this.reserveSessionSlot();
                  if (!slot) {
                    this.refuseInitializeForCap(res);
                    endSpan(503);
                    return;
                  }
                  try {
                    // Create a new McpServer + transport pair for this client session.
                    // Each session gets its own McpServer instance because the SDK's
                    // Protocol class only supports one transport at a time.
                    const session: McpSession = {
                      lastActivity: Date.now(),
                      used: false,
                      inFlight: new Set(),
                      owner: this.sessionKey && getCurrentCallerId(),
                    } as McpSession;
                    const transport = new StreamableHTTPServerTransport({
                      sessionIdGenerator: () => this.newSessionId(),
                      enableJsonResponse: false,
                      onsessioninitialized: (sid: string) => {
                        this.sessions.set(sid, session);
                        slot.release();
                        // The reference, never the id: a log reader must not be able to act on the session (design D1).
                        this.logger.info('Session initialized', {
                          sessionRef: shortSessionRef(sid),
                          heldSessions: this.sessions.size,
                        });
                      },
                    });
                    const server = await this.createSessionServer(session);
                    session.server = server;
                    session.transport = transport;
                    transport.onclose = () => {
                      const sid = transport.sessionId;
                      // Only this session's own entry: a transport that carries the id of another live session must not
                      // remove it (GitHub #468, review CR-002).
                      if (sid && this.sessions.get(sid) === session) this.sessions.delete(sid);
                      this.logger.info('Session closed', {
                        ...(sid && { sessionRef: shortSessionRef(sid) }),
                        heldSessions: this.sessions.size,
                      });
                    };
                    try {
                      await server.connect(transport);
                      await transport.handleRequest(req, res, body);
                    } catch (error) {
                      // Nothing else closes this pair: the client never learnt a session id, or learnt it from a reply
                      // that did not complete (GitHub #468). The cleanup never throws, so the 500 below stays the answer.
                      await this.discardFailedInitialize(session, server, transport);
                      throw error;
                    }
                    endSpan(res.statusCode || 200);
                  } finally {
                    slot.release();
                  }
                } else {
                  // Route to existing session by Mcp-Session-Id header
                  const sessionId = req.headers['mcp-session-id'] as
                    | string
                    | undefined;
                  const held = sessionId
                    ? this.sessions.get(sessionId)
                    : undefined;
                  // Another caller's session is answered as an id this process does not hold with the fallback off, and
                  // nothing of it is touched: no request id is claimed, and it is not activity (design D8).
                  const foreign = held !== undefined && this.isAnotherCallers(held, sessionId!);
                  const session = foreign ? undefined : held;
                  if (!session) {
                    // The Streamable HTTP client transport may probe the
                    // endpoint with a standalone GET SSE request before it
                    // has a session. Returning 405 tells the SDK to fall
                    // back to POST-only mode; returning 404 for a GET is
                    // treated as a fatal transport error. Sessionless
                    // non-GET requests still get 404 as before.
                    if (req.method === 'GET') {
                      res.writeHead(405);
                      res.end();
                      endSpan(405);
                      return;
                    }
                    // GitHub #406, design D2: with more than one replica, a session id this process does not hold is
                    // most likely held by another replica, so with the fallback on a POST is served and a DELETE is
                    // refused with 405. A POST with no session id still falls through to the 404 below, and with the
                    // fallback off everything does, exactly as before.
                    if (this.statelessFallback && sessionId && !foreign) {
                      if (req.method === 'POST' && this.mayServeUnheld(sessionId)) {
                        await this.serveWithoutSession(req, res, body);
                        endSpan(res.statusCode || 200);
                        return;
                      }
                      if (req.method === 'DELETE') {
                        // A stateless DELETE would answer 200 and end nothing, because the real session lives on the
                        // replica that issued it. The specification lets a server answer a DELETE with 405, and the
                        // SDK client accepts that, so the session is simply not ended early: its holder reaps it.
                        res.writeHead(405);
                        res.end();
                        endSpan(405);
                        return;
                      }
                    }
                    sendErrorResponse(
                      res,
                      404,
                      'SESSION_NOT_FOUND',
                      'Session not found'
                    );
                    endSpan(404);
                    return;
                  }
                  if (req.method === 'POST') {
                    // A request id already in flight on this session is refused before the transport sees it: the SDK
                    // keeps one stream per id and would give the owner's answer to this caller (design D2). Not counted
                    // as activity, so a refused duplicate does not keep a session alive.
                    const claim = claimRequestIds(session.inFlight, body);
                    if (!claim.ok) {
                      // The reason and the session reference, never the id: it is caller text of any length.
                      this.logger.warn(REQUEST_ID_REFUSED_LOG_MESSAGE, {
                        sessionRef: shortSessionRef(sessionId!),
                        reason: claim.reason,
                        ...(claim.reason === 'duplicate' && { duplicates: claim.duplicates }),
                      });
                      const refusal = requestIdRefusal(claim);
                      sendJsonRpcError(res, refusal.status, refusal.code, refusal.message);
                      endSpan(refusal.status);
                      return;
                    }
                    // The ids are in flight until this POST's response has been written to its end ('finish'). A connection
                    // that closes without it (the client dropped, or cancelled the call, which is never answered) does NOT
                    // free them: the tool call keeps running and the SDK keeps the id's link to a response stream until
                    // the call answers or the session ends, so a reuse accepted now would be given the owner's result
                    // (review CR-001, design D2). The set is dropped with the session.
                    res.once('finish', claim.release);
                  }
                  session.used = true;
                  session.lastActivity = Date.now();
                  await session.transport.handleRequest(req, res, body);
                  endSpan(res.statusCode || 200);
                }
              } catch (error) {
                this.logger.error(
                  'Error handling MCP HTTP request',
                  error as Error
                );
                if (!res.headersSent) {
                  sendErrorResponse(
                    res,
                    500,
                    'INTERNAL_ERROR',
                    'MCP internal server error'
                  );
                }
                endSpan(500);
              }
            }); // Close requestContext.run()
          } catch (error) {
            // Handle any unexpected errors in span creation or request handling
            this.logger.error(
              'Unexpected error in HTTP request handler',
              error as Error
            );
            span.recordException(error as Error);
            endSpan(500);

            if (!res.headersSent) {
              sendErrorResponse(
                res,
                500,
                'INTERNAL_ERROR',
                'Internal server error'
              );
            }
          }
        }); // Close context.with()
      })
    );

    // Start listening
    await new Promise<void>((resolve, reject) => {
      this.httpServer!.listen(port, host, () => {
        this.logger.info(`HTTP server listening on ${host}:${port}`);
        resolve();
      }).on('error', reject);
    });
  }

  /**
   * Buffer the request body, decode it as UTF-8 over all of its bytes (so a
   * character split between chunks is read whole, issue #344), and JSON-parse
   * it.
   *
   * When `maxBytes` is supplied, the body is rejected with
   * RequestBodyTooLargeError as soon as the declared Content-Length OR the
   * accumulated bytes exceed the ceiling — so an authenticated multi-GB POST
   * can't buffer unbounded and OOM the shared process. The HTTP handler passes
   * requestBodyLimitBytes() for every POST and PUT (issue #318).
   */
  private async parseRequestBody(
    req: IncomingMessage,
    maxBytes?: number
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // Reject up front on a declared Content-Length over the cap, so we never
      // start buffering a body we already know is too large.
      if (maxBytes !== undefined) {
        const declaredLen = parseInt(
          (req.headers['content-length'] as string | undefined) || '0',
          10
        );
        if (!Number.isNaN(declaredLen) && declaredLen > maxBytes) {
          reject(new RequestBodyTooLargeError(maxBytes));
          return;
        }
      }

      // One decoder over the whole body: a multi-byte UTF-8 character whose
      // bytes two chunks split between them is held back until it is whole.
      // Decoding each chunk on its own turned it into U+FFFD (issue #344).
      const decoder = new StringDecoder('utf8');
      let body = '';
      let received = 0;
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        // Defense-in-depth: enforce the cap against actual bytes in case the
        // Content-Length header is absent or lies.
        if (maxBytes !== undefined) {
          received += chunk.length;
          if (received > maxBytes) {
            // Stop reading and drop what was buffered, but leave the socket
            // open: the handler still has to write the 413 on it, and closes
            // the connection after that (Connection: close). Destroying the
            // request here would reset the connection before the client sees
            // any status (issue #318).
            aborted = true;
            body = '';
            req.pause();
            reject(new RequestBodyTooLargeError(maxBytes));
            return;
          }
        }
        body += decoder.write(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        // Bytes of a character the body ends before completing become U+FFFD,
        // as a whole-body decode makes them.
        body += decoder.end();
        try {
          resolve(body ? JSON.parse(body) : undefined);
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    // Stop session GC timer
    if (this.sessionGcTimer) {
      clearInterval(this.sessionGcTimer);
      this.sessionGcTimer = undefined;
    }
    if (this.callersFileTimer) {
      clearInterval(this.callersFileTimer);
      this.callersFileTimer = undefined;
    }

    // Close all session servers and transports
    for (const [sid, session] of this.sessions) {
      try {
        await session.server.close();
      } catch {
        /* ignore */
      }
      this.sessions.delete(sid);
    }

    // Stop HTTP server if running
    if (this.httpServer) {
      await new Promise<void>(resolve => {
        this.httpServer!.close(() => {
          this.logger.info('HTTP server stopped');
          resolve();
        });
      });
    }

    // Wait for the closes of per-request fallback servers that are under way (design D2, "Cleanup"). After the HTTP server
    // has stopped, so a request that was still being served has ended and started its own close. They never reject.
    while (this.pendingFallbackCloses.size > 0) {
      await Promise.allSettled([...this.pendingFallbackCloses]);
    }

    this.initialized = false;
  }

  isReady(): boolean {
    return this.initialized;
  }
}
