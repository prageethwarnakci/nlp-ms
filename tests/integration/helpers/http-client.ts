/**
 * HTTP REST API Client for Integration Tests
 *
 * Provides a simple HTTP client for testing REST API endpoints.
 * Handles request/response formatting and error handling.
 */

import { IncomingMessage } from 'http';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

export interface RestApiResponse {
  success: boolean;
  data?: any;
  error?: {
    code: string;
    message: string;
    details?: any;
  };
  meta?: {
    timestamp: string;
    requestId?: string;
    version: string;
  };
}

export interface HttpClientOptions {
  baseUrl?: string;
  timeout?: number;
  headers?: Record<string, string>;
}

const LOCAL_MCP_BASE_URL = 'http://localhost:3456';
// The ingress of the test cluster. Its host port is NLP_MS_TEST_INGRESS_PORT (default 8180), the setting the runner maps to the
// cluster's port 80, so a hand-run vitest against another test cluster finds it. Under the runner MCP_BASE_URL is set and wins.
export const INGRESS_MCP_BASE_URL = `http://nlp-ms.127.0.0.1.nip.io:${process.env.NLP_MS_TEST_INGRESS_PORT || '8180'}`;

function resolveDefaultBaseUrl(): string {
  if (process.env.MCP_BASE_URL) {
    return process.env.MCP_BASE_URL;
  }

  // Integration tests use ingress when the test kubeconfig is active.
  // Keep localhost as a fallback for ad hoc local use outside the suite.
  if (process.env.KUBECONFIG?.includes('kubeconfig-test.yaml')) {
    return INGRESS_MCP_BASE_URL;
  }

  return LOCAL_MCP_BASE_URL;
}

function resolveTransportUrl(baseUrl: string): { baseUrl: string; hostHeader?: string } {
  try {
    const url = new URL(baseUrl);

    if (url.hostname.endsWith('.nip.io') || url.hostname === 'nip.io') {
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      return {
        baseUrl: `${url.protocol}//127.0.0.1:${port}`,
        hostHeader: url.hostname,
      };
    }

    return { baseUrl };
  } catch {
    return { baseUrl };
  }
}

export class HttpRestApiClient {
  private baseUrl: string;
  private hostHeader?: string;
  private timeout: number;
  private defaultHeaders: Record<string, string>;

  constructor(options: HttpClientOptions = {}) {
    const resolvedTransport = resolveTransportUrl(options.baseUrl || resolveDefaultBaseUrl());
    this.baseUrl = resolvedTransport.baseUrl;
    this.hostHeader = process.env.MCP_HOST || resolvedTransport.hostHeader;
    this.timeout = options.timeout || 1800000; // Default to 30 minutes for integration tests (slower AI providers)
    this.defaultHeaders = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(this.hostHeader ? { Host: this.hostHeader } : {}),
      ...options.headers,
    };
  }

  /**
   * Make GET request to API endpoint
   */
  async get(path: string, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('GET', path, undefined, headers);
  }

  /**
   * Make POST request to API endpoint
   */
  async post(path: string, body?: any, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('POST', path, body, headers);
  }

  /**
   * Make PUT request to API endpoint
   */
  async put(path: string, body?: any, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('PUT', path, body, headers);
  }

  /**
   * Make DELETE request to API endpoint
   */
  async delete(path: string, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('DELETE', path, undefined, headers);
  }

  /**
   * Make a GET request whose request-target is `rawPath` exactly as given.
   *
   * The other methods build a WHATWG `URL` from the path, which resolves `..`
   * and `%2e%2e` dot segments on the client, so the server would never see
   * them. Use this to send a path the server itself has to normalize (issue
   * #345 audit H1: the OpenAPI auth exemption vs the router's normalized path).
   */
  async getRawPath(rawPath: string, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('GET', rawPath, undefined, headers, { rawPath: true });
  }

  /**
   * Make a POST request whose request-target is `rawPath` exactly as given (see getRawPath) and whose body is `rawBody`
   * as given, not JSON-encoded, so it can be a body the server refuses (issue #368: a body that is not valid JSON).
   */
  async postRaw(rawPath: string, rawBody: string, headers?: Record<string, string>): Promise<RestApiResponse> {
    return this.request('POST', rawPath, undefined, headers, { rawPath: true, rawBody });
  }

  /**
   * Make generic HTTP request
   */
  private async request(
    method: string,
    path: string,
    body?: any,
    headers?: Record<string, string>,
    { rawPath = false, rawBody }: { rawPath?: boolean; rawBody?: string } = {}
  ): Promise<RestApiResponse> {
    // With rawPath, `url` only supplies protocol/host/port; the `path` option
    // below takes precedence over the URL's path when Node merges the two, and
    // Node sends it without normalizing it.
    const url = new URL(rawPath ? '/' : path, this.baseUrl);
    const requestHeaders = { ...this.defaultHeaders, ...headers };

    const requestBody = rawBody ?? (body ? JSON.stringify(body) : undefined);
    if (requestBody) {
      requestHeaders['Content-Length'] = Buffer.byteLength(requestBody).toString();
    }

    const options = {
      method,
      headers: requestHeaders,
      ...(rawPath ? { path } : {}),
    };

    return new Promise((resolve, reject) => {
      const client = url.protocol === 'https:' ? https : http;
      const startTime = Date.now();
      let socketAssigned = false;
      let socketTimeoutHandler: (() => void) | null = null;
      let currentSocket: any = null;

      const cleanup = () => {
        // Remove socket timeout listener to prevent memory leak on reused sockets
        if (currentSocket && socketTimeoutHandler) {
          currentSocket.removeListener('timeout', socketTimeoutHandler);
          currentSocket.setTimeout(0); // Disable socket timeout
        }
      };

      // Settle the promise exactly once. The server may reply and close the
      // connection BEFORE a large request body is fully drained (e.g. a 413
      // PAYLOAD_TOO_LARGE: the body cap is rejected up front, the response is
      // sent, then the socket is reset). In that case the full response arrives
      // ('end') and is then followed by an ECONNRESET on the socket — without
      // this guard the late 'error' would clobber the already-received response
      // and spuriously fail the request. First event (end or error) wins.
      let settled = false;
      const req = client.request(url, options, (res: IncomingMessage) => {
        let data = '';

        res.on('data', (chunk) => {
          data += chunk;
        });

        // PRD #647 C4 (CodeRabbit): gate the response-stream error through the
        // SAME one-shot `settled` guard as 'end'/'error'/'timeout' (first wins).
        // If 'end' already settled the promise, a trailing reset on the response
        // stream is benign — ignore it (the post-413 early-close case the F1 test
        // relies on). But if the stream errors BEFORE 'end' (a truncated/aborted
        // response) and the request-level 'error' never fires, the old no-op
        // handler left the promise to hang until the socket timeout. Settling it
        // here as a failure closes that gap.
        res.on('error', (error) => {
          if (settled) return;
          settled = true;
          const elapsed = Date.now() - startTime;
          cleanup();
          reject(
            new Error(
              `Response stream error (connection reset) after ${elapsed}ms: ${error.message} (socket assigned: ${socketAssigned})`
            )
          );
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            const response = this.parseResponse(data, res.statusCode || 500, res.headers);
            resolve(response);
          } catch (error) {
            reject(new Error(`Failed to parse response: ${error}`));
          }
        });
      });

      req.once('socket', (socket) => {
        socketAssigned = true;
        currentSocket = socket;
        // Set timeout on socket directly for more reliable timeout handling
        socket.setTimeout(this.timeout);
        socketTimeoutHandler = () => {
          if (settled) return;
          settled = true;
          const elapsed = Date.now() - startTime;
          cleanup();
          req.destroy();
          reject(new Error(`Socket timeout after ${elapsed}ms (configured: ${this.timeout}ms, socket assigned: true)`));
        };
        socket.once('timeout', socketTimeoutHandler);
      });

      req.setTimeout(this.timeout);

      req.on('error', (error) => {
        // If the full response already arrived ('end' settled the promise), a
        // trailing socket reset is benign — ignore it. Only a reset BEFORE any
        // response is a real failure.
        if (settled) return;
        settled = true;
        const elapsed = Date.now() - startTime;
        cleanup();
        reject(new Error(`Request failed after ${elapsed}ms: ${error.message} (socket assigned: ${socketAssigned})`));
      });

      req.on('timeout', () => {
        if (settled) return;
        settled = true;
        const elapsed = Date.now() - startTime;
        cleanup();
        req.destroy();
        reject(new Error(`Request timeout after ${elapsed}ms (configured: ${this.timeout}ms, socket assigned: ${socketAssigned})`));
      });

      // Keep the whole body in this one write, made with end() before the request has a socket. Node then hands the
      // request to the socket in a single write once it has one (at connect, or on the next tick for a reused
      // keep-alive socket), and libuv sends whatever the kernel does not take at once only after it has read what
      // arrived. So over plain http, which every integration test uses, a response the server sends before closing
      // (an early 413) is read and settles the request ('end') before the failed write of the rest of the body is
      // reported (#349). The https branch is not covered. Writing the body in chunks from JavaScript, e.g. on
      // 'drain', would bring back the race #339 fixed in sendRaw: a chunk written after the server's close fails at
      // once, and Node destroys the socket before it reads the answer.
      // Pinned by tests/unit/ci/integration-http-client-early-answer.test.ts.
      if (requestBody) {
        req.write(requestBody);
      }

      req.end();
    });
  }

  /**
   * Parse HTTP response into standard format
   */
  private parseResponse(data: string, statusCode: number, responseHeaders?: Record<string, any>): RestApiResponse {
    // Handle empty responses
    if (!data.trim()) {
      return {
        success: statusCode >= 200 && statusCode < 300,
        ...(responseHeaders ? { headers: responseHeaders } : {}),
        error: statusCode >= 400 ? {
          code: 'EMPTY_RESPONSE',
          message: `HTTP ${statusCode}: Empty response`,
        } : undefined,
      };
    }

    try {
      const parsed = JSON.parse(data);

      // If already in REST API format, return as-is
      if (typeof parsed === 'object' && 'success' in parsed) {
        return { ...parsed, ...(responseHeaders ? { headers: responseHeaders } : {}) };
      }

      // Wrap raw response in REST API format
      return {
        success: statusCode >= 200 && statusCode < 300,
        data: parsed,
        ...(responseHeaders ? { headers: responseHeaders } : {}),
        error: statusCode >= 400 ? {
          code: 'HTTP_ERROR',
          message: `HTTP ${statusCode}`,
          details: parsed,
        } : undefined,
      };
    } catch (error) {
      // Handle non-JSON responses
      return {
        success: statusCode >= 200 && statusCode < 300,
        data: statusCode < 400 ? data : undefined,
        ...(responseHeaders ? { headers: responseHeaders } : {}),
        error: statusCode >= 400 ? {
          code: 'INVALID_JSON',
          message: `HTTP ${statusCode}: ${data}`,
        } : undefined,
      };
    }
  }

  /**
   * Set base URL for all requests
   */
  setBaseUrl(baseUrl: string): void {
    const resolvedTransport = resolveTransportUrl(baseUrl);
    this.baseUrl = resolvedTransport.baseUrl;
    this.hostHeader = process.env.MCP_HOST || resolvedTransport.hostHeader;
    if (this.hostHeader) {
      this.defaultHeaders.Host = this.hostHeader;
    } else {
      delete this.defaultHeaders.Host;
    }
  }

  /**
   * Get the currently configured base URL.
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Get the Host header value used for virtual-host routing (nip.io ingress).
   * Returns undefined when not needed (e.g. direct localhost access).
   */
  getHostHeader(): string | undefined {
    return this.hostHeader;
  }

  /**
   * Set timeout for all requests
   */
  setTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  /**
   * Add default header for all requests
   */
  setDefaultHeader(name: string, value: string): void {
    this.defaultHeaders[name] = value;
  }
}
