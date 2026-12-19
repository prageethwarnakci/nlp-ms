/**
 * REST API Router for MCP Tools
 *
 * Provides HTTP REST endpoints for all registered MCP tools.
 * Handles routing, validation, execution, and response formatting.
 */

import { IncomingMessage, ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { RestToolRegistry, ToolInfo } from './rest-registry';
import { OpenApiGenerator } from './openapi-generator';
import { RestRouteRegistry, RouteMatch } from './rest-route-registry';
import { OPENAPI_DOCUMENT_PATH, registerAllRoutes } from './routes';
import { Logger } from '../core/error-handling';
import { logUnexpectedError, unexpectedErrorMessage } from '../core/unexpected-error';
import { generateRequestId } from '../core/request-id';
import { parseBooleanEnv, parseUnitIntervalEnv } from '../core/env-parse';
import { checkKnowledgeIngestRequest } from './request-limits';
import { boundedUri, ingestRefusalLogFields, ingestRefusalLogMessage } from '../core/knowledge-ingestion-limits';
import { UNPARSEABLE_URL_PATH, withoutUserInfoPath } from '../core/request-target';
import { NlpMs } from '../core/index';
import { REST_CORS_ALLOW_HEADERS } from './cors-headers';
import { refuseRoute } from './authorization';
import { getCurrentCallerId, getCurrentIdentity } from './request-context';
import { PluginManager } from '../core/plugin-manager';
import { invokePluginTool, isPluginInitialized } from '../core/plugin-registry';
import {
  validateSourceId,
  buildKnowledgeReingestResponse,
  evaluateExactUriMatch,
  unchangedIngestFields,
  evaluateContentSimilarity,
} from '../core/knowledge-ingestion';
import { classifyIngestFailure } from '../core/knowledge-ingest-conflict';
import { listKnowledgeBaseDocuments } from '../tools/manage-knowledge';
import { handleKnowledgeAskTool, type KnowledgeAskInput } from '../tools/knowledge-ask';
import { getAuditPool } from '../db/pool';
import { queryResolutions, queryDispatches, getResolutionWithDispatches } from '../db/audit-query-service';
import { getCachedResponse, setCachedResponse, buildCacheKey } from '../cache/audit-cache';

/**
 * F3: req.url is logged on every request, before any route-specific
 * validation runs. The PRD #581/#647 features that originally motivated this
 * (a `?repo=`/`?source=` multi-source override, scrubbed with dedicated deep
 * URL-credential helpers) are gone — no currently-registered route declares
 * either param. But the underlying risk isn't tied to those specific names:
 * any query string is caller-supplied and logged verbatim regardless of
 * which route it's aimed at, so a stray credential in an unrecognized param
 * (e.g. a copy-pasted `?token=...` or a host value with user info in front
 * of it) would still reach the log. Rather than re-maintain an allowlist of "known-sensitive"
 * param names that a newly added param could silently miss, redact the
 * entire query string unconditionally. None of today's routes' query params
 * (`q`, `query`, `limit`, `uri`, `force`) need to survive into this log line
 * to be useful. A malformed query string can't make it throw. For an
 * origin-form target (the usual `/path?query`), the path and any hash
 * fragment are preserved, so the log still tells you which endpoint was hit.
 *
 * Issue #368: Node hands the handler the request-target as the client sent
 * it, and accepts any scheme followed by `://`. An absolute-form target
 * (a scheme, then an authority that carries user info before the host)
 * keeps its authority, user info included, and the router's parse also reads
 * user info from a scheme-relative target (a leading `//` before such an
 * authority) and from one that opens with `/` and a backslash. So only an
 * origin-form target (one `/` followed by neither `/` nor `\`) that the
 * router's parse reads with no user info is logged as above. Any other
 * target is logged as the pathname the router matches (parseRequestUrl),
 * followed by the query placeholder when it had a query: no scheme, host,
 * user info or fragment. A target that does not parse is logged as
 * UNPARSEABLE_URL_PATH, since its user info cannot be told apart from the
 * rest of it (a `/` in the password ends the authority early). So is a text that
 * would hold a literal `@` (withoutUserInfoPath, GitHub #608). Never throws.
 */
export const REDACTED_QUERY_PLACEHOLDER = '?<redacted>';

/**
 * One `/`, followed by neither `/` nor `\`: no authority in the text. The parse is still checked for user info, in case
 * the parser reads the text differently (it drops tabs and newlines, which Node refuses in a request-target today).
 */
const ORIGIN_FORM = /^\/(?![/\\])/;

/** A `?` before any `#`: the target has a query, possibly empty. */
const HAS_QUERY = /^[^#]*\?/;

export function sanitizeRequestUrlForLogging(
  url: string | undefined
): string | undefined {
  if (!url) return url;
  let parsed: URL;
  try {
    parsed = parseRequestUrl(url);
  } catch {
    return UNPARSEABLE_URL_PATH;
  }
  if (ORIGIN_FORM.test(url) && !parsed.username && !parsed.password) {
    return withoutUserInfoPath(redactQueryString(url));
  }
  const path = withoutUserInfoPath(parsed.pathname);
  if (path === UNPARSEABLE_URL_PATH || !HAS_QUERY.test(url)) return path;
  return path + REDACTED_QUERY_PLACEHOLDER;
}

/** `url` with its query string, if any, replaced by the placeholder; the path and any fragment are kept. */
function redactQueryString(url: string): string {
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) return url;
  const hashIndex = url.indexOf('#', queryIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  return url.slice(0, queryIndex) + REDACTED_QUERY_PLACEHOLDER + hash;
}

export { OPENAPI_DOCUMENT_PATH };

/**
 * The request's URL as the router reads it. The router matches routes against this URL's `pathname`: dot segments,
 * `..` and `.` and their percent-encoded forms (`%2e%2e`, `.%2e`, any case), are resolved, and the query and fragment
 * are removed.
 *
 * Anything else that decides by path which route a request is for (the authentication exemption, whether the request
 * goes to the router at all) must use this same parse, or it can disagree with the router about the route (issue #345
 * design D7 H1).
 *
 * Throws on a request-target that has no URL form, such as a scheme-relative `//` with an empty or invalid host.
 */
export function parseRequestUrl(rawUrl: string | undefined): URL {
  return new URL(rawUrl || '/', 'http://localhost');
}

/** The pathname the router matches for `rawUrl` (see parseRequestUrl), or `undefined` when the URL does not parse. */
export function normalizedRequestPathname(rawUrl: string | undefined): string | undefined {
  try {
    return parseRequestUrl(rawUrl).pathname;
  } catch {
    return undefined;
  }
}

/**
 * Whether a request is a read of the OpenAPI document, the one request that needs no authentication (issue #345 design
 * D7): a `GET` or `HEAD` whose normalized pathname (normalizedRequestPathname) is exactly the document's route. A path
 * that only starts with the route, a sub-path, a trailing slash, and an unparseable URL (`undefined`) are not.
 */
export function isPublicOpenApiRead(
  method: string | undefined,
  normalizedPathname: string | undefined
): boolean {
  return (
    (method === 'GET' || method === 'HEAD') &&
    normalizedPathname === OPENAPI_DOCUMENT_PATH
  );
}

/**
 * HTTP status codes for REST responses
 */
export enum HttpStatus {
  OK = 200,
  ACCEPTED = 202,
  BAD_REQUEST = 400,
  FORBIDDEN = 403,
  NOT_FOUND = 404,
  METHOD_NOT_ALLOWED = 405,
  CONFLICT = 409,
  INTERNAL_SERVER_ERROR = 500,
  BAD_GATEWAY = 502,
  SERVICE_UNAVAILABLE = 503,
}

/**
 * Standard REST API response format
 */
export interface RestApiResponse {
  success: boolean;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta?: {
    timestamp: string;
    requestId?: string;
    version: string;
  };
}

/**
 * Tool execution response format
 */
export interface ToolExecutionResponse extends RestApiResponse {
  data?: {
    result: unknown;
    tool: string;
    executionTime?: number;
  };
}

/**
 * Tool discovery response format
 */
export interface ToolDiscoveryResponse extends RestApiResponse {
  data?: {
    tools: ToolInfo[];
    total: number;
    categories?: string[];
    tags?: string[];
  };
}

/**
 * Visualization types supported by the API
 * PRD #320: Added 'diff' type for before/after comparisons
 * PRD #328: Added 'bar-chart' type for metrics visualization
 */
export type VisualizationType =
  | 'mermaid'
  | 'cards'
  | 'code'
  | 'table'
  | 'diff'
  | 'bar-chart';

/**
 * Diff visualization content (PRD #320)
 */
export interface DiffVisualizationContent {
  before: { language: string; code: string };
  after: { language: string; code: string };
}

/**
 * Bar chart data item (PRD #328)
 */
export interface BarChartDataItem {
  label: string; // e.g., "node-1", "kube-system"
  value: number; // e.g., 8.5
  max?: number; // e.g., 10 (for percentage calculation)
  status?: 'error' | 'warning' | 'ok'; // for color-coding
}

/**
 * Bar chart visualization content (PRD #328)
 */
export interface BarChartVisualizationContent {
  data: BarChartDataItem[];
  unit?: string; // e.g., "Gi", "cores", "%"
  orientation?: 'horizontal' | 'vertical'; // default: horizontal
}

/**
 * Individual visualization item
 */
export interface Visualization {
  id: string;
  label: string;
  type: VisualizationType;
  content:
    | string // mermaid
    | { language: string; code: string } // code
    | { headers: string[]; rows: string[][] } // table
    | Array<{
        id: string;
        title: string;
        description?: string;
        tags?: string[];
      }> // cards
    | DiffVisualizationContent // diff
    | BarChartVisualizationContent; // bar-chart
}

/**
 * Visualization endpoint response format
 * PRD #320: Added toolsUsed for test validation of mermaid validation
 */
export interface VisualizationResponse {
  title: string;
  visualizations: Visualization[];
  insights: string[];
  toolsUsed?: string[]; // Tools called during visualization generation
}

/**
 * REST API router configuration
 */
export interface RestApiConfig {
  basePath: string;
  version: string;
  enableCors: boolean;
  requestTimeout: number;
  /** Set when the server has named callers: each route is then checked against the authorisation table (authorization.ts). */
  perCallerAccess?: boolean;
}

/** What a refused proxy write answers (GitHub issue #805). */
const PROXY_WRITES_DISABLED_MESSAGE =
  'Writes through the /intentManagement/v5 proxy are disabled. Use POST /api/v1/nlp/dispatches, or ask the operator to ' +
  'enable them with the chart value intent.dispatch.allowProxyWrites (server setting IMS_PROXY_WRITES_ENABLED).';

/**
 * The method a proxy route sends to IC-MS or ID-MS, read by the role check and the proxy alike.
 *
 * Only PATCH is allowed via the override header — it's the one method the route table doesn't register natively (see
 * routes/index.ts), so clients send it as POST + this header. Every other method (GET/PUT/POST/DELETE) already has its own
 * registered route reaching the same handler, so honoring an arbitrary override value here would let a client hit e.g. the
 * POST route and have it silently proxied upstream as DELETE — bypassing whatever method-specific handling the caller's own
 * route choice implied, for no functional benefit (cross-agent review CR-006, 2026-07-28).
 */
function proxyUpstreamMethod(req: IncomingMessage): string {
  const requestedOverride = (req.headers['x-http-method-override'] as string | undefined)?.toUpperCase();
  return (requestedOverride === 'PATCH' ? requestedOverride : req.method || 'GET').toUpperCase();
}

/**
 * REST API Router for MCP tools
 */
/**
 * A tool run through the REST API that did not finish within `requestTimeout`. Its message is the router's own, not an
 * exception's text, so it is the one failure of a tool run that keeps its message (GitHub issue #375).
 */
class ToolExecutionTimeoutError extends Error {
  constructor() {
    super('Request timeout exceeded');
    this.name = 'ToolExecutionTimeoutError';
  }
}

export class RestApiRouter {
  private registry: RestToolRegistry;
  private routeRegistry: RestRouteRegistry;
  private logger: Logger;
  private nlpMs: NlpMs;
  private config: RestApiConfig;
  private openApiGenerator: OpenApiGenerator;
  private pluginManager?: PluginManager;

  constructor(
    registry: RestToolRegistry,
    nlpMs: NlpMs,
    logger: Logger,
    pluginManager?: PluginManager,
    config: Partial<RestApiConfig> = {}
  ) {
    this.registry = registry;
    this.nlpMs = nlpMs;
    this.logger = logger;
    this.pluginManager = pluginManager;
    this.config = {
      basePath: '/api',
      version: 'v1',
      enableCors: true,
      requestTimeout: 1800000, // 30 minutes for long-running operations (capability scan with slower AI providers)
      ...config,
    };

    // Initialize route registry and register all routes (PRD #354)
    this.routeRegistry = new RestRouteRegistry(logger);
    registerAllRoutes(this.routeRegistry);
    this.logger.info('REST route registry initialized', {
      routeCount: this.routeRegistry.getRouteCount(),
      tags: this.routeRegistry.getTags(),
    });

    // Initialize OpenAPI generator with route registry (PRD #354)
    this.openApiGenerator = new OpenApiGenerator(
      registry,
      logger,
      {
        basePath: this.config.basePath,
        apiVersion: this.config.version,
      },
      this.routeRegistry
    );
  }

  /**
   * Handle incoming HTTP requests for REST API
   *
   * PRD #354: Uses route registry for matching, dispatches to handlers based on route path.
   */
  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    body?: unknown
  ): Promise<void> {
    const requestId = this.generateRequestId();
    const startTime = Date.now();

    try {
      this.logger.debug('REST API request received', {
        requestId,
        method: req.method,
        // Any query param on any endpoint could carry credentials before
        // route validation runs -- sanitizeRequestUrlForLogging redacts the
        // whole query string unconditionally, not just a specific known
        // param name (cross-agent review CR-001, 2026-07-28; see its own
        // doc comment in rest-api.ts for the full history).
        url: sanitizeRequestUrlForLogging(req.url),
        hasBody: !!body,
      });

      // Handle CORS preflight
      if (this.config.enableCors) {
        this.setCorsHeaders(res);
        if (req.method === 'OPTIONS') {
          res.writeHead(HttpStatus.OK);
          res.end();
          return;
        }
      }

      // Parse URL (the one parse mcp.ts also uses to decide authentication and routing; issue #345 D7 H1)
      const url = parseRequestUrl(req.url);
      const method = req.method || 'GET';

      // PRD #354: Try route registry first
      const routeMatch = this.routeRegistry.findRoute(method, url.pathname);

      if (routeMatch) {
        this.logger.debug('Route matched via registry', {
          requestId,
          path: routeMatch.route.path,
          method: routeMatch.route.method,
          params: routeMatch.params,
        });

        // Dispatch to handler based on route path
        await this.dispatchRoute(
          req,
          res,
          requestId,
          routeMatch,
          url.searchParams,
          body,
          startTime
        );
        return;
      }

      // Check if path matches but method is wrong (HTTP 405 per RFC 7231)
      const allowedMethods = this.routeRegistry.findAllowedMethods(
        url.pathname
      );
      if (allowedMethods.length > 0) {
        res.setHeader('Allow', allowedMethods.join(', '));
        const methodList = allowedMethods.join(', ');
        const message =
          allowedMethods.length === 1
            ? `Only ${methodList} method allowed`
            : `Only ${methodList} methods allowed`;
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.METHOD_NOT_ALLOWED,
          'METHOD_NOT_ALLOWED',
          message
        );
        return;
      }

      // No match found
      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'API endpoint not found'
      );
    } catch (error) {
      this.logger.error(
        'REST API request failed',
        error instanceof Error ? error : new Error(String(error)),
        {
          requestId,
          errorMessage: error instanceof Error ? error.message : String(error),
        }
      );

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'INTERNAL_ERROR',
        'An internal server error occurred'
      );
    }
  }

  /**
   * Dispatch request to appropriate handler based on matched route
   * PRD #354: Central dispatch using handler map for registry-matched routes.
   */
  private async dispatchRoute(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    routeMatch: RouteMatch,
    searchParams: URLSearchParams,
    body: unknown,
    startTime: number
  ): Promise<void> {
    const { route, params } = routeMatch;
    const routeKey = `${route.method}:${route.path}`;

    // A proxy route is authorised by the method it sends upstream, not only by the one it was asked with (GitHub issue #405).
    const upstreamMethod = route.path.startsWith('/intentManagement/') ? proxyUpstreamMethod(req) : undefined;
    if (this.config.perCallerAccess && (await this.refusedByRole(res, requestId, routeKey, upstreamMethod))) return;

    // The two upstreams of the proxy.
    const toIcMs = (path: string) => () =>
      this.handleProxyToIms(req, res, requestId, routeKey, process.env.IC_MS_BASE_URL || '', process.env.IC_MS_BEARER_TOKEN, path, body);
    const toIdMs = (path: string) => () =>
      this.handleProxyToIms(req, res, requestId, routeKey, process.env.ID_MS_BASE_URL || '', process.env.ID_MS_BEARER_TOKEN, path, body);

    // Handler map: route key -> handler function
    const handlers: Record<string, () => Promise<void>> = {
      // Tool discovery
      'GET:/api/v1/tools': () => this.handleToolDiscovery(req, res, requestId, searchParams),
      // NLP endpoints
      'POST:/api/v1/nlp/resolutions': () => this.handleToolExecution(req, res, requestId, 'resolveIntent', body, startTime),
      'POST:/api/v1/nlp/queries': () => this.handleKnowledgeAsk(req, res, requestId, body),
      'POST:/api/v1/nlp/dispatches': () => this.handleToolExecution(req, res, requestId, 'dispatchIntent', body, startTime),
      // Audit trail (PRD #40)
      'GET:/api/v1/nlp/audit/resolutions': () => this.handleAuditResolutions(req, res, requestId, searchParams),
      'GET:/api/v1/nlp/audit/resolutions/:requestId': () => this.handleAuditResolutionByRequestId(req, res, requestId, params.requestId),
      'GET:/api/v1/nlp/audit/dispatches': () => this.handleAuditDispatches(req, res, requestId, searchParams),
      // GET requests never carry a parsed body (only POST/PUT are parsed —
      // see mcp.ts), and this tool takes no required parameters, so default
      // to {} rather than tripping handleToolExecution's body-object check.
      'GET:/api/v1/version': () => this.handleToolExecution(req, res, requestId, 'version', body ?? {}, startTime),
      'GET:/api/v1/openapi': () => this.handleOpenApiSpec(req, res, requestId),
      // RESTful Knowledge endpoints. In per-caller mode the routes that change the knowledge base need the role
      // knowledge-writer, which dispatchRoute has checked from the authorisation table before any of these runs.
      'POST:/api/v1/knowledge': () => this.handleKnowledgeIngest(req, res, requestId, body),
      'PUT:/api/v1/knowledge': () => this.handleKnowledgeIngest(req, res, requestId, body),
      'GET:/api/v1/knowledge': () => this.handleKnowledgeSearch(req, res, requestId, searchParams),
      // ?uri=<uri> deletes just that document's chunks; no query deletes everything.
      'DELETE:/api/v1/knowledge': () => this.handleKnowledgeDelete(req, res, requestId, searchParams),
      'DELETE:/api/v1/knowledge/source/:sourceIdentifier': () => this.handleDeleteKnowledgeSource(req, res, requestId, params.sourceIdentifier),
      'GET:/api/v1/knowledge/documents': () => this.handleListKnowledgeDocuments(req, res, requestId, searchParams),
      'GET:/api/v1/knowledge/versions': () => this.handleKnowledgeListVersions(req, res, requestId, searchParams),
      'POST:/api/v1/knowledge/rollback': () => this.handleKnowledgeRollback(req, res, requestId, body),
      'POST:/api/v1/knowledge/source/:sourceIdentifier/reingest': () => this.handleKnowledgeReingest(req, res, requestId, params.sourceIdentifier),
      // IC-MS proxy — forward /intentManagement/v5/intent/:id to IC-MS stub
      'GET:/intentManagement/v5/intent/:id': toIcMs(`/intentManagement/v5/intent/${params.id}`),
      'PUT:/intentManagement/v5/intent/:id': toIcMs(`/intentManagement/v5/intent/${params.id}`),
      'POST:/intentManagement/v5/intent/:id': toIcMs(`/intentManagement/v5/intent/${params.id}`),
      'DELETE:/intentManagement/v5/intent/:id': toIcMs(`/intentManagement/v5/intent/${params.id}`),
      // ID-MS proxy — forward /intentManagement/v5/intentSpecification/... to ID-MS stub
      'POST:/intentManagement/v5/intentSpecification': toIdMs('/intentManagement/v5/intentSpecification'),
      'GET:/intentManagement/v5/intentSpecification/draft/:id': toIdMs(`/intentManagement/v5/intentSpecification/draft/${params.id}`),
      'PUT:/intentManagement/v5/intentSpecification/draft/:id': toIdMs(`/intentManagement/v5/intentSpecification/draft/${params.id}`),
      'POST:/intentManagement/v5/intentSpecification/draft/:id': toIdMs(`/intentManagement/v5/intentSpecification/draft/${params.id}`),
      'DELETE:/intentManagement/v5/intentSpecification/draft/:id': toIdMs(`/intentManagement/v5/intentSpecification/draft/${params.id}`),
      'GET:/intentManagement/v5/intentSpecification/:id': toIdMs(`/intentManagement/v5/intentSpecification/${params.id}`),
      'DELETE:/intentManagement/v5/intentSpecification/:id': toIdMs(`/intentManagement/v5/intentSpecification/${params.id}`),
    };

    const handler = handlers[routeKey];
    if (handler) {
      await handler();
    } else {
      this.logger.warn('Route matched but no handler found', {
        requestId,
        routeKey,
      });
      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        'Handler not found for route'
      );
    }
  }

  /**
   * Answer 403 when the caller of this request may not use the route. Checked before the route's handler, so a refused
   * request does no work.
   */
  private async refusedByRole(res: ServerResponse, requestId: string, routeKey: string, upstreamMethod?: string): Promise<boolean> {
    const identity = getCurrentIdentity();
    const refusal = refuseRoute(routeKey, identity, upstreamMethod);
    if (!refusal) return false;
    this.logger.warn('Access refused', { requestId, caller: identity?.userId ?? null, route: routeKey, role: refusal.role ?? null });
    await this.sendErrorResponse(res, requestId, HttpStatus.FORBIDDEN, 'FORBIDDEN', refusal.message);
    return true;
  }

  /**
   * Handle tool discovery requests
   */
  private async handleToolDiscovery(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    try {
      const category = searchParams.get('category') || undefined;
      const tag = searchParams.get('tag') || undefined;
      const search = searchParams.get('search') || undefined;

      const tools = this.registry.getToolsFiltered({ category, tag, search });

      const categories = this.registry.getCategories();
      const tags = this.registry.getTags();

      const response: ToolDiscoveryResponse = {
        success: true,
        data: {
          tools,
          total: tools.length,
          categories,
          tags,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Tool discovery request completed', {
        requestId,
        totalTools: tools.length,
        filters: { category, tag, search },
      });
    } catch {
      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'DISCOVERY_ERROR',
        'Failed to retrieve tool information'
      );
    }
  }

  /** PRD #40: default 20s if AUDIT_CACHE_TTL_SECONDS is unset/invalid. */
  private getAuditCacheTtlSeconds(): number {
    const raw = Number(process.env.AUDIT_CACHE_TTL_SECONDS);
    return Number.isFinite(raw) && raw > 0 ? raw : 20;
  }

  /** Standard Cache-Control: no-cache means "don't serve me a cached response". */
  private auditCacheBypassed(req: IncomingMessage): boolean {
    const header = req.headers['cache-control'];
    const value = Array.isArray(header) ? header.join(',') : header;
    return !!value && /no-cache|no-store/i.test(value);
  }

  /** Every audit response is private/no-store to intermediaries regardless of
   *  our own internal cache — this is a debugging surface, never CDN/browser-cacheable. */
  private setAuditResponseCacheHeaders(res: ServerResponse, cacheStatus: 'HIT' | 'MISS' | 'BYPASS'): void {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Cache', cacheStatus);
  }

  /**
   * Handle GET /api/v1/nlp/audit/resolutions (PRD #40).
   */
  private async handleAuditResolutions(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    try {
      const limitRaw = searchParams.get('limit');
      const offsetRaw = searchParams.get('offset');
      if (limitRaw !== null && !Number.isFinite(Number(limitRaw))) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'INVALID_QUERY', 'limit must be a number');
        return;
      }
      if (offsetRaw !== null && !Number.isFinite(Number(offsetRaw))) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'INVALID_QUERY', 'offset must be a number');
        return;
      }

      const filters = {
        sessionId: searchParams.get('sessionId') || undefined,
        specId: searchParams.get('specId') || undefined,
        domainKey: searchParams.get('domainKey') || undefined,
        operationName: searchParams.get('operationName') || undefined,
        resolved: searchParams.has('resolved') ? searchParams.get('resolved') === 'true' : undefined,
        from: searchParams.get('from') || undefined,
        to: searchParams.get('to') || undefined,
        limit: limitRaw !== null ? Number(limitRaw) : undefined,
        offset: offsetRaw !== null ? Number(offsetRaw) : undefined,
      };
      const cacheKey = buildCacheKey('/api/v1/nlp/audit/resolutions', filters);
      const bypass = this.auditCacheBypassed(req);

      let data: { resolutions: unknown[]; total: number } | null = bypass ? null : await getCachedResponse(cacheKey);
      const cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = bypass ? 'BYPASS' : data ? 'HIT' : 'MISS';

      if (!data) {
        const page = await queryResolutions(getAuditPool(), filters);
        data = { resolutions: page.rows, total: page.total };
        if (!bypass) await setCachedResponse(cacheKey, data, this.getAuditCacheTtlSeconds());
      }

      this.setAuditResponseCacheHeaders(res, cacheStatus);
      await this.sendJsonResponse(res, HttpStatus.OK, {
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId, version: this.config.version },
      });
    } catch (error) {
      this.logger.error('Audit resolutions query failed', error instanceof Error ? error : new Error(String(error)), { requestId });
      await this.sendErrorResponse(res, requestId, HttpStatus.INTERNAL_SERVER_ERROR, 'INTERNAL_ERROR', 'Failed to query the audit trail');
    }
  }

  /**
   * Handle GET /api/v1/nlp/audit/resolutions/:requestId (PRD #40).
   */
  private async handleAuditResolutionByRequestId(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    targetRequestId: string
  ): Promise<void> {
    try {
      const cacheKey = buildCacheKey(`/api/v1/nlp/audit/resolutions/${targetRequestId}`, {});
      const bypass = this.auditCacheBypassed(req);

      let result: { resolution: unknown; dispatches: unknown[] } | null = bypass ? null : await getCachedResponse(cacheKey);
      const cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = bypass ? 'BYPASS' : result ? 'HIT' : 'MISS';

      if (!result) {
        result = await getResolutionWithDispatches(getAuditPool(), targetRequestId);
        if (!result) {
          this.setAuditResponseCacheHeaders(res, cacheStatus);
          await this.sendErrorResponse(res, requestId, HttpStatus.NOT_FOUND, 'NOT_FOUND', `No resolution found for requestId "${targetRequestId}"`);
          return;
        }
        if (!bypass) await setCachedResponse(cacheKey, result, this.getAuditCacheTtlSeconds());
      }

      this.setAuditResponseCacheHeaders(res, cacheStatus);
      await this.sendJsonResponse(res, HttpStatus.OK, {
        success: true,
        data: result,
        meta: { timestamp: new Date().toISOString(), requestId, version: this.config.version },
      });
    } catch (error) {
      this.logger.error('Audit resolution-by-id query failed', error instanceof Error ? error : new Error(String(error)), { requestId, targetRequestId });
      await this.sendErrorResponse(res, requestId, HttpStatus.INTERNAL_SERVER_ERROR, 'INTERNAL_ERROR', 'Failed to query the audit trail');
    }
  }

  /**
   * Handle GET /api/v1/nlp/audit/dispatches (PRD #40).
   */
  private async handleAuditDispatches(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    try {
      const limitRaw = searchParams.get('limit');
      const offsetRaw = searchParams.get('offset');
      if (limitRaw !== null && !Number.isFinite(Number(limitRaw))) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'INVALID_QUERY', 'limit must be a number');
        return;
      }
      if (offsetRaw !== null && !Number.isFinite(Number(offsetRaw))) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'INVALID_QUERY', 'offset must be a number');
        return;
      }

      const filters = {
        resolutionRequestId: searchParams.get('resolutionRequestId') || undefined,
        downstreamId: searchParams.get('downstreamId') || undefined,
        targetService: searchParams.get('targetService') || undefined,
        outcome: searchParams.get('outcome') || undefined,
        from: searchParams.get('from') || undefined,
        to: searchParams.get('to') || undefined,
        limit: limitRaw !== null ? Number(limitRaw) : undefined,
        offset: offsetRaw !== null ? Number(offsetRaw) : undefined,
      };
      const cacheKey = buildCacheKey('/api/v1/nlp/audit/dispatches', filters);
      const bypass = this.auditCacheBypassed(req);

      let data: { dispatches: unknown[]; total: number } | null = bypass ? null : await getCachedResponse(cacheKey);
      const cacheStatus: 'HIT' | 'MISS' | 'BYPASS' = bypass ? 'BYPASS' : data ? 'HIT' : 'MISS';

      if (!data) {
        const page = await queryDispatches(getAuditPool(), filters);
        data = { dispatches: page.rows, total: page.total };
        if (!bypass) await setCachedResponse(cacheKey, data, this.getAuditCacheTtlSeconds());
      }

      this.setAuditResponseCacheHeaders(res, cacheStatus);
      await this.sendJsonResponse(res, HttpStatus.OK, {
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId, version: this.config.version },
      });
    } catch (error) {
      this.logger.error('Audit dispatches query failed', error instanceof Error ? error : new Error(String(error)), { requestId });
      await this.sendErrorResponse(res, requestId, HttpStatus.INTERNAL_SERVER_ERROR, 'INTERNAL_ERROR', 'Failed to query the audit trail');
    }
  }

  /**
   * Handle tool execution requests
   */
  private async handleToolExecution(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    toolName: string,
    body: unknown,
    startTime: number
  ): Promise<void> {
    try {
      // Block resolveIntent via generic :toolName route — only available via
      // the dedicated NLP endpoint POST /api/v1/nlp/resolutions
      if (toolName === 'resolveIntent' && !req.url?.includes('/api/v1/nlp/resolutions')) {
        await this.sendErrorResponse(res, requestId, HttpStatus.NOT_FOUND, 'ENDPOINT_NOT_FOUND',
          "resolveIntent is only available via POST /api/v1/nlp/resolutions");
        return;
      }


      // Check if tool exists
      const toolMetadata = this.registry.getTool(toolName);
      if (!toolMetadata) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.NOT_FOUND,
          'TOOL_NOT_FOUND',
          `Tool '${toolName}' not found`
        );
        return;
      }

      // Validate request body
      if (!body || typeof body !== 'object') {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_REQUEST',
          'Request body must be a JSON object'
        );
        return;
      }

      this.logger.info('Executing tool via REST API', {
        requestId,
        toolName,
        parameters: Object.keys(body),
      });

      // Execute the tool handler with timeout
      // Note: Tool handlers expect the same format as MCP calls
      // PRD #343: Pass pluginManager for kubectl operations via plugin system
      const timeoutMs = this.config.requestTimeout;
      const toolPromise = toolMetadata.handler(
        body,
        this.nlpMs,
        this.logger,
        requestId,
        this.pluginManager
      );
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new ToolExecutionTimeoutError()),
          timeoutMs
        )
      );
      // Prevent unhandled rejection if toolPromise resolves after timeout
      toolPromise.catch(() => {});
      const mcpResult = (await Promise.race([toolPromise, timeoutPromise])) as {
        content?: Array<{ type: string; text: string }>;
      };

      // Transform MCP format to proper REST JSON
      // All MCP tools return JSON.stringify() in content[0].text, so parse it back to proper JSON
      let transformedResult;
      if (mcpResult?.content?.[0]?.type === 'text') {
        try {
          transformedResult = JSON.parse(mcpResult.content[0].text);
        } catch (parseError) {
          this.logger.warn(
            'Failed to parse MCP tool result as JSON, returning as text',
            {
              requestId,
              toolName,
              error:
                parseError instanceof Error
                  ? parseError.message
                  : String(parseError),
            }
          );
          transformedResult = mcpResult.content[0].text;
        }
      } else {
        // Fallback for unexpected format
        transformedResult = mcpResult;
      }

      const executionTime = Date.now() - startTime;

      const response: ToolExecutionResponse = {
        success: true,
        data: {
          result: transformedResult,
          tool: toolName,
          executionTime,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Tool execution completed', {
        requestId,
        toolName,
        executionTime,
        success: true,
      });
    } catch (error) {
      // Issue #375: the exception's text is logged only; the caller gets a fixed message naming the requestId (also in
      // meta.requestId), or the router's own timeout message.
      logUnexpectedError(this.logger, 'Tool execution failed', error, { requestId, toolName });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'EXECUTION_ERROR',
        error instanceof ToolExecutionTimeoutError ? error.message : unexpectedErrorMessage(`running the ${toolName} tool`, requestId)
      );
    }
  }

  /**
   * Handle OpenAPI specification requests
   */
  private async handleOpenApiSpec(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string
  ): Promise<void> {
    try {
      this.logger.debug('Generating OpenAPI specification', { requestId });

      const spec = this.openApiGenerator.generateSpec();

      await this.sendJsonResponse(res, HttpStatus.OK, spec);

      this.logger.info('OpenAPI specification served successfully', {
        requestId,
        pathCount: Object.keys(spec.paths).length,
        componentCount: Object.keys(spec.components?.schemas || {}).length,
      });
    } catch (error) {
      this.logger.error(
        'Failed to generate OpenAPI specification',
        error instanceof Error ? error : new Error(String(error)),
        {
          requestId,
          errorMessage: error instanceof Error ? error.message : String(error),
        }
      );

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'OPENAPI_ERROR',
        'Failed to generate OpenAPI specification'
      );
    }
  }

  /**
   * Query and delete all knowledge base chunks whose metadata.sourceIdentifier
   * matches the given identifier. Shared by DELETE /api/v1/knowledge/source/:id
   * (handleDeleteKnowledgeSource) and POST /api/v1/knowledge/source/:id/reingest
   * (handleKnowledgeReingest), which must clear a source's old chunks before
   * triggering a fresh sync.
   */
  private async deleteChunksBySourceIdentifier(
    sourceIdentifier: string
  ): Promise<{ deletedCount: number; error?: string }> {
    const KNOWLEDGE_COLLECTION = 'knowledge-base';
    const PLUGIN_NAME = 'agentic-tools';

    const queryResponse = await invokePluginTool(PLUGIN_NAME, 'vector_query', {
      collection: KNOWLEDGE_COLLECTION,
      filter: {
        must: [{ key: 'metadata.sourceIdentifier', match: { value: sourceIdentifier } }],
      },
      limit: 10000,
    });

    if (!queryResponse.success) {
      const error = queryResponse.error as { message?: string; error?: string } | undefined;
      const errorMessage = error?.message || error?.error || 'Query failed';
      if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
        return { deletedCount: 0 };
      }
      return { deletedCount: 0, error: errorMessage };
    }

    const queryResult = queryResponse.result as {
      success: boolean;
      data?: Array<{ id: string; payload: Record<string, unknown> }>;
      error?: string;
      message: string;
    };

    if (!queryResult.success) {
      const errorMessage = queryResult.error || queryResult.message;
      if (errorMessage.includes('Not Found') || errorMessage.includes('not found')) {
        return { deletedCount: 0 };
      }
      return { deletedCount: 0, error: errorMessage };
    }

    const chunksToDelete = queryResult.data || [];
    let deletedCount = 0;
    for (const chunk of chunksToDelete) {
      const deleteResponse = await invokePluginTool(PLUGIN_NAME, 'vector_delete', {
        collection: KNOWLEDGE_COLLECTION,
        id: chunk.id,
      });
      if (!deleteResponse.success) {
        const error = deleteResponse.error as { message?: string } | undefined;
        return { deletedCount, error: error?.message || 'Delete failed' };
      }
      deletedCount++;
    }

    return { deletedCount };
  }

  /**
   * Handle DELETE /api/v1/knowledge/source/:sourceIdentifier (PRD #356)
   * Delete all knowledge base chunks for a source identifier
   * Used by controller for GitKnowledgeSource cleanup
   */
  private async handleDeleteKnowledgeSource(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    sourceIdentifier: string
  ): Promise<void> {
    try {

      // URL-decode the sourceIdentifier (it may contain / encoded as %2F)
      const decodedSourceIdentifier = decodeURIComponent(sourceIdentifier);

      this.logger.info('Processing delete knowledge source request', {
        requestId,
        caller: getCurrentCallerId(),
        sourceIdentifier: decodedSourceIdentifier,
      });

      // Check plugin availability
      if (!isPluginInitialized()) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'PLUGIN_UNAVAILABLE',
          'Plugin system not initialized'
        );
        return;
      }

      const KNOWLEDGE_COLLECTION = 'knowledge-base';
      const PLUGIN_NAME = 'agentic-tools';

      // Step 1: Query all chunks matching the sourceIdentifier in metadata
      const queryResponse = await invokePluginTool(
        PLUGIN_NAME,
        'vector_query',
        {
          collection: KNOWLEDGE_COLLECTION,
          filter: {
            must: [
              {
                key: 'metadata.sourceIdentifier',
                match: { value: decodedSourceIdentifier },
              },
            ],
          },
          limit: 10000, // High limit to get all chunks for a source
        }
      );

      if (!queryResponse.success) {
        const error = queryResponse.error as
          | { message?: string; error?: string }
          | undefined;
        const errorMessage = error?.message || error?.error || 'Query failed';

        // If collection doesn't exist (Not Found), return success with 0 deleted
        if (
          errorMessage.includes('Not Found') ||
          errorMessage.includes('not found')
        ) {
          this.logger.info(
            'Collection not found - returning success with 0 deleted',
            {
              requestId,
              sourceIdentifier: decodedSourceIdentifier,
            }
          );

          const response: RestApiResponse = {
            success: true,
            data: {
              sourceIdentifier: decodedSourceIdentifier,
              chunksDeleted: 0,
            },
            meta: {
              timestamp: new Date().toISOString(),
              requestId,
              version: this.config.version,
            },
          };

          await this.sendJsonResponse(res, HttpStatus.OK, response);
          return;
        }

        // Issue #385: the plugin's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
        logUnexpectedError(this.logger, 'Plugin query failed', errorMessage, {
          requestId,
          sourceIdentifier: decodedSourceIdentifier,
        });
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'DELETE_SOURCE_ERROR',
          'Failed to query chunks for deletion',
          { error: unexpectedErrorMessage('deleting the knowledge source', requestId) }
        );
        return;
      }

      // Extract results from plugin response
      const queryResult = queryResponse.result as {
        success: boolean;
        data?: Array<{
          id: string;
          payload: Record<string, unknown>;
        }>;
        error?: string;
        message: string;
      };

      if (!queryResult.success) {
        const errorMessage = queryResult.error || queryResult.message;

        // If collection doesn't exist, return success with 0 deleted
        if (
          errorMessage.includes('Not Found') ||
          errorMessage.includes('not found')
        ) {
          this.logger.info(
            'Collection not found - returning success with 0 deleted',
            {
              requestId,
              sourceIdentifier: decodedSourceIdentifier,
            }
          );

          const response: RestApiResponse = {
            success: true,
            data: {
              sourceIdentifier: decodedSourceIdentifier,
              chunksDeleted: 0,
            },
            meta: {
              timestamp: new Date().toISOString(),
              requestId,
              version: this.config.version,
            },
          };

          await this.sendJsonResponse(res, HttpStatus.OK, response);
          return;
        }

        // Issue #385: as for a failed query call above.
        logUnexpectedError(this.logger, 'Plugin query failed', errorMessage, {
          requestId,
          sourceIdentifier: decodedSourceIdentifier,
        });
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'DELETE_SOURCE_ERROR',
          'Failed to query chunks for deletion',
          { error: unexpectedErrorMessage('deleting the knowledge source', requestId) }
        );
        return;
      }

      const chunksToDelete = queryResult.data || [];

      // If no chunks found, return success with 0 deleted
      if (chunksToDelete.length === 0) {
        this.logger.info('No chunks found for source identifier', {
          requestId,
          sourceIdentifier: decodedSourceIdentifier,
        });

        const response: RestApiResponse = {
          success: true,
          data: {
            sourceIdentifier: decodedSourceIdentifier,
            chunksDeleted: 0,
          },
          meta: {
            timestamp: new Date().toISOString(),
            requestId,
            version: this.config.version,
          },
        };

        await this.sendJsonResponse(res, HttpStatus.OK, response);
        return;
      }

      // Step 2: Delete each chunk by ID
      let deletedCount = 0;
      for (const chunk of chunksToDelete) {
        this.logger.debug('Deleting chunk', { requestId, chunkId: chunk.id });

        const deleteResponse = await invokePluginTool(
          PLUGIN_NAME,
          'vector_delete',
          {
            collection: KNOWLEDGE_COLLECTION,
            id: chunk.id,
          }
        );

        if (!deleteResponse.success) {
          const error = deleteResponse.error as
            | { message?: string }
            | undefined;
          const errorMessage = error?.message || 'Delete failed';
          // Issue #385: the plugin's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
          logUnexpectedError(this.logger, 'Failed to delete chunk', errorMessage, {
            requestId,
            chunkId: chunk.id,
            deletedSoFar: deletedCount,
          });
          await this.sendErrorResponse(
            res,
            requestId,
            HttpStatus.INTERNAL_SERVER_ERROR,
            'DELETE_SOURCE_ERROR',
            'Failed to delete chunk',
            {
              chunkId: chunk.id,
              error: unexpectedErrorMessage('deleting the knowledge source', requestId),
              chunksDeletedBeforeFailure: deletedCount,
            }
          );
          return;
        }

        deletedCount++;
      }

      this.logger.info('Delete knowledge source operation completed', {
        requestId,
        caller: getCurrentCallerId(),
        sourceIdentifier: decodedSourceIdentifier,
        chunksDeleted: deletedCount,
      });

      const response: RestApiResponse = {
        success: true,
        data: {
          sourceIdentifier: decodedSourceIdentifier,
          chunksDeleted: deletedCount,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);
    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Delete knowledge source request failed', error, { requestId, sourceIdentifier });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'DELETE_SOURCE_ERROR',
        'Failed to delete knowledge source',
        { error: unexpectedErrorMessage('deleting the knowledge source', requestId) }
      );
    }
  }

  /**
   * Handle GET /api/v1/knowledge/documents
   * List deduplicated documents stored in the knowledge base.
   * Supports optional source identifier filtering.
   */
  private async handleListKnowledgeDocuments(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    try {

      const sourceIdentifier = searchParams.get('sourceIdentifier') || undefined;
      const limitParam = searchParams.get('limit');
      const limit = limitParam ? parseInt(limitParam, 10) : 10000;

      if (limitParam && (Number.isNaN(limit) || limit < 1)) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'BAD_REQUEST',
          'The "limit" parameter must be a positive integer'
        );
        return;
      }

      this.logger.info('Processing list knowledge documents request', {
        requestId,
        sourceIdentifier,
        limit,
      });

      const result = await listKnowledgeBaseDocuments({ limit, sourceIdentifier });

      if (!result.success) {
        const errorMessage = result.error || 'Failed to list knowledge documents';
        const httpStatus = errorMessage.includes('Plugin system not available')
          ? HttpStatus.SERVICE_UNAVAILABLE
          : HttpStatus.INTERNAL_SERVER_ERROR;
        const errorCode = httpStatus === HttpStatus.SERVICE_UNAVAILABLE
          ? 'PLUGIN_UNAVAILABLE'
          : 'LIST_DOCUMENTS_ERROR';

        // GitHub issue #385: the plugin's text is logged only, and the message is a fixed text naming the requestId. The
        // status and the code are still chosen as before; the route's own reason ("Plugin system not available") is
        // still the message.
        if (result.errorFromPlugin) {
          logUnexpectedError(this.logger, 'List knowledge documents request failed', errorMessage, { requestId });
        }

        await this.sendErrorResponse(
          res,
          requestId,
          httpStatus,
          errorCode,
          result.errorFromPlugin ? unexpectedErrorMessage('listing knowledge documents', requestId) : errorMessage,
          { sourceIdentifier, limit }
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: {
          documents: result.documents,
          totalDocuments: result.totalDocuments,
          chunksScanned: result.chunksScanned,
          limit: result.limit,
          sourceIdentifier: result.sourceIdentifier,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('List knowledge documents request completed', {
        requestId,
        sourceIdentifier,
        totalDocuments: result.totalDocuments,
        chunksScanned: result.chunksScanned,
      });
    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'List knowledge documents request failed', error, { requestId });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'LIST_DOCUMENTS_ERROR',
        'Failed to list knowledge documents',
        { error: unexpectedErrorMessage('listing knowledge documents', requestId) }
      );
    }
  }

  /**
   * Handle POST /api/v1/knowledge (RESTful Ingest)
   * Ingest a document into the knowledge base with semantic chunking and embedding.
   */
  private async handleKnowledgeIngest(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    body: unknown
  ): Promise<void> {
    try {

      // Validate request body
      if (!body || typeof body !== 'object') {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_REQUEST',
          'Request body must be a JSON object'
        );
        return;
      }

      const { content, uri, metadata } = body as {
        content?: string;
        uri?: string;
        metadata?: Record<string, unknown>;
      };

      // ============================================
      // URI Validation (First)
      // ============================================
      if (!uri || typeof uri !== 'string' || uri.trim().length === 0) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_URI_FORMAT',
          'URI is required and must follow format: "namespace:identifier"',
          {
            hint: 'URI must include namespace prefix (e.g., "github:org/repo/file.md")',
            example: 'github:kubernetes/website/docs/pods.md'
          }
        );
        return;
      }

      // Validate URI format (namespace:identifier)
      const uriPattern = process.env.KNOWLEDGE_URI_PATTERN || '^[a-z0-9-]+:[a-zA-Z0-9/_\\-\\.]+$';
      if (!new RegExp(uriPattern).test(uri)) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_URI_FORMAT',
          'URI must follow namespace format: "namespace:identifier"',
          {
            hint: 'Namespace must be lowercase alphanumeric with hyphens; identifier can include slashes, dots',
            example: 'github:org/repo/docs/guide.md'
          }
        );
        return;
      }

      // ============================================
      // Content Validation (Second)
      // ============================================
      if (!content || typeof content !== 'string' || content.trim().length === 0) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_REQUEST',
          'Content is required and must not be empty or whitespace only'
        );
        return;
      }

      // Content length bounds — configurable via Helm
      // (KNOWLEDGE_CONTENT_MIN_LENGTH / KNOWLEDGE_CONTENT_MAX_LENGTH).
      // Values are character counts (JS string length), not bytes. The rule
      // is the one the MCP ingest applies (issue #345), read through the
      // function the request body cap is derived from (issue #318), so none
      // of the three can disagree. Checked before the duplicate search.
      const requestError = checkKnowledgeIngestRequest(uri, content);
      if (requestError) {
        // The same line and fields as the MCP ingest logs for this refusal: sizes only, never the content, and the uri cut to its
        // first 2,048 characters, since a refusal is cheap for a caller and a uri has no length of its own (GitHub issue #617, AU-001).
        this.logger.warn(
          ingestRefusalLogMessage(requestError.details),
          ingestRefusalLogFields(requestId, uri, requestError.details)
        );
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          requestError.code,
          requestError.message,
          requestError.details
        );
        return;
      }

      // Every log line of the ingest writes this, never `uri` (GitHub issue #633): a uri has no length of its own.
      const logUri = boundedUri(uri);

      this.logger.info('Processing knowledge ingest request', {
        requestId,
        uri: logUri,
        contentLength: content.length,
        hasMetadata: !!metadata,
      });

      // ============================================
      // Similarity Detection (Deduplication)
      // ============================================
      const deduplicationEnabled = parseBooleanEnv(process.env.KNOWLEDGE_DEDUPLICATION_ENABLED, true);
      const similarityThreshold = parseUnitIntervalEnv(process.env.KNOWLEDGE_SIMILARITY_THRESHOLD, 0.90);

      if (deduplicationEnabled) {
        // Search for existing documents with same or similar content
        const toolMetadata = this.registry.getTool('manageKnowledge');
        if (toolMetadata) {
          try {
            // Search for documents with similar content
            const searchResult = await toolMetadata.handler(
              { operation: 'search', query: content.substring(0, 500), limit: 50, uriFilter: undefined },
              this.nlpMs,
              this.logger,
              requestId,
              this.pluginManager
            ) as { content?: Array<{ type: string; text: string }> };

            interface SimilarDoc {
              uri: string;
              score?: number;
              metadata?: Record<string, unknown>;
            }

            let similarDocs: SimilarDoc[] = [];
            try {
              const searchText = searchResult?.content?.[0]?.text;
              const searchData = searchText ? JSON.parse(searchText) : { chunks: [] };
              similarDocs = searchData.chunks || [];
            } catch {
              this.logger.warn('Failed to parse similarity search results', { requestId });
            }

            if (similarDocs.length > 0) {
              // Check for exact URI match (DUPLICATE_URI)
              const exactMatchDecision = evaluateExactUriMatch({
                uri,
                isPut: req.method === 'PUT',
                similarDocs,
              });

              if (exactMatchDecision.action === 'reject') {
                await this.sendErrorResponse(
                  res,
                  requestId,
                  HttpStatus.CONFLICT,
                  exactMatchDecision.code,
                  exactMatchDecision.message,
                  exactMatchDecision.details
                );
                return;
              }

              // `exactMatchDecision.action === 'upsert'` (PUT against an
              // existing uri) previously deleted the old chunks here before
              // ingestion ran, so PUT's replace semantics were enforced at
              // the REST layer. As of PRD #108 Milestone 6, that pre-delete
              // is gone: ingestKnowledgeDocument() now handles replacement
              // itself via version-aware cutover (write the new version,
              // then retire the previous one) -- deleting here first would
              // leave nothing for it to read, so every PUT would look like
              // a brand-new version 1 and versioning could never work
              // through this endpoint. No action needed for 'upsert': just
              // fall through to the normal ingest call below.

              // Check for similar content (>threshold), excluding the exact-URI match already handled above
              const similarityDecision = evaluateContentSimilarity({
                uri,
                similarDocs,
                similarityThreshold,
              });

              if (similarityDecision.action === 'reject') {
                await this.sendErrorResponse(
                  res,
                  requestId,
                  HttpStatus.CONFLICT,
                  similarityDecision.code,
                  similarityDecision.message,
                  similarityDecision.details
                );
                return;
              }
            }
          } catch (error) {
            // Log warning but don't fail if similarity check fails
            this.logger.warn('Similarity detection failed', {
              requestId,
              uri: logUri,
              errorMessage: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      // ============================================
      // Proceed with Ingestion
      // ============================================
      const toolMetadata = this.registry.getTool('manageKnowledge');
      if (!toolMetadata) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'PLUGIN_UNAVAILABLE',
          'Knowledge management tool not available'
        );
        return;
      }

      const mcpResult = await toolMetadata.handler(
        { operation: 'ingest', content, uri, metadata },
        this.nlpMs,
        this.logger,
        requestId,
        this.pluginManager
      ) as { content?: Array<{ type: string; text: string }> };

      let result;
      try {
        const resultText = mcpResult?.content?.[0]?.text;
        result = resultText ? JSON.parse(resultText) : { success: false };
      } catch {
        result = { success: false, error: 'Failed to parse tool response' };
      }

      if (!result.success) {
        // Two concurrent ingests of one uri can end in a controlled conflict (GitHub issue #246):
        // 409 with the conflict code. A request the Job runner refused as too large for the cluster (GitHub issue
        // #617) keeps its INVALID_CONTENT code and is a 400. An ingest the server refused because it is already waiting on the most ingest
        // Jobs it allows (GitHub issue #621) is a 503 INGEST_BUSY with a `Retry-After` header: nothing was stored, so it can be
        // retried. Every other failed ingest stays a 500 INGEST_ERROR.
        const failure = classifyIngestFailure(result);
        if (failure.retryAfterSeconds !== undefined) {
          res.setHeader('Retry-After', String(failure.retryAfterSeconds));
        }
        await this.sendErrorResponse(
          res,
          requestId,
          failure.status,
          failure.code,
          failure.message,
          failure.details
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: {
          uri,
          chunksCreated: result.chunksCreated || 0,
          contentLength: content.length,
          message: result.message || 'Document ingested successfully',
          // GitHub issues #264 and #346: an ingest that wrote nothing because the active version (or, with no
          // active version, the retired highest version) holds the document says so.
          ...unchangedIngestFields(result),
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Knowledge ingest request completed', {
        requestId,
        caller: getCurrentCallerId(),
        uri: logUri,
        success: true,
      });

    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Knowledge ingest request failed', error, { requestId });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'INGEST_ERROR',
        'Failed to ingest document',
        { error: unexpectedErrorMessage('ingesting the document', requestId) }
      );
    }
  }

  /**
   * Handle GET /api/v1/knowledge (RESTful Search)
   * Search the knowledge base semantically.
   */
  private async handleKnowledgeSearch(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    try {

      // routes/index.ts's schema documents `query` as an alias for `q` — honor
      // it here too, or clients following that documented alias get a false
      // "missing required parameter" (cross-agent review CR-006, 2026-07-28).
      const q = searchParams.get('q') || searchParams.get('query');
      const limitParam = searchParams.get('limit');
      const uriFilter = searchParams.get('uriFilter') || undefined;

      // Validate required query parameter
      if (!q || q.trim().length === 0) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_REQUEST',
          'Missing or empty required parameter: q (or its alias, query)'
        );
        return;
      }

      const limit = limitParam ? parseInt(limitParam, 10) : 20;

      if (limitParam && (isNaN(limit) || limit < 1)) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'BAD_REQUEST',
          'The "limit" parameter must be a positive integer'
        );
        return;
      }

      this.logger.info('Processing knowledge search request', {
        requestId,
        queryLength: q.length,
        limit,
        hasUriFilter: !!uriFilter,
      });

      // Execute via manageKnowledge tool
      const toolMetadata = this.registry.getTool('manageKnowledge');
      if (!toolMetadata) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'TOOL_UNAVAILABLE',
          'Knowledge management tool not available'
        );
        return;
      }

      const mcpResult = await toolMetadata.handler(
        { operation: 'search', query: q, limit, uriFilter },
        this.nlpMs,
        this.logger,
        requestId,
        this.pluginManager
      ) as { content?: Array<{ type: string; text: string }> };

      let result;
      try {
        const resultText = mcpResult?.content?.[0]?.text;
        result = resultText ? JSON.parse(resultText) : { success: false };
      } catch {
        result = { success: false, error: 'Failed to parse tool response' };
      }

      if (!result.success) {
        // Issue #345 (design D5): the tool's handler is the one place the query limit is checked; its refusal is the
        // caller's error, a 400, not the generic 500 SEARCH_ERROR every other search failure stays.
        if (result.error?.code === 'QUERY_TOO_LONG') {
          await this.sendErrorResponse(
            res,
            requestId,
            HttpStatus.BAD_REQUEST,
            'QUERY_TOO_LONG',
            result.error.message,
            { queryLength: result.error.queryLength, maxLength: result.error.maxLength }
          );
          return;
        }
        const errorMsg = result.error?.message || result.error || 'Search failed';
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'SEARCH_ERROR',
          errorMsg,
          result.error
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: {
          chunks: result.chunks || [],
          totalMatches: result.totalMatches || 0,
          limit,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Knowledge search request completed', {
        requestId,
        query: q,
        chunksFound: result.chunks?.length || 0,
        success: true,
      });

    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Knowledge search request failed', error, { requestId });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'SEARCH_ERROR',
        'Failed to search knowledge base',
        { error: unexpectedErrorMessage('searching the knowledge base', requestId) }
      );
    }
  }

  /**
   * Handle DELETE /api/v1/knowledge — deletes all chunks, or (when a `uri`
   * query param is present) just the chunks for that one document. `uri` is
   * a query param rather than a path segment because document URIs
   * (e.g. "github:org/repo/doc.md") aren't clean path segments.
   */
  private async handleKnowledgeDelete(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    const uri = searchParams.get('uri') || undefined;
    try {

      this.logger.info(
        uri ? 'Processing knowledge delete-by-uri request' : 'Processing knowledge delete all request',
        { requestId, uri }
      );

      // Execute via manageKnowledge tool
      const toolMetadata = this.registry.getTool('manageKnowledge');
      if (!toolMetadata) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'TOOL_UNAVAILABLE',
          'Knowledge management tool not available'
        );
        return;
      }

      const mcpResult = await toolMetadata.handler(
        uri ? { operation: 'deleteByUri', uri } : { operation: 'deleteAll' },
        this.nlpMs,
        this.logger,
        requestId,
        this.pluginManager
      ) as { content?: Array<{ type: string; text: string }> };

      let result;
      try {
        const resultText = mcpResult?.content?.[0]?.text;
        result = resultText ? JSON.parse(resultText) : { success: false };
      } catch {
        result = { success: false, error: 'Failed to parse tool response' };
      }

      if (!result.success) {
        const errorMsg = result.error?.message || result.error || 'Delete failed';
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'DELETE_ERROR',
          errorMsg,
          result.error
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: uri
          ? {
              uri,
              chunksDeleted: result.chunksDeleted || 0,
              message: result.message || 'Chunks deleted for URI',
            }
          : {
              chunksDeleted: result.chunksDeleted || 0,
              message: result.message || 'All knowledge base chunks deleted',
              confirmation: result.confirmation,
            },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info(
        uri ? 'Knowledge delete-by-uri request completed' : 'Knowledge delete all request completed',
        { requestId, caller: getCurrentCallerId(), uri, chunksDeleted: result.chunksDeleted || 0, success: true }
      );

    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Knowledge delete request failed', error, { requestId, uri });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'DELETE_ERROR',
        uri ? 'Failed to delete knowledge base chunks for URI' : 'Failed to delete all knowledge base chunks',
        { error: unexpectedErrorMessage(uri ? "deleting the document's chunks" : 'deleting all knowledge base chunks', requestId) }
      );
    }
  }

  /**
   * Handle GET /api/v1/knowledge/versions?uri=<uri> (PRD #108 Milestone 6)
   * Lists a document's version history.
   */
  /**
   * Invoke the `manageKnowledge` MCP tool with `operationArgs` and parse its
   * MCP content-wrapped JSON response. Shared by `handleKnowledgeListVersions`
   * and `handleKnowledgeRollback` (PRD #108 Milestone 6), which otherwise
   * repeated this exact tool-lookup/invoke/parse block.
   */
  private async invokeManageKnowledgeOperation(
    operationArgs: Record<string, unknown>,
    requestId: string
  ) {
    const toolMetadata = this.registry.getTool('manageKnowledge');
    if (!toolMetadata) {
      return { toolAvailable: false };
    }

    const mcpResult = (await toolMetadata.handler(
      operationArgs,
      this.nlpMs,
      this.logger,
      requestId,
      this.pluginManager
    )) as { content?: Array<{ type: string; text: string }> };

    try {
      const resultText = mcpResult?.content?.[0]?.text;
      return { toolAvailable: true, result: resultText ? JSON.parse(resultText) : { success: false } };
    } catch {
      return { toolAvailable: true, result: { success: false, error: 'Failed to parse tool response' } };
    }
  }

  private async handleKnowledgeListVersions(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    searchParams: URLSearchParams
  ): Promise<void> {
    const uri = searchParams.get('uri') || undefined;
    try {
      if (!uri) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'BAD_REQUEST',
          'Missing required query parameter: uri'
        );
        return;
      }

      this.logger.info('Processing knowledge list versions request', { requestId, uri });

      const toolResult = await this.invokeManageKnowledgeOperation({ operation: 'listVersions', uri }, requestId);
      if (!toolResult.toolAvailable) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'TOOL_UNAVAILABLE',
          'Knowledge management tool not available'
        );
        return;
      }
      const result = toolResult.result;

      if (!result.success) {
        const errorMsg = result.error?.message || result.error || 'List versions failed';
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.INTERNAL_SERVER_ERROR,
          'LIST_VERSIONS_ERROR',
          errorMsg,
          result.error
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: {
          uri: result.uri,
          versions: result.versions || [],
          message: result.message,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Knowledge list versions request completed', {
        requestId,
        uri,
        versionCount: (result.versions || []).length,
      });
    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Knowledge list versions request failed', error, { requestId, uri });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'LIST_VERSIONS_ERROR',
        'Failed to list document versions',
        { error: unexpectedErrorMessage("listing the document's versions", requestId) }
      );
    }
  }

  /**
   * Handle POST /api/v1/knowledge/rollback (PRD #108 Milestone 6)
   * Restores a prior version of a document as the active one.
   */
  private async handleKnowledgeRollback(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    body: unknown
  ): Promise<void> {
    const bodyObj = (body && typeof body === 'object' ? body : {}) as { uri?: string; version?: number };
    const { uri, version } = bodyObj;
    try {
      if (!uri) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'BAD_REQUEST', 'Missing required parameter: uri');
        return;
      }
      if (version === undefined || version === null) {
        await this.sendErrorResponse(res, requestId, HttpStatus.BAD_REQUEST, 'BAD_REQUEST', 'Missing required parameter: version');
        return;
      }

      this.logger.info('Processing knowledge rollback request', { requestId, uri, version });

      const toolResult = await this.invokeManageKnowledgeOperation({ operation: 'rollback', uri, version }, requestId);
      if (!toolResult.toolAvailable) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.SERVICE_UNAVAILABLE,
          'TOOL_UNAVAILABLE',
          'Knowledge management tool not available'
        );
        return;
      }
      const result = toolResult.result;

      if (!result.success) {
        const errorMsg = result.error?.message || result.error || 'Rollback failed';
        const isVersionNotFound = typeof errorMsg === 'string' && errorMsg.includes('does not exist');
        await this.sendErrorResponse(
          res,
          requestId,
          isVersionNotFound ? HttpStatus.NOT_FOUND : HttpStatus.INTERNAL_SERVER_ERROR,
          isVersionNotFound ? 'VERSION_NOT_FOUND' : 'ROLLBACK_ERROR',
          errorMsg,
          result.error
        );
        return;
      }

      const response: RestApiResponse = {
        success: true,
        data: {
          uri: result.uri,
          activeVersion: result.activeVersion,
          previousActiveVersion: result.previousActiveVersion,
          message: result.message,
        },
        meta: {
          timestamp: new Date().toISOString(),
          requestId,
          version: this.config.version,
        },
      };

      await this.sendJsonResponse(res, HttpStatus.OK, response);

      this.logger.info('Knowledge rollback request completed', {
        requestId,
        caller: getCurrentCallerId(),
        uri,
        activeVersion: result.activeVersion,
      });
    } catch (error) {
      // Issue #375: the exception's text is logged only; details.error keeps its place, as a fixed text naming the requestId.
      logUnexpectedError(this.logger, 'Knowledge rollback request failed', error, { requestId, uri, version });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'ROLLBACK_ERROR',
        'Failed to roll back document',
        { error: unexpectedErrorMessage('rolling back the document', requestId) }
      );
    }
  }

  /**
   * Handle POST /api/v1/knowledge/source/:sourceIdentifier/reingest
   * Deletes existing chunks for a source. Does NOT yet trigger a new
   * ingestion job — that half of "re-ingest" is not implemented (see
   * jobStatus:'not_implemented' in the response body).
   */
  private async handleKnowledgeReingest(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    sourceId: string
  ): Promise<void> {
    try {

      // URL-decode first, matching handleDeleteKnowledgeSource's order — a
      // sourceId containing an encoded character (e.g. %2F) is decoded before
      // validation, rather than validated/used in its raw encoded form
      // (cross-agent review CR-006, 2026-07-28).
      const decodedSourceId = decodeURIComponent(sourceId);

      // Validate sourceId format (alphanumeric with hyphens, underscores)
      const sourceIdValidation = validateSourceId(decodedSourceId);
      if (!sourceIdValidation.valid) {
        await this.sendErrorResponse(
          res,
          requestId,
          HttpStatus.BAD_REQUEST,
          'INVALID_REQUEST',
          sourceIdValidation.error!
        );
        return;
      }
      sourceId = decodedSourceId;

      this.logger.info('Processing KB re-ingestion request', {
        requestId,
        caller: getCurrentCallerId(),
        sourceId,
      });

      // Step 1: Delete existing KB chunks for this source (matched by
      // metadata.sourceIdentifier, the same field GitKnowledgeSource sync
      // stamps on every chunk it ingests — see knowledge-git-sync-worker.ts).
      let deletedChunks = 0;
      try {
        const deleteResult = await this.deleteChunksBySourceIdentifier(sourceId);
        deletedChunks = deleteResult.deletedCount;
        if (deleteResult.error) {
          this.logger.warn('Failed to delete KB chunks before re-ingest', {
            requestId,
            sourceId,
            error: deleteResult.error,
          });
        } else {
          this.logger.info('KB chunks deleted before re-ingest', {
            requestId,
            sourceId,
            deletedChunks,
          });
        }
      } catch (deleteError) {
        this.logger.warn('Failed to delete KB chunks before re-ingest', {
          requestId,
          sourceId,
          error: deleteError instanceof Error ? deleteError.message : String(deleteError),
        });
        // Continue anyway - re-ingestion might still succeed
      }

      // Step 2 ("Create re-ingestion job") is not implemented — no K8s Job is
      // actually created here (cross-agent review CR-006, 2026-07-28: this
      // endpoint previously claimed jobStatus:'pending'/"Ingestion job
      // created", which was false — callers would wait indefinitely for a
      // re-ingestion that never runs). Report what actually happened (the
      // chunk deletion above) and be explicit that re-ingestion itself still
      // needs to be triggered some other way (e.g. the knowledgeSync
      // CronJob, or a manual ingest call) until this is built.
      const triggerResult = buildKnowledgeReingestResponse(sourceId, deletedChunks);

      res.writeHead(HttpStatus.OK, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({
          success: true,
          data: triggerResult,
        })
      );

      this.logger.info('KB chunks deleted for re-ingestion request', {
        requestId,
        caller: getCurrentCallerId(),
        sourceId,
        deletedChunks,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error('KB re-ingestion request failed', error as Error, {
        requestId,
        errorMessage,
      });

      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.INTERNAL_SERVER_ERROR,
        'REINGEST_ERROR',
        'Failed to process re-ingestion request'
      );
    }
  }

  /**
   * Handle POST /api/v1/nlp/queries (PRD #356)
   * Ask a question and receive an AI-synthesized answer from the intent domain knowledge base.
   * Uses an agentic approach with toolLoop to allow multiple searches if needed.
   */
  private async handleKnowledgeAsk(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    body: unknown
  ): Promise<void> {
    // Validate HTTP-specific body shape before delegating to the shared
    // handler (src/tools/knowledge-ask.ts) — everything past this point is
    // identical logic to the askQueries MCP tool.
    if (!body || typeof body !== 'object') {
      await this.sendErrorResponse(
        res,
        requestId,
        HttpStatus.BAD_REQUEST,
        'BAD_REQUEST',
        'Request body must be a JSON object'
      );
      return;
    }

    const { query, limit = 20, uriFilter, metadataFilter } = body as {
      query?: string;
      limit?: number;
      uriFilter?: string;
      metadataFilter?: unknown;
    };

    const result = await handleKnowledgeAskTool(
      { query: query as string, limit, uriFilter, metadataFilter: metadataFilter as KnowledgeAskInput['metadataFilter'] },
      this.nlpMs,
      this.logger,
      requestId
    );

    if (!result.success) {
      const code = result.error!.code;
      const status =
        code === 'PLUGIN_UNAVAILABLE' || code === 'AI_NOT_CONFIGURED'
          ? HttpStatus.SERVICE_UNAVAILABLE
          : code === 'SYNTHESIS_ERROR'
            ? HttpStatus.INTERNAL_SERVER_ERROR
            : HttpStatus.BAD_REQUEST;

      await this.sendErrorResponse(res, requestId, status, code, result.error!.message, result.error!.details);
      return;
    }

    const response: RestApiResponse = {
      success: true,
      data: {
        answer: result.answer!,
        sources: result.sources!,
        chunks: result.chunks!,
      },
      meta: {
        timestamp: new Date().toISOString(),
        requestId,
        version: this.config.version,
      },
    };

    await this.sendJsonResponse(res, HttpStatus.OK, response);

    this.logger.info('Knowledge ask completed', {
      requestId,
      sourcesFound: result.sources!.length,
      chunksReturned: result.chunks!.length,
      answerLength: result.answer!.length,
    });
  }

  /**
   * Set CORS headers
   */
  private setCorsHeaders(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    // PRD #621 M2 / Decision 1: advertise the X-Nlp-Ms-Git-Token credential
    // header (shared with the mcp.ts allowlist via cors-headers.ts).
    res.setHeader('Access-Control-Allow-Headers', REST_CORS_ALLOW_HEADERS);
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  /**
   * Send JSON response
   */
  private async sendJsonResponse(
    res: ServerResponse,
    status: HttpStatus,
    data: unknown
  ): Promise<void> {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data, null, 2));
  }

  /**
   * Send error response
   */
  private async sendErrorResponse(
    res: ServerResponse,
    requestId: string,
    status: HttpStatus,
    code: string,
    message: string,
    details?: unknown
  ): Promise<void> {
    const response: RestApiResponse = {
      success: false,
      error: {
        code,
        message,
        details,
      },
      meta: {
        timestamp: new Date().toISOString(),
        requestId,
        version: this.config.version,
      },
    };

    await this.sendJsonResponse(res, status, response);
  }

  /**
   * Proxy a request transparently to IC-MS or ID-MS.
   * Used for /intentManagement/v5/... paths so tests can verify stub state
   * without needing direct in-cluster access.
   *
   * Reads are always forwarded. A write carries the service's own credential and skips everything dispatchIntent checks
   * (signed verdict, confirmation token, override rule, audit row), so it is refused unless IMS_PROXY_WRITES_ENABLED turns
   * writes on (GitHub issue #805). The rule goes by the method sent upstream, so it covers X-HTTP-Method-Override too.
   * In per-caller mode a write also needs the role proxy-writer, which dispatchRoute has checked before (GitHub issue #405).
   */
  private async handleProxyToIms(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    route: string,
    targetBaseUrl: string,
    bearerToken: string | undefined,
    targetPath: string,
    body: unknown
  ): Promise<void> {
    const effectiveMethod = proxyUpstreamMethod(req);
    const isWrite = effectiveMethod !== 'GET';
    // For the log: the resource without the id that follows it, which the caller chooses.
    const resource = targetPath.split('/', 4).join('/');

    if (isWrite && !parseBooleanEnv(process.env.IMS_PROXY_WRITES_ENABLED, false)) {
      this.logger.warn('Proxy write refused', { requestId, caller: getCurrentCallerId(), method: effectiveMethod, resource });
      await this.sendErrorResponse(res, requestId, HttpStatus.FORBIDDEN, 'PROXY_WRITES_DISABLED', PROXY_WRITES_DISABLED_MESSAGE);
      return;
    }

    if (!targetBaseUrl) {
      await this.sendErrorResponse(res, requestId, HttpStatus.SERVICE_UNAVAILABLE, 'SERVICE_UNAVAILABLE', 'Upstream service not configured');
      return;
    }

    if (isWrite) {
      // `route` is the registered pattern, so neither it nor `resource` holds the id the caller chose.
      this.logger.info('Proxy write forwarded without dispatch checks', { requestId, caller: getCurrentCallerId(), method: effectiveMethod, route, resource });
    }
    const url = `${targetBaseUrl}${targetPath}`;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (bearerToken) headers['Authorization'] = `Bearer ${bearerToken}`;
    const ifMatch = req.headers['if-match'];
    if (ifMatch) headers['If-Match'] = Array.isArray(ifMatch) ? ifMatch[0] : ifMatch;

    try {
      const fetchOptions: RequestInit = { method: effectiveMethod, headers };
      if (body && effectiveMethod !== 'GET' && effectiveMethod !== 'DELETE') {
        fetchOptions.body = JSON.stringify(body);
      }
      const upstream = await fetch(url, fetchOptions);
      const text = await upstream.text();
      const responseHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      const eTag = upstream.headers.get('etag');
      if (eTag) responseHeaders['ETag'] = eTag;
      res.writeHead(upstream.status, responseHeaders);
      res.end(text || '{}');
    } catch (error) {
      this.logger.error('Proxy to IMS failed', error as Error, { requestId, url });
      await this.sendErrorResponse(res, requestId, HttpStatus.BAD_GATEWAY, 'BAD_GATEWAY', 'Upstream service unreachable');
    }
  }

  /**
   * Generate unique request ID
   */
  private generateRequestId(): string {
    return generateRequestId('rest');
  }

  /**
   * Check if the given path matches the REST API pattern.
   *
   * Pass the normalized pathname (normalizedRequestPathname), the one the router matches, not the raw `req.url`.
   */
  isApiRequest(pathname: string): boolean {
    return (
      pathname.startsWith(`${this.config.basePath}/${this.config.version}`) ||
      pathname.startsWith('/intentManagement/')
    );
  }

  /**
   * Get API configuration
   */
  getConfig(): RestApiConfig {
    return { ...this.config };
  }

  /**
   * Get the route registry for OpenAPI generation and fixture validation
   * PRD #354: Exposes route registry for downstream consumers
   */
  getRouteRegistry(): RestRouteRegistry {
    return this.routeRegistry;
  }
}
