/**
 * Plugin Client for nlp-ms Plugin System
 *
 * HTTP client for communicating with agentic plugins.
 * Handles describe and invoke hooks via POST /execute endpoint.
 *
 * PRD #343: kubectl Plugin Migration
 *
 * GitHub #619 (OpenSpec change authenticate-plugin-execute-calls, design D5): a plugin entry that names an
 * environment variable in `tokenEnvVar` is called with `Authorization: Bearer <the variable's value>`, and the
 * client never lets that value reach an error, a log line, stored metadata or a returned value. A request
 * with no `tokenEnvVar` behaves, and words its errors, as before.
 *
 * GitHub #646 (OpenSpec change add-plugin-tls, design D6): an entry that names a CA bundle in `caCertFile` is sent
 * over TLS verified against that bundle (./plugin-https), and never any other way.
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
import { isHttpsUrl, postOverTls, readCaBundle } from './plugin-https';

/**
 * Error thrown when plugin communication fails
 */
export class PluginClientError extends Error {
  /**
   * `status` is the HTTP status of the answer when there was one. Callers that need it read this field and
   * never parse the message (GitHub #619): the message of a credentialed request is fixed text.
   */
  constructor(
    message: string,
    public readonly pluginName: string,
    public readonly pluginUrl: string,
    public readonly cause?: Error,
    public readonly status?: number
  ) {
    super(message);
    this.name = 'PluginClientError';
  }
}

/** Why the credential variable cannot be used: not set (or empty), or set to a value that is not a valid token. */
export type PluginCredentialProblem = 'unset' | 'invalid';

/**
 * The variable named by `tokenEnvVar` cannot supply a token, so no request was sent (GitHub #619). It carries
 * the variable's NAME, which is the operator's configuration, and never the value: the message is fixed text.
 */
export class PluginCredentialError extends PluginClientError {
  constructor(
    message: string,
    pluginName: string,
    pluginUrl: string,
    public readonly variable: string,
    public readonly problem: PluginCredentialProblem
  ) {
    super(message, pluginName, pluginUrl);
  }
}

/**
 * The plugin's certificate failed verification, or what answered does not speak TLS (GitHub #646). `code` is a literal of
 * TRANSPORT_ERROR_CODES, never text of the answering side.
 */
export class PluginTlsError extends PluginClientError {
  constructor(
    message: string,
    pluginName: string,
    pluginUrl: string,
    public readonly code: string,
    cause?: Error
  ) {
    super(message, pluginName, pluginUrl, cause);
  }
}

/** The CA bundle of the entry cannot be read or holds no certificate, so no request was sent (GitHub #646). */
export class PluginCaBundleError extends PluginClientError {
  constructor(
    message: string,
    pluginName: string,
    pluginUrl: string,
    public readonly caCertFile: string
  ) {
    super(message, pluginName, pluginUrl);
  }
}

/** What an error name or a cause code is written as when it is not in its table (design D5 route 4). */
export const TRANSPORT_UNKNOWN = 'UNKNOWN';

/**
 * The error names a credentialed transport failure can carry. The name of a rejected fetch is an arbitrary
 * string, so it is looked up here and the table's own literal is written, never the input.
 */
export const TRANSPORT_ERROR_NAMES: readonly string[] = ['TypeError', 'AbortError', 'TimeoutError', 'Error'];

/** The cause codes a credentialed transport failure can carry, looked up the same way as the names. */
export const TRANSPORT_ERROR_CODES: readonly string[] = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  // Certificate and TLS failures (GitHub #646). The two `TLS_` literals stand for Node's longer codes (transportCode).
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_SIGNATURE_FAILURE',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'EPROTO',
  'TLS_LEAF_UNVERIFIED',
  'TLS_ISSUER_UNKNOWN',
];

/** The codes of TRANSPORT_ERROR_CODES that are certificate or TLS failures: a discovery that meets one is warned about. */
const TLS_ERROR_CODES: readonly string[] = TRANSPORT_ERROR_CODES.slice(TRANSPORT_ERROR_CODES.indexOf('SELF_SIGNED_CERT_IN_CHAIN'));

/**
 * The messages of a credentialed request (design D5). Each is fixed text, or fixed text around a number, a
 * variable's name or a table literal, so none can hold text from the answering side. No literal here, and no
 * message these builders assemble, contains a run of 32 or more consecutive visible ASCII characters (the
 * fixed words are separated by spaces), so none can contain a valid token (32 or more such characters); a
 * unit test measures the literals of this file and the output of every builder at its worst-case input.
 */
export const CREDENTIALED_MESSAGES = {
  httpStatus: (status: number): string => `Plugin returned HTTP ${status}`,
  unreadable: 'Plugin returned an unreadable response',
  credentialInResponse: 'Plugin returned a response that contains the credential',
  credentialUnset: (variable: string): string => `Plugin credential variable ${variable} is not set or is empty`,
  credentialInvalid: (variable: string): string =>
    `Plugin credential variable ${variable} is not a valid token, it needs 32 or more visible ASCII characters`,
  transportFailure: (name: string, code: string): string => `Failed to communicate with plugin (${name}: ${code})`,
  timeout: (milliseconds: number): string => `Plugin request timed out after ${milliseconds}ms`,
  // The two refusals of an entry with a CA bundle (GitHub #646), with or without a token. Nothing is sent after either.
  caBundleUnusable: 'Plugin CA bundle cannot be read or holds no certificate',
  caBundleNeedsHttps: 'Plugin entry has a CA bundle but its URL is not https',
} as const;

/** The smallest token the plugin accepts, and the client sends (design D3 and D5 route 3). */
const MIN_TOKEN_LENGTH = 32;

/** Visible ASCII, 0x21 to 0x7E: no space, no control character, no DEL, nothing outside ASCII. */
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/** How deep a credentialed answer may nest before it is treated as unreadable (design D5 route 5). */
const MAX_ANSWER_DEPTH = 64;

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
   * The token of this request, or undefined when the plugin entry has no `tokenEnvVar` (design D5). The value
   * is read from the environment at each request and is never held in the config or the client, so it is in no
   * structure that is logged. It is trimmed (a Secret made from a file ends in a newline, which `Headers`
   * would strip from the wire, so the plugin compares the trimmed value too) and must then be 32 or more
   * visible ASCII characters. A variable that is unset, empty or invalid fails the request here, before any
   * network call, with an error built from fixed text that names the variable and never holds the value.
   */
  private resolveCredential(): string | undefined {
    const variable = this.config.tokenEnvVar;
    if (variable === undefined) {
      return undefined;
    }
    const name = typeof variable === 'string' ? variable : '';
    const value = name === '' ? undefined : process.env[name];
    const token = typeof value === 'string' ? value.trim() : '';
    if (token === '') {
      throw new PluginCredentialError(
        CREDENTIALED_MESSAGES.credentialUnset(name),
        this.config.name,
        this.config.url,
        name,
        'unset'
      );
    }
    if (token.length < MIN_TOKEN_LENGTH || !VISIBLE_ASCII.test(token)) {
      throw new PluginCredentialError(
        CREDENTIALED_MESSAGES.credentialInvalid(name),
        this.config.name,
        this.config.url,
        name,
        'invalid'
      );
    }
    return token;
  }

  /**
   * The CA bundle of this request, or undefined when the entry has no `caCertFile` (GitHub #646). Read at each request, so a
   * replaced bundle is used by the next one. A URL that is not https, or a bundle that cannot be used, fails the request
   * here, before any network call.
   */
  private async resolveCaBundle(executeUrl: string): Promise<string | undefined> {
    const path = this.config.caCertFile;
    if (path === undefined) {
      return undefined;
    }
    if (!isHttpsUrl(executeUrl)) {
      throw new PluginClientError(CREDENTIALED_MESSAGES.caBundleNeedsHttps, this.config.name, this.config.url);
    }
    const ca = await readCaBundle(path);
    if (ca === undefined) {
      throw new PluginCaBundleError(CREDENTIALED_MESSAGES.caBundleUnusable, this.config.name, this.config.url, path);
    }
    return ca;
  }

  /**
   * Execute a request to the plugin's /execute endpoint
   *
   * A request with a credential (`tokenEnvVar`) closes the routes by which the answering side, or the platform's
   * own messages, could put the token into an error or a log (design D5, routes 1 to 5), and it does not follow a
   * redirect, so the token goes only to the plugin's own endpoint (R-001); a request without one behaves as it
   * always did.
   */
  private async execute<T>(request: ExecuteRequest): Promise<T> {
    const executeUrl = `${this.config.url}/execute`;
    const credentialed = this.config.tokenEnvVar !== undefined;

    // One timer for the whole exchange. fetch() resolves at the response headers, so the timer is cleared
    // only when this method ends, after the body has been read (GitHub issue #647).
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const token = this.resolveCredential();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token !== undefined) {
        headers.Authorization = `Bearer ${token}`;
      }

      const ca = await this.resolveCaBundle(executeUrl);
      const init = {
        method: 'POST' as const,
        headers,
        body: JSON.stringify(request),
        signal: controller.signal,
        // R-001: the plugin never redirects, so a redirect is a misconfigured proxy or something answering in
        // its place, and `fetch` would forward the bearer header to a redirect on the same origin. With
        // 'error' the fetch rejects and route 4 reports it with fixed text; the Location is never requested.
        // A request without a credential keeps the default (follow), so old configs do not change. Over
        // `postOverTls` no redirect is followed at all.
        ...(token !== undefined && { redirect: 'error' as const }),
      };

      let response: Response;
      try {
        response = ca === undefined ? await fetch(executeUrl, init) : await postOverTls(executeUrl, { ...init, ca });
      } catch (error) {
        // A-010: a fetch that rejected may still hold its connection, with a response body that is unread (on Node 24
        // undici does that for a redirect it refuses, when the body is large or never ends, until the peer closes).
        // Aborting the request's own signal releases it. It comes first, so that nothing the logging does can skip it.
        controller.abort();
        this.logTransportFailure(request, error, credentialed);
        throw error;
      }

      if (!response.ok) {
        if (credentialed) {
          // Route 1: the body is never read, so none of it can reach a message, and cancelling it releases the connection.
          discardBody(response);
          throw new PluginClientError(
            CREDENTIALED_MESSAGES.httpStatus(response.status),
            this.config.name,
            this.config.url,
            undefined,
            response.status
          );
        }
        const errorText = await response.text().catch(() => 'Unknown error');
        throw new PluginClientError(
          `Plugin returned HTTP ${response.status}: ${errorText}`,
          this.config.name,
          this.config.url,
          undefined,
          response.status
        );
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch (error) {
        // A read that the timer aborted is not a parse failure: it falls through and is reported as the timeout.
        if (credentialed && !controller.signal.aborted) {
          // Route 2: the parser's message quotes the start of the body, so neither it nor the error is kept.
          throw new PluginClientError(CREDENTIALED_MESSAGES.unreadable, this.config.name, this.config.url);
        }
        throw error;
      }

      if (token !== undefined) {
        this.refuseAnswerWithCredential(data, token);
      }
      return data as T;
    } catch (error) {
      if (error instanceof PluginClientError) {
        throw error;
      }

      if (credentialed) {
        throw this.credentialedFailure(error);
      }

      const cause = error instanceof Error ? error : new Error(String(error));

      if (cause.name === 'AbortError') {
        throw new PluginClientError(
          CREDENTIALED_MESSAGES.timeout(this.timeout),
          this.config.name,
          this.config.url,
          cause
        );
      }

      // The message is logged by callers (plugin discovery logs it as is), and the cause or fetch's own
      // message can carry a credential (a proxy URL, a URL with user info), so it is bounded and
      // redacted like every logged exception text (review CR-001). The raw error stays in `cause`.
      const message = `Failed to communicate with plugin: ${safeErrorText(describeWithCause(cause), MAX_LOGGED_ERROR_TEXT_LENGTH)}`;
      const code = transportCode(cause);
      if (TLS_ERROR_CODES.includes(code)) {
        throw new PluginTlsError(message, this.config.name, this.config.url, code, cause);
      }
      throw new PluginClientError(message, this.config.name, this.config.url, cause);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Route 5 (design D5): detect and refuse, never rewrite. One pass over the parsed answer of a credentialed
   * request, `describe` and `invoke` alike, before it is returned, stored or logged by anyone. It reads no
   * field by name, so an answer of an unexpected shape cannot cause an unsafe access. When any string value
   * or object key holds the token or its percent-encoded, base64 or base64url form the call fails with a fixed
   * error and one warning that names the plugin and nothing from the answer; an answer nested deeper than
   * MAX_ANSWER_DEPTH is unreadable. An answer that is clean is returned exactly as parsed.
   */
  private refuseAnswerWithCredential(answer: unknown, token: string): void {
    const verdict = inspectAnswer(answer, credentialForms(token), 1);
    if (verdict === 'credential') {
      this.logger.warn('Plugin answer refused because it repeats the credential', { plugin: this.config.name });
      throw new PluginClientError(CREDENTIALED_MESSAGES.credentialInResponse, this.config.name, this.config.url);
    }
    if (verdict === 'too-deep') {
      throw new PluginClientError(CREDENTIALED_MESSAGES.unreadable, this.config.name, this.config.url);
    }
  }

  /**
   * Route 4 (design D5): the error of a credentialed request that failed before an answer was read. Its name and
   * its cause's code are looked up in finite tables and the table's own literal is written, `UNKNOWN` for
   * anything else, and no raw cause is attached: a name, a code, a message or a cause of a rejected fetch is
   * arbitrary text and can be the token.
   */
  private credentialedFailure(error: unknown): PluginClientError {
    const name = tableLiteral(TRANSPORT_ERROR_NAMES, readName(error));
    if (name === 'AbortError') {
      return new PluginClientError(CREDENTIALED_MESSAGES.timeout(this.timeout), this.config.name, this.config.url);
    }
    const code = transportCode(error);
    const message = CREDENTIALED_MESSAGES.transportFailure(name, code);
    return TLS_ERROR_CODES.includes(code)
      ? new PluginTlsError(message, this.config.name, this.config.url, code)
      : new PluginClientError(message, this.config.name, this.config.url);
  }

  /**
   * Log a request that got no HTTP response (GitHub issue #371). fetch's own message is only
   * "fetch failed"; the low-level reason (e.g. UND_ERR_SOCKET "other side closed", ECONNRESET,
   * ECONNREFUSED) is in its `cause`, so log that too. A timeout is reported by execute() itself.
   * Both texts go through safeErrorText, bounded and redacted, like every logged exception text:
   * Node's fetch rejects a URL with user info with a message that is the whole URL, password included.
   *
   * A credentialed request logs the two table literals of route 4 and no message text (GitHub #619): the
   * free-text `causeMessage` is lost for it, and the code names the same condition.
   *
   * No retry here: which plugin tools are safe to send twice is the plugin's knowledge, and the
   * plugin retries its own idempotent Qdrant reads (packages/agentic-tools/src/qdrant/transport-retry.ts).
   */
  private logTransportFailure(request: ExecuteRequest, error: unknown, credentialed: boolean): void {
    if (credentialed) {
      const errorName = tableLiteral(TRANSPORT_ERROR_NAMES, readName(error));
      if (errorName === 'AbortError') {
        return;
      }
      this.logger.warn('Plugin request failed at the transport level', {
        plugin: this.config.name,
        hook: request.hook,
        tool: request.payload?.tool,
        errorName,
        causeCode: transportCode(error),
      });
      return;
    }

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

/**
 * Release the connection of an answer whose body is not read. Never throws and never waits: a body that cannot
 * be cancelled is not read either way.
 */
function discardBody(response: Response): void {
  try {
    Promise.resolve(response.body?.cancel()).catch(() => undefined);
  } catch {
    // The body is unread either way.
  }
}

/** The table's own literal that equals the candidate, `UNKNOWN` when none does: the candidate is never written. */
function tableLiteral(table: readonly string[], candidate: unknown): string {
  return table.find((literal) => literal === candidate) ?? TRANSPORT_UNKNOWN;
}

/**
 * The table's literal for the cause code of a thrown value. Node's two most likely verification codes make 32 or more
 * visible characters in a message, which no fixed text of this client may hold, so each has a shorter literal of its own.
 */
function transportCode(error: unknown): string {
  const code = readCauseCode(error);
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return 'TLS_LEAF_UNVERIFIED';
  }
  if (typeof code === 'string' && code.startsWith('UNABLE_TO_GET_ISSUER_CERT')) {
    return 'TLS_ISSUER_UNKNOWN';
  }
  return tableLiteral(TRANSPORT_ERROR_CODES, code);
}

/** The `name` of a thrown value, whatever it is; undefined when it has none or reading it throws. */
function readName(error: unknown): unknown {
  try {
    return typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  } catch {
    return undefined;
  }
}

/** The `code` of the `cause` of a thrown value; undefined when there is none or reading it throws. */
function readCauseCode(error: unknown): unknown {
  try {
    const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
    return typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

/** The token and the three encodings the client refuses to carry in an answer (design D5 route 5). */
function credentialForms(token: string): string[] {
  return [
    ...new Set([
      token,
      encodeURIComponent(token),
      Buffer.from(token, 'utf8').toString('base64'),
      Buffer.from(token, 'utf8').toString('base64url'),
    ]),
  ];
}

type AnswerVerdict = 'clean' | 'credential' | 'too-deep';

/**
 * Walk a parsed answer without reading any field by name: every string value and every object key is checked
 * for the forms of the credential. A container at `depth` above MAX_ANSWER_DEPTH (the answer itself is level 1)
 * stops the walk, so a very deep answer, or a cyclic one, costs a bounded number of steps.
 */
function inspectAnswer(value: unknown, forms: readonly string[], depth: number): AnswerVerdict {
  if (typeof value === 'string') {
    return forms.some((form) => value.includes(form)) ? 'credential' : 'clean';
  }
  if (value === null || typeof value !== 'object') {
    return 'clean';
  }
  if (depth > MAX_ANSWER_DEPTH) {
    return 'too-deep';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const verdict = inspectAnswer(item, forms, depth + 1);
      if (verdict !== 'clean') {
        return verdict;
      }
    }
    return 'clean';
  }
  for (const [key, item] of Object.entries(value)) {
    if (forms.some((form) => key.includes(form))) {
      return 'credential';
    }
    const verdict = inspectAnswer(item, forms, depth + 1);
    if (verdict !== 'clean') {
      return verdict;
    }
  }
  return 'clean';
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
