/**
 * Operation Dispatcher — M3 dispatch half (side-effecting)
 *
 * Executes a classified operation (from M1 resolve) against IC-MS/ID-MS.
 * Pure routing + request building; actual HTTP client is separate.
 *
 * Safety-class routing (from catalogue):
 *   - create (POST): no idempotency key, no auto-retry, confirm required
 *   - conditional (PATCH/PUT): needs an ETag via If-Match; this module builds
 *     the request but does not fetch the ETag itself or handle 412/428 --
 *     the caller (MCP tool) does the GET-then-PATCH round trip (see
 *     dispatchConditional's own comment)
 *   - read (GET): straightforward, no confirmation needed
 *   - destructive (DELETE): always confirmation, If-Match; requires any
 *     target id (intentId or draftId) -- not restricted to drafts only
 *
 * Dry-run mode: build the request, return it, don't execute (safe preview).
 * Real dispatch: build + execute (requires confirmation token for writes).
 */

import { IntentOperation, OperationClassification, OperationTarget } from './operation-classifier';
import { getOperationMeta } from './operation-catalogue';

// ── Confirmation body ────────────────────────────────────────────────────────

/** The exact shape signed/verified by confirmation-tokens.ts. Building it from
 *  a single function guarantees the resolve-side gate (intent-resolution.ts)
 *  and any dispatch-side bootstrap (dispatch-intent.ts's override path) always
 *  sign/verify over an identical body for the same operation. */
export interface ConfirmationBody {
  method: string;
  path: string;
  operation: IntentOperation;
  requestBody?: unknown;
  target?: OperationTarget;
}

export function buildConfirmationBody(
  operation: OperationClassification,
  requestBody: unknown
): ConfirmationBody {
  const opMeta = getOperationMeta(operation.operation);
  const target = operation.target;
  // The ids are the ones the dispatcher fills the same path with (pathIds and fillPath below), so the
  // path that is signed and shown for confirmation is the path that is dispatched. classifyOperation
  // extracts submitExistingDraft's id into target.draftId (not target.intentId), which is why
  // {id} must consider it too (cross-agent review CR-006, 2026-07-28). fillPath encodes the id and throws TargetIdPathError for
  // one that cannot be a path segment (issue #276), so no body, and no token, is ever made for such a path: resolveIntent's
  // gate turns the throw into "not dispatch-ready", and dispatchIntent refuses such a target before it calls this. A target that
  // names no id signs the empty segment, as before; dispatchIntent refuses such a target before it calls this too.
  return {
    method: (opMeta?.method || 'POST').toUpperCase(),
    path: fillPath(DEFAULT_BASE_PATH, opMeta?.path || '', target),
    operation: operation.operation,
    requestBody,
    target,
  };
}

// ── One path builder ─────────────────────────────────────────────────────────

const DEFAULT_BASE_PATH = '/intentManagement/v5';

/**
 * The id a catalogue path's one placeholder ({id} or {draftId}) is filled with: the first of id, draftId, intentId, specId
 * that the target carries. Both buildConfirmationBody (the path that is signed) and the dispatcher
 * (the path that is sent) use it, through pathIds, so they cannot disagree about which id a target with several ids,
 * or an id under another label, stands for. The report reads' paths, which name the intent as {intentId}, are filled by
 * pathIds from the key of each placeholder's own name instead (issue #328).
 */
export function targetIdOf(target: OperationTarget | undefined): string | undefined {
  return target?.id || target?.draftId || target?.intentId || target?.specId;
}

/** The placeholders a catalogue path can take: one target id ({id} or {draftId}), or the report reads' {intentId} and {id}. */
const PATH_PLACEHOLDERS = /\{(id|draftId|intentId)\}/g;

/**
 * Which id fills each placeholder of `template`, in the order the template names them (OpenSpec change
 * dispatch-fail-closed-and-report-reads, issue #328). In a path that names the intent as {intentId} (the report reads,
 * `/intent/{intentId}/intentReport` and `/intent/{intentId}/intentReport/{id}`), each placeholder takes the target key of its own
 * name: {intentId} target.intentId and {id} target.id, the report id. targetIdOf would fill {id} with the intent id when the target
 * names no report id, which names a report nobody asked for. In every other path, the one placeholder takes targetIdOf's id, as
 * before. fillPath, targetIdPathProblem and targetIdMissing all read this, so the path that is built, the id that is checked and
 * the id that is asked for are the same. The ids are returned as the target holds them (any JSON value); a template with no
 * placeholder gives none.
 */
function pathIds(template: string, target: unknown): Array<[placeholder: string, id: unknown]> {
  const ids = target !== null && typeof target === 'object' ? (target as Record<string, unknown>) : undefined;
  const placeholders = [...template.matchAll(PATH_PLACEHOLDERS)].map((match) => match[1]);
  if (placeholders.includes('intentId')) return placeholders.map((name) => [name, ids?.[name]]);
  const id: unknown = targetIdOf(ids as OperationTarget | undefined);
  return placeholders.map((name) => [name, id]);
}

// ── A target id as one path segment (OpenSpec change encode-target-ids-in-dispatch-path, issue #276) ──

/** Why a target id cannot fill a catalogue path placeholder. Fixed vocabulary: it is what a log line and an error name. */
export type TargetIdPathProblem = 'not_a_string' | 'dot_segment' | 'unpaired_surrogate';

/** What dispatchIntent and dispatchOperation tell the caller when the target id cannot fill the path. Names no id. */
export const INVALID_TARGET_ID_MESSAGE =
  'The target id cannot be used in the request path: an id must be a well-formed string, and not "." or "..". ' +
  'Resolve the intent again with the id of the resource to act on.';

/** Thrown by fillPath instead of building a path from an id that cannot be one segment. The message names the problem, never the id. */
export class TargetIdPathError extends Error {
  constructor(readonly problem: TargetIdPathProblem) {
    super(`The target id cannot fill the request path (${problem}).`);
    this.name = 'TargetIdPathError';
  }
}

/**
 * The id as one path segment, or why it cannot be one. encodeURIComponent leaves only unreserved characters and `!*'()` as
 * they are, so the segment carries no `/`, `?`, `#`, `%` sequence, tab, newline, `$` or `{` of its own; every id resolveIntent
 * writes (the deterministic extractor's, and #273's AI shape) is unreserved already and comes back unchanged. Encoding cannot
 * help with `.` and `..`: the URL parser resolves them, and their `%2e` spellings, as dot segments. A value that is not a string
 * has no id text of its own, and encodeURIComponent throws on an unpaired surrogate. The empty string is "no id" (the empty
 * segment buildConfirmationBody signs for a target with no id) and encodes to itself.
 */
function pathSegmentOf(id: unknown): { segment: string } | { problem: TargetIdPathProblem } {
  if (typeof id !== 'string') return { problem: 'not_a_string' };
  if (id === '.' || id === '..') return { problem: 'dot_segment' };
  try {
    return { segment: encodeURIComponent(id) };
  } catch {
    return { problem: 'unpaired_surrogate' };
  }
}

/**
 * Why the target cannot fill the catalogue path of `operation`, or undefined when it can: the operation is not catalogued, its
 * path takes no placeholder, or every id pathIds gives it is either absent (an empty or falsy id is "no id", which
 * targetIdMissing reports) or one path segment. dispatchIntent and dispatchOperation ask this before anything builds a path, so a
 * refusal is a controlled INVALID_TARGET_ID and fillPath's throw is never reached from them.
 */
export function targetIdPathProblem(operation: string, target: unknown): TargetIdPathProblem | undefined {
  const template = getOperationMeta(operation as IntentOperation)?.path;
  if (!template) return undefined;
  for (const [, id] of pathIds(template, target)) {
    if (!id) continue;
    const filled = pathSegmentOf(id);
    if ('problem' in filled) return filled.problem;
  }
  return undefined;
}

/**
 * Whether `segment` is exactly what fillPath writes for some target id: it decodes, and encoding the decoded id again gives the
 * same segment back (so it is not `.`, `..`, a percent-encoded dot, an unnecessary or lower-case escape, a malformed escape or a
 * raw character encoding would escape), and it is not empty. The HTTP client checks the path of a conditional request with it
 * (OpenSpec change close-dispatch-target-id-gaps, issue #284), so an id the dispatcher lets through is never refused there after
 * the confirmation token was issued, and the rule of what one id segment is stays here, beside pathSegmentOf.
 */
export function isTargetIdPathSegment(segment: string): boolean {
  if (segment === '') return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return false;
  }
  const filled = pathSegmentOf(decoded);
  return 'segment' in filled && filled.segment === segment;
}

/**
 * What dispatchIntent and dispatchOperation tell the caller when the operation's path takes an id the target does not name. It names
 * every key targetIdOf reads, in its order, and the report reads' two keys (issue #328).
 */
export const MISSING_TARGET_ID_MESSAGE =
  'The operation needs the id of the resource to act on, and the target does not name it. A target names its id as target.id, ' +
  'target.draftId, target.intentId or target.specId; the intent report reads take the intent id as target.intentId, and ' +
  'getIntentReport also the report id as target.id. Resolve the intent again with the id.';

/**
 * Whether the catalogue path of `operation` takes a placeholder whose id the target does not name (pathIds gives no id for it: no
 * target, or an empty or falsy value). For a path with one placeholder that is "targetIdOf finds no id under any key"; for a report
 * read it is a missing target.intentId, or a missing target.id for getIntentReport. dispatchIntent asks this before it builds or
 * signs a confirmation body, so no token is issued for a request that would be refused with MISSING_TARGET_ID (issue #284,
 * cross-agent review CR-001), dispatchOperation before it routes, and resolveIntent's TARGET_ID_REQUIRED renegotiation (issue #328).
 */
export function targetIdMissing(operation: string, target: unknown): boolean {
  const template = getOperationMeta(operation as IntentOperation)?.path;
  if (!template) return false;
  return pathIds(template, target).some(([, id]) => !id);
}

/**
 * A catalogue path placeholder fillPath does not fill: anything other than {id}, {draftId} and {intentId}. No catalogue path has
 * one since the report reads became dispatchable (issue #328); the check stays so that a future one is refused, never sent.
 */
const UNFILLED_PLACEHOLDER = /\{(?!(?:id|draftId|intentId)\})[^{}]+\}/;

/** What dispatchOperation tells the caller of an operation whose path has a placeholder no target id fills. */
export const UNSUPPORTED_OPERATION_MESSAGE =
  'This operation cannot be dispatched through nlp-ms: its path takes an id that a dispatch target cannot carry. ' +
  'Call IC-MS or ID-MS directly for it.';

/**
 * The one place a catalogue path template becomes a concrete path. Each placeholder is filled with the id pathIds gives it,
 * encoded, so it fills exactly one segment; an id that cannot be one segment throws TargetIdPathError instead of being built into a
 * path. An absent id (empty or falsy) fills the empty segment, which is what buildConfirmationBody signs for a target with no id;
 * the dispatcher refuses such a target before it builds a request. A template with no placeholder is returned as it is, whatever
 * the target. `replace` is given a function so that nothing in a segment is ever read as a replacement pattern, and an encoded
 * segment has no `{` of its own, so filling one placeholder never creates another.
 */
function fillPath(basePath: string, template: string, target: unknown): string {
  let path = `${basePath}${template}`;
  for (const [placeholder, id] of pathIds(template, target)) {
    const filled = pathSegmentOf(id || '');
    if ('problem' in filled) throw new TargetIdPathError(filled.problem);
    path = path.replace(`{${placeholder}}`, () => filled.segment);
  }
  return path;
}

// ── Binding a request to the signed confirmation body ────────────────────────

/** The parts of a confirmation body that decide what is sent, in the order they are reported. */
export type ConfirmationPart = 'method' | 'path' | 'operation' | 'requestBody' | 'target';
const CONFIRMATION_PARTS: readonly ConfirmationPart[] = ['method', 'path', 'operation', 'requestBody', 'target'];

// The replacer confirmation-tokens.ts's signConfirmation uses: null object members are left out of the
// signed text. Kept identical on purpose; operation-dispatcher-signed-body.test.ts signs a body and its
// canonical form and requires the same token, so a drift in either one fails.
const dropNull = (_key: string, value: unknown) => (value === null ? undefined : value);

/**
 * The confirmation body as the token signature sees it: the parse of the exact JSON text that was
 * signed. A member the signature does not cover (a null) is not in it, so it can be verified and
 * executed as one object and nothing the signature ignores can reach the request. Key order is kept,
 * because the signed text has it. Throws when the value has no JSON form.
 */
export function canonicalConfirmationBody(body: unknown): ConfirmationBody {
  const text = JSON.stringify(body, dropNull);
  if (text === undefined) throw new Error('The confirmation body has no JSON form.');
  return JSON.parse(text) as ConfirmationBody;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, member]) => [key, sortKeys(member)])
    );
  }
  return value;
}

/**
 * A value reduced to what the signature sees of it, with object keys in a fixed order; undefined when it has no JSON form.
 * Exported as the canonical form the dispatch verdict digests a request body and target ids in (dispatch-verdict.ts), so
 * the verdict ignores exactly what the confirmation comparison ignores (key order and null members).
 */
export function comparable(value: unknown): string | undefined {
  const text = JSON.stringify(value, dropNull);
  return text === undefined ? undefined : JSON.stringify(sortKeys(JSON.parse(text)));
}

function partOf(body: unknown, part: ConfirmationPart): unknown {
  return body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[part] : undefined;
}

/**
 * Which parts differ between two confirmation bodies, in the order of ConfirmationPart. Object key
 * order and null members do not count (the signature ignores null members, and a posted result can
 * legitimately differ in key order); array order and every value do.
 */
export function differingConfirmationParts(signed: unknown, other: unknown): ConfirmationPart[] {
  return CONFIRMATION_PARTS.filter((part) => comparable(partOf(signed, part)) !== comparable(partOf(other, part)));
}

/**
 * Which parts of a request about to be sent differ from the signed body: its method, its path, and
 * its body, which must be absent (a DELETE sends none) or the signed requestBody. Headers are not part
 * of the signed body: Content-Type follows the method, Authorization is the server's own token.
 */
export function differingRequestParts(request: DispatchRequest, signed: ConfirmationBody): ConfirmationPart[] {
  const differing: ConfirmationPart[] = [];
  if (request.method !== signed.method) differing.push('method');
  if (request.path !== signed.path) differing.push('path');
  if (request.body !== undefined && comparable(request.body) !== comparable(signed.requestBody)) differing.push('requestBody');
  return differing;
}

// ── Dispatch request/result types ────────────────────────────────────────────

export interface DispatchRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;                    // e.g. /intentManagement/v5/intent
  headers: Record<string, string>; // Authorization, If-Match, Content-Type, etc.
  body?: unknown;                  // JSON body for POST/PATCH/PUT
}

export interface DispatchOutcome {
  status: 'dispatched' | 'needs_confirmation' | 'needs_refinement' | 'needs_renegotiation' | 'rejected' | 'dry_run' | 'error';
  operation: IntentOperation;
  operationClass: string;          // from catalogue
  reason?: string;                 // WHY this status (e.g., "ETag mismatch", "missing confirmation")
  request?: DispatchRequest;       // The request that would/was sent (dry-run or actual)
  response?: {                      // Response from IC-MS/ID-MS (on actual dispatch)
    status: number;
    body?: unknown;
    etag?: string;
  };
  confirmationRequired?: boolean;  // True if caller must confirm before real dispatch
  error?: {
    code: string;
    message: string;
  };
}

export interface DispatchOptions {
  dryRun?: boolean;                // True = build request, don't execute
  baseUrl?: string;                // IC-MS/ID-MS base URL (default: /intentManagement/v5)
  bearerToken?: string;            // Authorization header (from env or param)
  confirmationToken?: string;      // Caller's approval token (for writes)
}

// ── Dispatcher ───────────────────────────────────────────────────────────────

/**
 * Dispatch a classified operation. Route by safety class, build the HTTP request,
 * handle confirmation gating, support dry-run preview.
 */
export async function dispatchOperation(
  classification: OperationClassification,
  params: {
    body?: unknown;        // Request body (for creates/updates)
    target?: OperationTarget;  // Resource ids
    confirmationToken?: string;
  },
  options: DispatchOptions = {}
): Promise<DispatchOutcome> {
  const baseUrl = options.baseUrl || DEFAULT_BASE_PATH;
  const meta = getOperationMeta(classification.operation);

  // Safety: operation must be catalogued
  if (!meta) {
    return {
      status: 'error',
      operation: classification.operation,
      operationClass: classification.operationClass,
      reason: 'UNKNOWN_OPERATION',
      error: { code: 'UNKNOWN_OPERATION', message: `Operation ${classification.operation} not in catalogue` },
    };
  }

  // A target id that cannot be one path segment is refused before any handler builds a path (issue #276), the way a
  // missing one is: the caller has to name the resource. Only for a path that takes an id; the message names no id.
  const targetIdProblem = targetIdPathProblem(classification.operation, params.target);
  if (targetIdProblem) {
    return {
      status: 'needs_renegotiation',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'INVALID_TARGET_ID',
      error: { code: 'INVALID_TARGET_ID', message: INVALID_TARGET_ID_MESSAGE },
    };
  }

  // A path with a placeholder no target id fills is refused rather than sent with the literal placeholder (issue #284), for every
  // target and mode. The catalogue has none since the report reads became dispatchable (issue #328); this is the backstop.
  if (UNFILLED_PLACEHOLDER.test(meta.path)) {
    return {
      status: 'error',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'UNSUPPORTED_OPERATION',
      error: { code: 'UNSUPPORTED_OPERATION', message: UNSUPPORTED_OPERATION_MESSAGE },
    };
  }

  // A path that takes an id the target does not name is refused here, once, for every class and mode: the caller has to name the
  // resource (issues #284 and #328). Before, a read, a conditional write and a delete each checked it, with messages of their own
  // that named fewer keys than targetIdOf reads; a create's path takes no id.
  if (targetIdMissing(classification.operation, params.target)) {
    return {
      status: 'needs_renegotiation',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'MISSING_TARGET_ID',
      error: { code: 'MISSING_TARGET_ID', message: MISSING_TARGET_ID_MESSAGE },
    };
  }

  // ── Route by safety class ────────────────────────────────────────────────
  if (meta.safetyClass === 'create') {
    return dispatchCreate(classification, params, { ...options, baseUrl });
  }

  if (meta.safetyClass === 'conditional') {
    return dispatchConditional(classification, params, { ...options, baseUrl });
  }

  if (meta.safetyClass === 'read') {
    return dispatchRead(classification, params, { ...options, baseUrl });
  }

  if (meta.safetyClass === 'destructive') {
    return dispatchDestructive(classification, params, { ...options, baseUrl });
  }

  return {
    status: 'error',
    operation: classification.operation,
    operationClass: classification.operationClass,
    reason: 'UNSUPPORTED_CLASS',
    error: { code: 'UNSUPPORTED_CLASS', message: `Safety class ${meta.safetyClass} not handled` },
  };
}

// ── Safety-class handlers ────────────────────────────────────────────────────

/**
 * Create (POST): new resource, no ETag, confirmation required, no auto-retry.
 */
function dispatchCreate(
  classification: OperationClassification,
  params: { body?: unknown; confirmationToken?: string },
  options: DispatchOptions & { baseUrl: string }
): DispatchOutcome {
  const meta = getOperationMeta(classification.operation)!;
  const path = `${options.baseUrl}${meta.path}`;

  // Confirmation required for creates (idempotency gap per design doc §8)
  if (!options.dryRun && !params.confirmationToken) {
    return {
      status: 'needs_confirmation',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'CREATE_REQUIRES_CONFIRMATION',
      request: buildRequest('POST', path, params.body, options),
      confirmationRequired: true,
    };
  }

  // Dry-run: return what would be sent
  if (options.dryRun) {
    return {
      status: 'dry_run',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      request: buildRequest('POST', path, params.body, options),
    };
  }

  // Real dispatch: caller confirmed, but we don't execute here.
  // Return the request; caller (MCP tool) will execute via HTTP client.
  return {
    status: 'dispatched',
    operation: classification.operation,
    operationClass: meta.safetyClass,
    reason: 'READY_FOR_EXECUTION',
    request: buildRequest('POST', path, params.body, options),
  };
}

/**
 * Conditional (PATCH/PUT): update existing resource.
 * Requires ETag read-then-write pattern.
 * - Dry-run: return the PATCH request (without ETag, since we haven't fetched it)
 * - Real dispatch: 1) GET to fetch ETag, 2) PATCH with If-Match
 * ETag fetch is done by the caller (MCP tool) via HTTP client.
 */
function dispatchConditional(
  classification: OperationClassification,
  params: { body?: unknown; target?: OperationTarget; confirmationToken?: string },
  options: DispatchOptions & { baseUrl: string }
): DispatchOutcome {
  const meta = getOperationMeta(classification.operation)!;
  // dispatchOperation refused a target that names no id (MISSING_TARGET_ID) before routing here.

  // Confirmation required
  if (!options.dryRun && !params.confirmationToken) {
    const path = fillPath(options.baseUrl, meta.path, params.target);
    return {
      status: 'needs_confirmation',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'CONDITIONAL_REQUIRES_CONFIRMATION',
      request: buildRequest(meta.method as 'PATCH' | 'PUT', path, params.body, options),
      confirmationRequired: true,
    };
  }

  // Dry-run: return PATCH request (note: without If-Match, since ETag isn't known yet)
  if (options.dryRun) {
    const path = fillPath(options.baseUrl, meta.path, params.target);
    return {
      status: 'dry_run',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'CONDITIONAL_DRY_RUN_NEEDS_ETAG_FETCH',
      request: buildRequest(meta.method as 'PATCH' | 'PUT', path, params.body, options),
    };
  }

  // Real dispatch: return the PATCH request ready for execution.
  // Caller (MCP tool) will: 1) GET to fetch ETag, 2) Add If-Match header, 3) PATCH
  const path = fillPath(options.baseUrl, meta.path, params.target);
  return {
    status: 'dispatched',
    operation: classification.operation,
    operationClass: meta.safetyClass,
    reason: 'CONDITIONAL_READY_FOR_EXECUTION',
    request: buildRequest(meta.method as 'PATCH' | 'PUT', path, params.body, options),
  };
}

/**
 * Read (GET): retrieve resource. No confirmation needed, no side effects.
 * Dry-run: the same GET, reported as `dry_run` like every other dry run (it used to be `dispatched`, which said a request
 * had gone although nothing is sent; OpenSpec change summary-uses-catalogue-class-and-dry-run-status, issue #285).
 */
function dispatchRead(
  classification: OperationClassification,
  params: { target?: OperationTarget },
  options: DispatchOptions & { baseUrl: string }
): DispatchOutcome {
  const meta = getOperationMeta(classification.operation)!;

  // Read ops may require a target (get one intent, the report reads) or not (list intents). dispatchOperation refused a path
  // whose ids the target does not name (MISSING_TARGET_ID) before routing here, so every placeholder is filled: {id} or
  // {draftId} from targetIdOf, or the report reads' {intentId} and {id} from the keys of their own names (issue #328). A path
  // with no placeholder is built as it is. A dry run and the real read build the same GET.
  const path = fillPath(options.baseUrl, meta.path, params.target);

  // Dry-run: return what would be sent
  if (options.dryRun) {
    return {
      status: 'dry_run',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'READ_DRY_RUN',
      request: buildRequest('GET', path, undefined, options),
    };
  }

  // No confirmation needed for reads
  return {
    status: 'dispatched',
    operation: classification.operation,
    operationClass: meta.safetyClass,
    reason: 'READ_NO_CONFIRMATION_NEEDED',
    request: buildRequest('GET', path, undefined, options),
  };
}

/**
 * Destructive (DELETE): remove resource.
 * Always requires confirmation and If-Match (ETag).
 * Like conditional: 1) GET for ETag, 2) DELETE with If-Match.
 */
function dispatchDestructive(
  classification: OperationClassification,
  params: { target?: OperationTarget; confirmationToken?: string },
  options: DispatchOptions & { baseUrl: string }
): DispatchOutcome {
  const meta = getOperationMeta(classification.operation)!;
  // dispatchOperation refused a target that names no id (MISSING_TARGET_ID) before routing here.

  // Confirmation always required for destructive ops
  if (!options.dryRun && !params.confirmationToken) {
    const path = fillPath(options.baseUrl, meta.path, params.target);
    return {
      status: 'needs_confirmation',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'DESTRUCTIVE_REQUIRES_CONFIRMATION',
      request: buildRequest('DELETE', path, undefined, options),
      confirmationRequired: true,
    };
  }

  // Dry-run: show what would be deleted
  if (options.dryRun) {
    const path = fillPath(options.baseUrl, meta.path, params.target);
    return {
      status: 'dry_run',
      operation: classification.operation,
      operationClass: meta.safetyClass,
      reason: 'DESTRUCTIVE_DRY_RUN',
      request: buildRequest('DELETE', path, undefined, options),
    };
  }

  // Real dispatch
  const path = fillPath(options.baseUrl, meta.path, params.target);
  return {
    status: 'dispatched',
    operation: classification.operation,
    operationClass: meta.safetyClass,
    reason: 'DESTRUCTIVE_READY_FOR_EXECUTION',
    request: buildRequest('DELETE', path, undefined, options),
  };
}

// ── Request builder ──────────────────────────────────────────────────────────

export function buildRequest(
  method: DispatchRequest['method'],
  path: string,
  body: unknown,
  options: DispatchOptions
): DispatchRequest {
  // PATCH is JSON Merge Patch (RFC 7396) on both IC-MS and ID-MS — see
  // id_ms_specification.md §3.3/§9.1/§11.1: "All external PATCH request
  // examples must use: Content-Type: application/merge-patch+json". PUT and
  // POST send the full representation as plain application/json.
  const headers: Record<string, string> = {
    'Content-Type': method === 'PATCH' ? 'application/merge-patch+json' : 'application/json',
  };

  if (options.bearerToken) {
    headers.Authorization = `Bearer ${options.bearerToken}`;
  }

  return {
    method,
    path,
    headers,
    ...(body ? { body } : {}),
  };
}

/**
 * The request as it is shown to the caller of dispatchIntent: a copy without the Authorization header.
 *
 * buildRequest puts the service bearer token on the request, and that same object is what the HTTP client
 * sends, so the token has to stay on it. What goes back to the caller must not carry it (issue #238), so
 * this returns a new object with a new headers object that has every header except Authorization (header
 * names are case-insensitive), and leaves its input, and the token on it, untouched. The headers object
 * is always present, because the tool's output schema requires it.
 */
export function redactRequestForCaller(request: DispatchRequest): DispatchRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (name.toLowerCase() !== 'authorization') headers[name] = value;
  }
  return { ...request, headers };
}
