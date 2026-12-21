/**
 * Plugin Types for nlp-ms Plugin System
 *
 * Defines the interface contract between nlp-ms core and agentic plugins.
 * These types match the HTTP interface implemented by plugins like agentic-tools.
 *
 * PRD #343: kubectl Plugin Migration
 */

/**
 * The two waits of Node's global `fetch`, in milliseconds (GitHub issue #702): 300 s each, the default headers
 * timeout and body timeout of the dispatcher that `PluginClient` uses. A request that gets no response headers for
 * this long ends with `UND_ERR_HEADERS_TIMEOUT`, and a response whose body goes this long without a chunk ends with
 * `UND_ERR_BODY_TIMEOUT`, whatever `PluginConfig.timeout` says. Neither is a cap on the whole request: a body that
 * keeps arriving is ended only by the client's own timer. The server reports a larger `timeout` at startup.
 */
export const PLUGIN_FETCH_TIMEOUT_LIMIT_MS = 300000;

/**
 * Plugin configuration for discovery
 */
export interface PluginConfig {
  /** Unique plugin name */
  name: string;
  /** Plugin HTTP endpoint URL (e.g., "http://localhost:8080") */
  url: string;
  /**
   * Optional timeout in milliseconds for plugin requests (default: 300000, five minutes; see PluginClient).
   *
   * A value above 300000 (`PLUGIN_FETCH_TIMEOUT_LIMIT_MS`) cannot extend the two waits of `fetch`: the request still
   * ends after 300000 ms without response headers (`UND_ERR_HEADERS_TIMEOUT`) or 300000 ms between two chunks of the
   * body (`UND_ERR_BODY_TIMEOUT`). So a plugin that takes longer than that to send its response headers, or sends
   * no body data for that long, fails at 300 s whatever this says; a total time above 300 s is not a failure while
   * the response keeps arriving. The value is still accepted and still arms the client's own abort timer, which is
   * the deadline of the whole exchange. The server logs a warning at startup for each plugin whose timeout is above
   * the limit; nothing is clamped or rejected. None of this applies to an entry with `caCertFile`, which does not
   * use `fetch`: its only deadline is this value.
   */
  timeout?: number;
  /** Optional: Whether plugin is required (fail startup if unavailable) */
  required?: boolean;
  /**
   * Optional: the NAME of an environment variable that holds the plugin's bearer token (GitHub #619). When it is
   * set, every request to the plugin, describe and invoke, carries `Authorization: Bearer <the variable's value>`.
   * It is a name and never the token itself, so the configuration (a ConfigMap, a Job's environment) holds no
   * credential; the value is read from the environment at each request. Without it, no header is sent.
   */
  tokenEnvVar?: string;
  /**
   * Optional: the path of a PEM file with the CA certificate(s) that vouch for the plugin (GitHub #646). When it is set,
   * `url` must be `https://`, the certificate is verified against this bundle and nothing else, host name included, and
   * the file is read at each request, so a replaced bundle needs no restart. Without it the entry is called as before.
   */
  caCertFile?: string;
}

/**
 * Request body for POST /execute
 */
export interface ExecuteRequest {
  hook: 'describe' | 'invoke';
  sessionId?: string;
  payload?: InvokePayload;
}

/**
 * Payload for invoke hook
 */
export interface InvokePayload {
  tool: string;
  args: Record<string, unknown>;
  state: Record<string, unknown>;
}

/**
 * Tool definition returned by describe hook
 */
export interface PluginToolDefinition {
  name: string;
  type: 'agentic';
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/**
 * Response from describe hook
 */
export interface DescribeResponse {
  name: string;
  version: string;
  tools: PluginToolDefinition[];
}

/**
 * Successful response from invoke hook
 */
export interface InvokeSuccessResponse {
  sessionId: string;
  success: true;
  result: unknown;
  state: Record<string, unknown>;
}

/**
 * Error response from invoke hook
 */
export interface InvokeErrorResponse {
  sessionId: string;
  success: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  state: Record<string, unknown>;
}

/**
 * Response from invoke hook (success or error)
 */
export type InvokeResponse = InvokeSuccessResponse | InvokeErrorResponse;

/**
 * Plugin metadata after successful discovery
 */
export interface DiscoveredPlugin {
  /** Plugin name from config */
  name: string;
  /** Plugin URL */
  url: string;
  /** Plugin version from describe response */
  version: string;
  /** Tools provided by this plugin */
  tools: PluginToolDefinition[];
  /** Discovery timestamp */
  discoveredAt: Date;
}
