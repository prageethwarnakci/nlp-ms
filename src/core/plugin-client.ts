/**
 * Plugin Client for nlp-ms Plugin System
 *
 * HTTP client for communicating with agentic plugins.
 * Handles describe and invoke hooks via POST /execute endpoint.
 *
 * PRD #343: kubectl Plugin Migration
 */

import {
  PluginConfig,
  ExecuteRequest,
  DescribeResponse,
  InvokePayload,
  InvokeResponse,
} from './plugin-types';
import { Logger } from './error-handling';
import { safeErrorText } from './safe-error-text';
import { MAX_LOGGED_ERROR_TEXT_LENGTH } from './unexpected-error';

/**
 * Error thrown when plugin communication fails
 */
export class PluginClientError extends Error {
  constructor(
    message: string,
    public readonly pluginName: string,
    public readonly pluginUrl: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = 'PluginClientError';
  }
}

/**
 * HTTP client for a single plugin
 */
export class PluginClient {
  private readonly config: PluginConfig;
  private readonly logger: Logger;
  private readonly timeout: number;

  constructor(config: PluginConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
    // PRD #343: Increased default timeout from 30s to 5m for Helm operations
    // Helm install/upgrade with --wait can take several minutes for complex charts
    this.timeout = config.timeout ?? 300000;
  }

  /**
   * Get plugin name
   */
  get name(): string {
    return this.config.name;
  }

  /**
   * Get plugin URL
   */
  get url(): string {
    return this.config.url;
  }

  /**
   * Call the describe hook to get tool definitions
   */
  async describe(): Promise<DescribeResponse> {
    const request: ExecuteRequest = {
      hook: 'describe',
    };

    this.logger.debug('Calling plugin describe hook', {
      plugin: this.config.name,
      url: this.config.url,
    });

    const response = await this.execute<DescribeResponse>(request);

    this.logger.debug('Plugin describe response', {
      plugin: this.config.name,
      version: response.version,
      toolCount: response.tools.length,
    });

    return response;
  }

  /**
   * Call the invoke hook to execute a tool
   */
  async invoke(
    tool: string,
    args: Record<string, unknown>,
    state: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<InvokeResponse> {
    const payload: InvokePayload = {
      tool,
      args,
      state,
    };

    const request: ExecuteRequest = {
      hook: 'invoke',
      sessionId,
      payload,
    };

    this.logger.debug('Calling plugin invoke hook', {
      plugin: this.config.name,
      tool,
      sessionId,
    });

    const response = await this.execute<InvokeResponse>(request);

    this.logger.debug('Plugin invoke response', {
      plugin: this.config.name,
      tool,
      success: response.success,
    });

    return response;
  }

  /**
   * Check if plugin is healthy/reachable
   */
  async healthCheck(): Promise<boolean> {
    try {
      await this.describe();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Execute a request to the plugin's /execute endpoint
   */
  private async execute<T>(request: ExecuteRequest): Promise<T> {
    const executeUrl = `${this.config.url}/execute`;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      let response: Response;
      try {
        response = await fetch(executeUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(request),
          signal: controller.signal,
        });
      } catch (error) {
        this.logTransportFailure(request, error);
        throw error;
      } finally {
        clearTimeout(timeoutId);
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        throw new PluginClientError(
          `Plugin returned HTTP ${response.status}: ${errorText}`,
          this.config.name,
          this.config.url
        );
      }

      const data = await response.json();
      return data as T;
    } catch (error) {
      if (error instanceof PluginClientError) {
        throw error;
      }

      const cause = error instanceof Error ? error : new Error(String(error));

      if (cause.name === 'AbortError') {
        throw new PluginClientError(
          `Plugin request timed out after ${this.timeout}ms`,
          this.config.name,
          this.config.url,
          cause
        );
      }

      // The message is logged by callers (plugin discovery logs it as is), and the cause or fetch's own
      // message can carry a credential (a proxy URL, a URL with user info), so it is bounded and
      // redacted like every logged exception text (review CR-001). The raw error stays in `cause`.
      throw new PluginClientError(
        `Failed to communicate with plugin: ${safeErrorText(describeWithCause(cause), MAX_LOGGED_ERROR_TEXT_LENGTH)}`,
        this.config.name,
        this.config.url,
        cause
      );
    }
  }

  /**
   * Log a request that got no HTTP response (GitHub issue #371). fetch's own message is only
   * "fetch failed"; the low-level reason (e.g. UND_ERR_SOCKET "other side closed", ECONNRESET,
   * ECONNREFUSED) is in its `cause`, so log that too. A timeout is reported by execute() itself.
   * Both texts go through safeErrorText, bounded and redacted, like every logged exception text:
   * Node's fetch rejects a URL with user info with a message that is the whole URL, password included.
   *
   * No retry here: which plugin tools are safe to send twice is the plugin's knowledge, and the
   * plugin retries its own idempotent Qdrant reads (packages/agentic-tools/src/qdrant/transport-retry.ts).
   */
  private logTransportFailure(request: ExecuteRequest, error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (failure.name === 'AbortError') {
      return;
    }
    const { code, message } = causeFields(failure);
    this.logger.warn('Plugin request failed at the transport level', {
      plugin: this.config.name,
      hook: request.hook,
      tool: request.payload?.tool,
      error: safeErrorText(failure.message, MAX_LOGGED_ERROR_TEXT_LENGTH),
      ...(code !== undefined && { causeCode: safeErrorText(code, MAX_LOGGED_ERROR_TEXT_LENGTH) }),
      ...(message !== undefined && { causeMessage: safeErrorText(message, MAX_LOGGED_ERROR_TEXT_LENGTH) }),
    });
  }
}

/** The code and message of an error's `cause`, when it has them. */
function causeFields(error: Error): { code?: string; message?: string } {
  const cause = (error as { cause?: unknown }).cause;
  if (!cause || typeof cause !== 'object') {
    return {};
  }
  const { code, message } = cause as { code?: unknown; message?: unknown };
  return {
    ...(typeof code === 'string' && code.length > 0 && { code }),
    ...(typeof message === 'string' && message.length > 0 && { message }),
  };
}

/** The error's message with its cause's code and message, e.g. `fetch failed (UND_ERR_SOCKET: other side closed)`. */
function describeWithCause(error: Error): string {
  const { code, message } = causeFields(error);
  const parts = [code, message].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? `${error.message} (${parts.join(': ')})` : error.message;
}
