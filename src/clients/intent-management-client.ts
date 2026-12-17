/**
 * IC-MS / ID-MS HTTP Client
 *
 * Executes dispatch requests against IC-MS (intentManagement) or ID-MS (intentDefinition).
 * Simple bearer token auth (no NGW wrapping yet).
 *
 * Handles:
 * - ETag read-then-write pattern (GET to fetch ETag, PATCH/PUT with If-Match)
 * - Error interpretation (412/428/422/5xx → outcome codes)
 * - Response body parsing (JSON)
 */

import { DispatchRequest, isTargetIdPathSegment } from '../tools/operation-dispatcher';

export interface ClientOptions {
  /**
   * IC-MS/ID-MS base URL (e.g. http://stub-ic-ms.stub-services.svc.cluster.local:3000). Required: there is no default, so a
   * missing one is never sent to whatever listens on a local port (OpenSpec change dispatch-fail-closed-and-report-reads,
   * GitHub issue #328). dispatchIntent refuses a dispatch whose service has none before it builds anything.
   */
  baseUrl: string;
  bearerToken?: string;            // Authorization Bearer token
  timeoutMs?: number;              // Request timeout (default: 30s)
}

export interface ExecutionResult {
  status: number;
  body?: unknown;
  etag?: string;
  error?: string;
}

/**
 * Execute a dispatch request against IC-MS/ID-MS.
 * Returns the HTTP response (status, body, ETag if present).
 * Throws, before any URL is built or anything is sent, when the base URL is missing or empty: every status this function returns
 * is an HTTP answer the caller interprets, and a missing base URL is not one (issue #328).
 */
export async function executeRequest(
  request: DispatchRequest,
  options: ClientOptions
): Promise<ExecutionResult> {
  if (!options?.baseUrl) {
    throw new TypeError('executeRequest needs a base URL (IC_MS_BASE_URL or ID_MS_BASE_URL); nothing was sent.');
  }
  const url = `${options.baseUrl}${request.path}`;
  const timeout = options.timeoutMs || 30000;

  const headers = {
    ...request.headers,
    ...(options.bearerToken && !request.headers.Authorization
      ? { Authorization: `Bearer ${options.bearerToken}` }
      : {}),
  };

  try {
    const response = await fetch(url, {
      method: request.method,
      headers,
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      signal: AbortSignal.timeout(timeout),
    });

    const contentType = response.headers.get('content-type');
    const body = contentType?.includes('application/json')
      ? await response.json().catch(() => undefined)
      : await response.text();

    return {
      status: response.status,
      body,
      etag: response.headers.get('etag') || undefined,
    };
  } catch (error) {
    return {
      status: 500,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Interpret an HTTP response as a dispatch outcome.
 * Maps HTTP status codes to semantic outcomes per the design doc.
 */
export function interpretResponse(
  httpStatus: number,
  response: ExecutionResult,
  _operationClass: string
): { outcome: 'dispatched' | 'rejected' | 'submission_uncertain'; message?: string } {
  switch (httpStatus) {
    case 200:
    case 201:
    case 202:
    case 204:
      return { outcome: 'dispatched' };

    case 412:
      // Precondition Failed (ETag mismatch) — expected for concurrent edits
      return { outcome: 'submission_uncertain', message: 'ETag mismatch — resource was modified, retry after re-fetch' };

    case 428:
      // Precondition Required (missing If-Match) — should never happen if dispatcher is correct
      return { outcome: 'submission_uncertain', message: 'Bug: IC-MS requires If-Match but dispatcher did not provide it' };

    case 422:
      // Unprocessable Entity (semantic validation failed downstream)
      return { outcome: 'rejected', message: `IC-MS semantic validation failed: ${response.body}` };

    case 400:
    case 401:
    case 403:
    case 404:
      // Client errors
      return { outcome: 'rejected', message: `Client error: ${httpStatus} ${response.body}` };

    case 500:
    case 502:
    case 503:
    case 504:
      // Server errors — don't auto-retry creates (no idempotency key)
      return { outcome: 'submission_uncertain', message: `Server error: ${httpStatus}. Caller must decide retry.` };

    default:
      return { outcome: 'submission_uncertain', message: `Unexpected status: ${httpStatus}` };
  }
}

/**
 * Execute the ETag read-then-write pattern for conditional operations (PATCH/PUT).
 * 1. GET the resource to fetch its ETag
 * 2. PATCH/PUT with If-Match header
 * 3. On 412, re-fetch and allow retry
 */
export async function executeConditionalRequest(
  request: DispatchRequest,
  options: ClientOptions
): Promise<ExecutionResult> {
  // The path must end in one resource id segment, exactly as the dispatcher's path builder writes it (encodeURIComponent, never
  // `.` or `..`): an id with `_` or `.`, or one that needed encoding, is accepted, and anything the builder cannot have written
  // is refused before any request (OpenSpec change close-dispatch-target-id-gaps, issue #284).
  const idMatch = /\/(?:intent|intentSpecification)\/(?:draft\/)?([^/]*)$/.exec(request.path);
  if (!idMatch || !isTargetIdPathSegment(idMatch[1])) {
    return { status: 400, error: 'Could not extract resource ID from path' };
  }

  // Step 1: GET to fetch ETag
  const getRequest: DispatchRequest = {
    method: 'GET',
    path: request.path,
    headers: request.headers,
  };

  const getResult = await executeRequest(getRequest, options);
  if (getResult.status !== 200) {
    return { status: getResult.status, error: `Failed to fetch resource for ETag: ${getResult.error}` };
  }

  if (!getResult.etag) {
    return { status: 500, error: 'Resource returned no ETag — cannot proceed with conditional update' };
  }

  // Step 2: PATCH/PUT with If-Match
  const updateRequest: DispatchRequest = {
    ...request,
    headers: {
      ...request.headers,
      'If-Match': getResult.etag,
    },
  };

  const updateResult = await executeRequest(updateRequest, options);

  // Step 3: On 412, signal that caller should retry (after re-resolving or re-fetching)
  if (updateResult.status === 412) {
    return { status: 412, error: 'ETag mismatch — resource was modified concurrently. Retry after re-fetch.' };
  }

  return updateResult;
}
