/**
 * Dispatch Intent Tool — M3 dispatch execution
 *
 * Takes a resolve result (operation + requestBody from M1) and executes it
 * against IC-MS/ID-MS if:
 *   1. Operation is in-scope (confirmed by M1 resolve)
 *   2. Caller provides valid confirmation token (matches the resolve result)
 *   3. Dry-run mode (preview without side effects) or real execution
 *
 * Pure orchestration: routes to dispatchOperation (routing by safety class),
 * then executes the request via HTTP client.
 *
 * No state, no retries (per design doc §8: caller decides retry for 5xx).
 */

import { z } from 'zod';
import { randomUUID } from 'crypto';
import type { Logger } from '../core/error-handling';
import { NlpMs } from '../core/index';
import { generateRequestId } from '../core/request-id';
import {
  dispatchOperation,
  DispatchRequest,
  ConfirmationBody,
  ConfirmationPart,
  buildConfirmationBody,
  buildRequest,
  canonicalConfirmationBody,
  differingConfirmationParts,
  differingRequestParts,
  redactRequestForCaller,
  targetIdOf,
  targetIdMissing,
  targetIdPathProblem,
  INVALID_TARGET_ID_MESSAGE,
  MISSING_TARGET_ID_MESSAGE,
} from './operation-dispatcher';
import { checkConfirmation, signConfirmation, spendConfirmationAndVerdict, isVerdictSpent, getConfirmationSecret } from './confirmation-tokens';
import { readDispatchVerdict, type VerdictReading } from './dispatch-verdict';
import { getOperationMeta } from './operation-catalogue';
import type { IntentOperation, OperationClass } from './operation-classifier';
import { IntentResolutionResult, RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA, resendInstructionOf } from './intent-resolution';
import { auditDispatch } from '../db/audit-repository';
import { getCurrentCallerId, getCurrentIdentity } from '../interfaces/request-context';
import { refuseOverride } from '../interfaces/authorization';
import type { DispatchAuditData } from '../db/audit-types';
import { dbErrorFields, type DbErrorOperation } from '../db/db-error-fields';
import { jsonTypeOf, MAX_SESSION_ID_LENGTH } from '../interfaces/request-limits';
import {
  executeRequest,
  executeConditionalRequest,
  interpretResponse,
  ClientOptions as IM_ClientOptions,
} from '../clients/intent-management-client';
import type { AITool, ToolExecutor } from '../core/ai-provider.interface';
import { boundAiText, safeErrorText } from '../core/safe-error-text';
import { boundedErrorClass, logUnexpectedError, MAX_LOGGED_ERROR_TEXT_LENGTH, unexpectedErrorMessage } from '../core/unexpected-error';

// ── Tool Metadata ────────────────────────────────────────────────────────────

export const DISPATCH_INTENT_TOOL_NAME = 'dispatchIntent';
export const DISPATCH_INTENT_TOOL_DESCRIPTION =
  'Execute a classified operation (from resolveIntent) against IC-MS/ID-MS. ' +
  'Requires valid confirmation token from resolve result. ' +
  'Routes by safety class (create→POST, conditional→GET-ETag-PATCH, read→GET, destructive→DELETE). ' +
  'Returns dispatch outcome or dry-run preview.';

// Plain ZodRawShape (Record of zod schemas) — matches how the MCP/REST tool
// registry consumes inputSchema (see registerTool in src/interfaces/mcp.ts).
export const DISPATCH_INTENT_TOOL_INPUT_SCHEMA = {
  // Mirrors RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA (the exact shape resolveIntent
  // returns) rather than z.unknown(). z.unknown() renders as an empty `{}`
  // JSON schema (no `type` key) — some MCP clients infer wire encoding from
  // the declared type and, seeing none, serialize the object param as a
  // JSON string instead of sending it as a real object. The handler then
  // sees resolveResult as a string, `.operation` is undefined, and every
  // call fails with NO_OPERATION even for a fully valid result.
  //
  // .partial() + .passthrough(): the MCP SDK validates arguments against
  // this schema BEFORE the handler runs, so every field (including
  // `resolved`, otherwise required by RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA)
  // must stay optional here. handleDispatchIntentToolInner is deliberately
  // permissive with malformed/partial resolveResult objects (returns a
  // clean structured NO_OPERATION/DISPATCH_NOT_READY error rather than
  // throwing) — an SDK-level rejection would replace that graceful
  // response with a hard McpError, which is what
  // mcp-structured-output.test.ts's "missing-operation"/"not dispatch-ready"
  // cases guard against.
  resolveResult: z
    .object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA)
    .partial()
    .passthrough()
    .describe(
      'The IntentResolutionResult from resolveIntent tool. Must include operation, requestBody, and dispatch.confirmationToken (for writes).'
    ),
  confirmationToken: z
    .string()
    .describe(
      'Caller approval token (from resolveResult.dispatch.confirmationToken). Must match to gate execution. For reads, can be omitted.'
    )
    .optional(),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'If true, return the request that would be sent without executing it. Safe preview mode. Default: false (execute).'
    ),
  override: z
    .boolean()
    .optional()
    .describe(
      'If true, allow dispatch of a result resolveIntent withheld for a reason an override can lift: an inferred operation, or a dispatch-gating warning whose text offers override:true. Refused (OVERRIDE_NOT_ALLOWED) for unresolvable (confidence 0.0) or ambiguous operations, for any other hold, and for a result without a valid dispatch.verdict from resolveIntent. Default: false.'
    ),
  sessionId: z
    .string()
    .optional()
    .describe('Opaque correlation ID, echoed back in the response.'),
};

export interface DispatchIntentInput {
  resolveResult: IntentResolutionResult;
  confirmationToken?: string;
  dryRun?: boolean;
  override?: boolean;
  sessionId?: string;
}

export interface DispatchIntentResult {
  status: 'dispatched' | 'needs_confirmation' | 'needs_refinement' | 'needs_renegotiation' | 'rejected' | 'dry_run' | 'error';
  operation?: string;
  operationClass?: string;
  reason?: string;
  /** Only present on needs_confirmation when no prior resolveIntent call had
   *  already issued a token (i.e. the override path bootstrapping its own
   *  confirmation round-trip). Caller must present this back as
   *  confirmationToken on the next call. */
  confirmationToken?: string;
  request?: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: unknown;
  };
  response?: {
    status: number;
    body?: unknown;
    etag?: string;
  };
  error?: {
    code: string;
    message: string;
  };
  sessionId?: string;
}

// MCP structured-output schema (ToolSchema.outputSchema) mirroring
// DispatchIntentResult. request.body/response.body stay z.unknown() —
// they carry whatever IC-MS/ID-MS proxies through and are NOT known at
// the MCP layer; tightening them would break on real dispatch payloads.
// See mcp-structured-output-prd.txt.
export const DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA = {
  status: z.enum(['dispatched', 'needs_confirmation', 'needs_refinement', 'needs_renegotiation', 'rejected', 'dry_run', 'error']),
  operation: z.string().optional(),
  operationClass: z.string().optional(),
  reason: z.string().optional(),
  request: z.object({
    method: z.string(),
    path: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.unknown().optional(),
  }).optional(),
  response: z.object({
    status: z.number(),
    body: z.unknown().optional(),
    etag: z.string().optional(),
  }).optional(),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }).optional(),
  sessionId: z.string().optional(),
};

// ── Dispatcher Tool Implementation ───────────────────────────────────────────

// Every value OperationClass allows, keyed by the type itself: adding or removing
// a member of that type is a compile error here until this table follows it.
const OPERATION_CLASSES: Record<OperationClass, true> = {
  create: true,
  conditional: true,
  read: true,
  destructive: true,
  unknown: true,
};
const RECOGNISED_CLASSES: ReadonlySet<string> = new Set(Object.keys(OPERATION_CLASSES));

/**
 * The caller-supplied class, as it may appear in a log line. The label is free
 * text from the posted resolve result (the REST route does not apply the MCP
 * schema to it), so it is logged only when it is one of the recognised classes.
 * Any other value, of any type and length, becomes the fixed marker 'invalid';
 * a missing one (undefined or null) becomes 'absent'. The raw value is never
 * logged.
 */
function suppliedClassForLog(value: unknown): OperationClass | 'invalid' | 'absent' {
  if (value === undefined || value === null) return 'absent';
  return typeof value === 'string' && RECOGNISED_CLASSES.has(value) ? (value as OperationClass) : 'invalid';
}

/**
 * The one fact for the audit row that only handleDispatchIntentToolInner learns, handed to
 * handleDispatchIntentTool as an out-parameter (OpenSpec change audit-accepted-dispatch-overrides, issue #237
 * Phase 1, design D3). It is not part of DispatchIntentResult, which stays the public shape, and it touches no
 * return site of the inner function. Everything else the row records is a function of the posted input or of
 * the result, which the wrapper derives itself (postedDispatchReady, postedTargetId, postedClassMismatch).
 */
interface DispatchAuditTrail {
  /**
   * The caller posted `override: true` and the call passed the checks that reject an override (confidence 0 or
   * missing, non-empty candidates). It says the gate was passed, not that the override changed the outcome.
   */
  overrideAccepted: boolean;
}

/**
 * The `dispatch.ready` the caller posted, read the way the readiness check reads it (by truthiness), or null when
 * the posted result carries none. The one source for both the audit row and the override log line, so they cannot
 * disagree. Total: the posted result is caller-controlled, so any shape (a non-object `dispatch`, a missing
 * result) reads null and nothing throws.
 */
function postedDispatchReady(resolveResult: IntentResolutionResult | undefined): boolean | null {
  const ready: unknown = resolveResult?.dispatch?.ready;
  return ready === undefined || ready === null ? null : Boolean(ready);
}

/** The most characters of the posted target id that the audit row and the override log entry carry (issue #284). */
const MAX_POSTED_TARGET_ID_LENGTH = 128;

/**
 * The id the posted operation target names (the first of id, draftId, intentId and specId, through the same
 * helper the dispatcher fills the path with), or null when it names none. The row column is text and the log
 * must not carry an object, so a value that is not a non-empty string reads null. Total, like postedDispatchReady.
 * The id is caller-controlled text of any length, so it is cut to its first 128 characters (the bound the same log entry
 * gives the posted operation name) with boundAiText's identifier mode, which only cuts: an id is never trimmed, collapsed or
 * redacted, so what is recorded is always a prefix of what was posted (OpenSpec change close-dispatch-target-id-gaps, D4).
 */
function postedTargetId(resolveResult: IntentResolutionResult | undefined): string | null {
  const id: unknown = targetIdOf(resolveResult?.operation?.target);
  return typeof id === 'string' && id !== '' ? boundAiText(id, MAX_POSTED_TARGET_ID_LENGTH, { normalize: false }) : null;
}

/**
 * The disagreement between the `operationClass` the caller posted and the safety class the operation catalogue
 * assigns to the posted operation, or null when they agree or there is nothing to compare (the operation is not a
 * string the catalogue knows). A function of the posted result only, like postedDispatchReady and postedTargetId, so
 * every audit row carries it, including the row of a call refused before it reaches the class check (INVALID_INPUT,
 * NO_OPERATION, OVERRIDE_NOT_ALLOWED, DISPATCH_NOT_READY): a forged `operationClass: "read"` on a refused delete must
 * not read null, which means "the classes agree". `supplied` is the
 * safe vocabulary of suppliedClassForLog (a recognised class, 'invalid' or 'absent'), so the raw caller label never
 * reaches the row, as it never reaches a log line. Total, like the two helpers above: the posted result is
 * caller-controlled, so any shape reads null and nothing throws. The catalogue's class still decides everything.
 */
function postedClassMismatch(
  resolveResult: IntentResolutionResult | undefined
): { supplied: OperationClass | 'invalid' | 'absent'; catalogue: OperationClass } | null {
  const operation: unknown = resolveResult?.operation?.operation;
  if (typeof operation !== 'string') return null;
  const catalogue = getOperationMeta(operation as IntentOperation)?.safetyClass;
  if (catalogue === undefined) return null;
  const supplied: unknown = resolveResult?.operation?.operationClass;
  if (catalogue === supplied) return null;
  return { supplied: suppliedClassForLog(supplied), catalogue };
}

/** The most characters of a caller-posted operation name that the override log entry carries. */
const OVERRIDE_LOG_OPERATION_MAX_LENGTH = 128;

/**
 * The posted operation name as it may appear in the 'Dispatch override accepted' entry. Unlike the class-mismatch
 * line, the name is not known to be a catalogue key there (the override is accepted before the catalogue is
 * consulted), so it is caller-controlled text of any type and length: a string is cut to at most 128 characters and
 * anything else is the fixed marker 'invalid'. The two older lines that log it raw are left as they are.
 */
function operationForOverrideLog(operation: unknown): string {
  return typeof operation === 'string' ? operation.slice(0, OVERRIDE_LOG_OPERATION_MAX_LENGTH) : 'invalid';
}

export const DISPATCH_INTENT_TOOL: Omit<AITool, 'execute'> = {
  name: DISPATCH_INTENT_TOOL_NAME,
  description: DISPATCH_INTENT_TOOL_DESCRIPTION,
  inputSchema: DISPATCH_INTENT_TOOL_INPUT_SCHEMA as unknown as AITool['inputSchema'],
};

/**
 * Where a request to the operation's catalogue service is sent: the service's base URL, or undefined when it is unset or empty.
 * There is no default (OpenSpec change dispatch-fail-closed-and-report-reads, issue #328: an unset URL used to send the request,
 * with the service's bearer token, to http://localhost:3000). An ID-MS operation falls back to IC_MS_BASE_URL, as before.
 * `variable` is what the refusal tells the operator to set.
 */
function serviceBaseUrl(isIdMs: boolean): { service: 'ic-ms' | 'id-ms'; variable: 'IC_MS_BASE_URL' | 'ID_MS_BASE_URL'; baseUrl: string | undefined } {
  return isIdMs
    ? { service: 'id-ms', variable: 'ID_MS_BASE_URL', baseUrl: process.env.ID_MS_BASE_URL || process.env.IC_MS_BASE_URL || undefined }
    : { service: 'ic-ms', variable: 'IC_MS_BASE_URL', baseUrl: process.env.IC_MS_BASE_URL || undefined };
}

/** What the caller is told when the service has no base URL. Names the variables, never a posted value. */
function baseUrlNotConfiguredMessage(isIdMs: boolean): string {
  return isIdMs
    ? 'This ID-MS operation cannot be dispatched: neither ID_MS_BASE_URL nor IC_MS_BASE_URL (which ID-MS operations fall back to) ' +
        'is set on the nlp-ms server. Set ID_MS_BASE_URL to the ID-MS base URL. Nothing was sent.'
    : 'This IC-MS operation cannot be dispatched: IC_MS_BASE_URL is not set on the nlp-ms server. ' +
        'Set IC_MS_BASE_URL to the IC-MS base URL. Nothing was sent.';
}

/**
 * The refusal for a request that is not the one the token signed. The message and the log line name
 * only which parts differ (a fixed vocabulary), never a value from the result, the confirmation body or
 * the token.
 */

/**
 * The refusal of a write whose resolve result already sent one (cross-agent review CR-001): its verdict is spent, so no
 * token, the resolve's own or a bootstrap, sends it again. Like TOKEN_ALREADY_USED, a fresh resolve is the way on.
 */
function refuseSpentVerdict(logger: Logger, requestId: string, sessionId: string | undefined): DispatchIntentResult {
  logger.warn('Dispatch verdict already used', { requestId });
  return {
    status: 'rejected',
    error: {
      code: 'VERDICT_ALREADY_USED',
      message: 'A request was already sent for this resolve result. Resolve the intent again to confirm another request.',
    },
    sessionId,
  };
}
/**
 * What the caller is told when the spent-nonce store cannot record or check a spend (OpenSpec change
 * share-dispatch-spent-nonce-store, GitHub issue #350, design D5). Fixed text: never the store's error.
 */
export const SPENT_NONCE_STORE_UNAVAILABLE_MESSAGE =
  'The server could not reach its store of used confirmation tokens. Nothing was sent, and no token was issued. Try again.';

/**
 * The refusal of a write, or of a bootstrap token, when the spent-nonce store fails (design D5): `status: "error"` like the
 * other server-side conditions (TOKEN_ERROR, BASE_URL_NOT_CONFIGURED), no request and no response. The warn line carries
 * only the allowlisted fields of dbErrorFields (cross-agent review CR-004): the error's message, detail and stack can quote a
 * nonce, so they are never logged, and the audit row's error_detail is this fixed refusal.
 */
function refuseUnavailableStore(
  logger: Logger,
  requestId: string,
  error: unknown,
  operation: Extract<DbErrorOperation, 'spend' | 'check'>,
  sessionId: string | undefined
): DispatchIntentResult {
  logger.warn('Dispatch refused: the spent-nonce store is unavailable', { requestId, ...dbErrorFields(error, operation) });
  return {
    status: 'error',
    error: { code: 'SPENT_NONCE_STORE_UNAVAILABLE', message: SPENT_NONCE_STORE_UNAVAILABLE_MESSAGE },
    sessionId,
  };
}

function refuseUnconfirmedRequest(
  logger: Logger,
  requestId: string,
  differing: ConfirmationPart[],
  sessionId: string | undefined
): DispatchIntentResult {
  logger.warn('Dispatch refused: the request differs from the confirmed request', { requestId, differs: differing });
  return {
    status: 'rejected',
    error: {
      code: 'CONFIRMATION_MISMATCH',
      message:
        `The request does not match the request that was confirmed (differs in: ${differing.join(', ')}). ` +
        'Resolve the intent again and confirm the new request.',
    },
    sessionId,
  };
}

/**
 * The dispatch verdict the posted result carries, read with the token secret (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2, design D2). The only source of readiness and holds: the
 * posted `dispatch.ready` and `warnings` decide nothing. Without the secret no verdict can verify (`invalid`), and a result
 * without one reads `missing`.
 */
function readPostedVerdict(resolveResult: IntentResolutionResult): VerdictReading {
  let secret: string | undefined;
  try {
    secret = getConfirmationSecret();
  } catch {
    secret = undefined;
  }
  return readDispatchVerdict(resolveResult, secret);
}

/** What each verdict state that is not `valid` means, for the refusal messages. Fixed text: nothing from the posted result. */
const VERDICT_PROBLEM: Record<'missing' | 'invalid' | 'expired', string> = {
  missing: 'the result carries no dispatch verdict from resolveIntent',
  invalid: 'the result\'s dispatch verdict does not verify',
  expired: 'the result\'s dispatch verdict has expired',
};

/**
 * The refusal of an override, or undefined when the verdict allows it (design D2 step 3): a verdict that is not valid, or a
 * valid one that is not ready and names a hold no override lifts. The reason names the verdict state or the holds, which are
 * signed fixed vocabulary, never caller text. A hold refusal closes with the re-send instruction of each refusing hold, the
 * same one that hold's warning gives (resendInstructionOf, issue #377), each instruction once, in the order of the signed
 * (sorted) holds.
 */
function overrideRefusal(verdict: VerdictReading): { reason: string; message: string } | undefined {
  if (verdict.status === 'mismatch') {
    return {
      reason: 'VERDICT_MISMATCH',
      message: `Cannot override: the dispatch verdict was issued for another request (differs in: ${verdict.differing.join(', ')}). Resolve the intent again.`,
    };
  }
  if (verdict.status !== 'valid') {
    return { reason: `VERDICT_${verdict.status.toUpperCase()}`, message: `Cannot override: ${VERDICT_PROBLEM[verdict.status]}. Resolve the intent again.` };
  }
  if (!verdict.ready && verdict.noOverride.length > 0) {
    const instructions = [...new Set(verdict.noOverride.map(resendInstructionOf))];
    return {
      reason: 'HOLD_NOT_OVERRIDABLE',
      message: `Cannot override: dispatch is withheld for ${verdict.noOverride.join(', ')}, which an override cannot lift. ${instructions.join(' ')}`,
    };
  }
  return undefined;
}

/** The reason and message of DISPATCH_NOT_READY for a verdict that is not a mismatch (design D2 step 4). */
function notReadyRefusal(verdict: Exclude<VerdictReading, { status: 'mismatch' }>, operation: string): { reason: string; message: string } {
  if (verdict.status === 'valid') {
    return {
      reason: 'HOLDS',
      message: `Operation ${operation} is not ready for dispatch (withheld: ${verdict.withheld.join(', ')}). See the resolve result's warnings and guidance.`,
    };
  }
  return {
    reason: `VERDICT_${verdict.status.toUpperCase()}`,
    message: `Operation ${operation} is not ready for dispatch: ${VERDICT_PROBLEM[verdict.status]}. Resolve the intent again.`,
  };
}

async function handleDispatchIntentToolInner(
  nlpMs: NlpMs | null,
  logger: Logger,
  input: DispatchIntentInput,
  requestId: string,
  trail: DispatchAuditTrail
): Promise<DispatchIntentResult> {
  const { resolveResult, confirmationToken, dryRun: dryRunInput, override: overrideInput, sessionId } = input;

  try {
    // Issue #345 (design D4): an over-long sessionId is the first input refused, before the dryRun/override checks below
    // (each of which echoes the sessionId), the verdict and token checks, and anything sent. The result never carries it,
    // and the log line carries its length only. The audit row written for every call does not store the sessionId.
    // Design D7 (audit M2): REST passes the raw body, so a sessionId can be any JSON value. One that is present and
    // neither a string nor null is refused in the same first position, never echoed, and logged by type only. An absent
    // or null sessionId keeps today's handling.
    if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') {
      logger.warn('Dispatch rejected: sessionId not a string', { requestId, sessionIdType: jsonTypeOf(sessionId) });
      return { status: 'error', error: { code: 'INVALID_INPUT', message: 'sessionId must be a string.' } };
    }
    if (typeof sessionId === 'string' && sessionId.length > MAX_SESSION_ID_LENGTH) {
      logger.warn('Dispatch rejected: sessionId too long', { requestId, sessionIdLength: sessionId.length, maxLength: MAX_SESSION_ID_LENGTH });
      return {
        status: 'error',
        error: {
          code: 'SESSION_ID_TOO_LONG',
          message: `The sessionId is ${sessionId.length} characters long; at most ${MAX_SESSION_ID_LENGTH} are accepted. Please use a shorter one.`,
        },
      };
    }

    // Reject non-boolean dryRun/override before anything else. Both are
    // checked downstream with plain JS truthiness (`if (dryRun)`), so any
    // non-empty string — including "false" — would otherwise be silently
    // treated as true (e.g. dryRun: "false" forcing dry-run mode the caller
    // didn't ask for). Fail loud instead of coercing.
    if (dryRunInput !== undefined && typeof dryRunInput !== 'boolean') {
      return {
        status: 'error',
        error: { code: 'INVALID_INPUT', message: 'dryRun must be a boolean.' },
        sessionId,
      };
    }
    if (overrideInput !== undefined && typeof overrideInput !== 'boolean') {
      return {
        status: 'error',
        error: { code: 'INVALID_INPUT', message: 'override must be a boolean.' },
        sessionId,
      };
    }
    const dryRun = dryRunInput ?? false;
    const override = overrideInput ?? false;

    // Validate resolve result has operation
    if (!resolveResult?.operation) {
      logger.warn('Dispatch called without operation', { requestId });
      return {
        status: 'error',
        error: { code: 'NO_OPERATION', message: 'Resolve result has no operation field. Must resolve intent first.' },
        sessionId,
      };
    }

    // The signed verdict (issue #237 Phase 2): read once, the only source of readiness and holds.
    const verdict = readPostedVerdict(resolveResult);
    const verdictReady = verdict.status === 'valid' && verdict.ready;

    // Validate override: the sender's role (per-caller mode), then reject if trying to override unresolvable (confidence
    // 0.0) or ambiguous operations. Those two checks keep their messages; the verdict's check follows them.
    if (override) {
      // In per-caller mode override is for the role `override-approver` only (GitHub issue #405, OpenSpec change
      // add-per-caller-authentication). First, and on every call: a result already ready, a dry run and another caller's
      // token are refused alike, before anything is built, signed or spent.
      const lacksRole = refuseOverride(getCurrentIdentity());
      if (lacksRole) {
        logger.warn('Override rejected: the caller lacks the role', {
          requestId,
          caller: getCurrentCallerId(),
          tool: DISPATCH_INTENT_TOOL_NAME,
          role: lacksRole.role,
        });
        return {
          status: 'rejected',
          error: {
            code: 'OVERRIDE_NOT_ALLOWED',
            message: `Cannot override: override:true needs the role ${lacksRole.role}, which the caller does not have.`,
          },
          sessionId,
        };
      }

      const confidence = resolveResult.operation.confidence ?? 0;
      const isAmbiguous = Array.isArray(resolveResult.operation.candidates) && resolveResult.operation.candidates.length > 0;

      if (confidence === 0.0) {
        logger.warn('Override rejected: unresolvable operation', { requestId });
        return {
          status: 'rejected',
          error: {
            code: 'OVERRIDE_NOT_ALLOWED',
            message: `Cannot override unresolvable operation (confidence 0.0). ${resolveResult.operation.confidenceReason || 'Please provide a clearer intent with an explicit verb.'}`,
          },
          sessionId,
        };
      }

      if (isAmbiguous) {
        logger.warn('Override rejected: ambiguous operation', { requestId });
        return {
          status: 'rejected',
          error: {
            code: 'OVERRIDE_NOT_ALLOWED',
            message: `Cannot override ambiguous operation (has ${resolveResult.operation.candidates?.length || 0} candidates). Please clarify which operation you meant.`,
          },
          sessionId,
        };
      }

      // Issue #237 Phase 2: an override is accepted only for a result resolveIntent signed, and only when every hold it
      // signed can be lifted by one (design D2 step 3, D3). A dry run with override is checked like any override.
      const refusal = overrideRefusal(verdict);
      if (refusal) {
        logger.warn('Override rejected by the dispatch verdict', { requestId, reason: refusal.reason });
        return {
          status: 'rejected',
          reason: refusal.reason,
          error: { code: 'OVERRIDE_NOT_ALLOWED', message: refusal.message },
          sessionId,
        };
      }

      // Every rejection check passed: the override is accepted (issue #237 Phase 1). "Accepted" means the gate was
      // passed, not that the override changed the outcome (the result may already have been ready), so the row keeps
      // the posted readiness beside it and the log says whether the readiness check was bypassed. Set here, before
      // the readiness check, so it holds for every later outcome (needs_confirmation, INVALID_TOKEN, dispatched,
      // dry_run). Logged here, before any audit write, and independently of it: the audit write is fail-open, so
      // during a database outage this line is the only record. Ids, names and booleans only: never the token, the
      // bearer, the request body, the confirmation body or the raw operationClass.
      trail.overrideAccepted = true;
      const postedReady = postedDispatchReady(resolveResult);
      logger.warn('Dispatch override accepted', {
        requestId,
        resolutionRequestId: typeof resolveResult.requestId === 'string' ? resolveResult.requestId : null,
        operation: operationForOverrideLog(resolveResult.operation.operation),
        targetId: postedTargetId(resolveResult),
        postedReady,
        // The exact condition under which the readiness check below would have refused this call: the verdict's readiness,
        // not the posted one (issue #237 Phase 2).
        bypassedReadinessGate: !verdictReady && !dryRun,
        dryRun,
        // Who overrode (OpenSpec change add-per-caller-authentication, design D6).
        callerId: getCurrentCallerId(),
      });
    }

    // Validate dispatch readiness from the verdict (issue #237 Phase 2, design D2 step 4). An accepted override and a dry
    // run pass, as before. A verdict for another request is the same answer an edited request with a valid token gets.
    if (!verdictReady && !dryRun && !override) {
      if (verdict.status === 'mismatch') {
        return refuseUnconfirmedRequest(logger, requestId, verdict.differing, sessionId);
      }
      const refusal = notReadyRefusal(verdict, resolveResult.operation.operation);
      logger.warn('Dispatch gate not ready', {
        requestId,
        operation: resolveResult.operation.operation,
        reason: refusal.reason,
      });
      return {
        status: 'error',
        reason: refusal.reason,
        error: { code: 'DISPATCH_NOT_READY', message: refusal.message },
        sessionId,
      };
    }

    // Resolve service + bearer token up front — the SAME token must be used
    // both when building the request (below, incl. dry-run previews and the
    // needs_confirmation bootstrap) and when actually executing it
    // (imClientOptions below), because executeRequest only applies its own
    // bearerToken when the request doesn't already carry an Authorization
    // header. Computing this only at execution time (after the header was
    // already baked in with the wrong token) silently defeated the ID-MS
    // bearer-token fallback.
    // The token stays on the request the dispatcher builds, which is the one
    // that is sent. It does NOT go back to the caller: handleDispatchIntentTool
    // returns a copy of every `request` without the Authorization header
    // (redactRequestForCaller), so no returned request, preview included,
    // carries it.
    // The service comes from the catalogue entry of the operation, not from the `service` the posted
    // result carries: that field is not part of the signed confirmation body, so taking it from the
    // result let a caller send a confirmed request to the other service, with that service's bearer
    // token. The operation name is signed, and the catalogue says which service owns it (for every
    // result the classifier produced the two agree).
    const isIdMs = getOperationMeta(resolveResult.operation.operation)?.service === 'id-ms';
    const bearerToken = isIdMs
      ? (process.env.ID_MS_BEARER_TOKEN || process.env.IC_MS_BEARER_TOKEN)
      : process.env.IC_MS_BEARER_TOKEN;

    // Verify confirmation token for writes. This must run for EVERY real
    // (non-dry-run) non-read dispatch, regardless of how we reached this
    // point — including when `override` bypassed the readiness check above
    // while resolveResult.dispatch.ready stayed false. Previously this block
    // was keyed on `resolveResult.dispatch?.ready`, so the override path
    // skipped it entirely and forwarded the caller's confirmationToken to
    // dispatchOperation unverified — dispatchOperation's destructive/
    // conditional handlers only check token *presence*, not validity, so
    // ANY non-empty string reached real HTTP execution. Reads never need
    // confirmation (no side effects), so they're exempt.
    //
    // "Read" is decided by the operation catalogue's safety class for the
    // named operation — the same source dispatchOperation routes on — not by
    // the `operationClass` carried in the posted-back resolve result. That
    // field is part of the object the caller sends back and can be edited, so
    // a write labelled 'read' used to skip verification and reach execution
    // with any non-empty token. The supplied label is no longer consulted for
    // gating. Fail closed: an operation the catalogue does not contain
    // (undefined) or lists with a non-standard class is not exempt; only a
    // catalogue 'read' is. This keeps the confirmation round trip from being
    // skipped by a one-field edit; it is not a per-caller authorization check.
    const suppliedClass = resolveResult.operation.operationClass;
    const catalogueClass = getOperationMeta(resolveResult.operation.operation)?.safetyClass;
    if (catalogueClass !== undefined && catalogueClass !== suppliedClass) {
      // Names and classes only: never the request body, confirmation body or a token,
      // and never the raw supplied label (caller-controlled text; see suppliedClassForLog).
      // `operation` is a catalogue key here, since catalogueClass is only defined for one.
      logger.warn('Supplied operationClass differs from catalogue safety class; catalogue class governs', {
        requestId,
        operation: resolveResult.operation.operation,
        suppliedClass: suppliedClassForLog(suppliedClass),
        catalogueClass,
      });
      // This line fires only when a call reaches this check. The audit row does not depend on that: it carries the
      // same disagreement for every call, derived from the posted result by postedClassMismatch in the wrapper.
    }
    const needsConfirmation = !dryRun && catalogueClass !== 'read';

    // The renegotiation a target problem gets: nothing built, signed or sent, and the catalogue's operation and class.
    const postedOperation = resolveResult.operation.operation;
    const refuseForTarget = (code: 'INVALID_TARGET_ID' | 'MISSING_TARGET_ID', message: string): DispatchIntentResult => ({
      status: 'needs_renegotiation',
      operation: postedOperation,
      operationClass: catalogueClass,
      reason: code,
      error: { code, message },
      sessionId,
    });

    // A posted target id that cannot be one path segment (a non-string, "." or "..", an unpaired surrogate) is refused here,
    // before any confirmation body is built, signed or verified and before anything is sent (OpenSpec change
    // encode-target-ids-in-dispatch-path, issue #276). Every other id is encoded into one segment by the path builder.
    // buildConfirmationBody below would throw on such an id, which the outer catch would report as an INTERNAL_ERROR.
    // After the override and readiness checks, so their refusals and the override audit fact are unchanged. The log line
    // names the catalogue operation and the problem class, never the id.
    const targetIdProblem = targetIdPathProblem(resolveResult.operation.operation, resolveResult.operation.target);
    if (targetIdProblem) {
      logger.warn('Dispatch refused: the target id cannot fill the request path', {
        requestId,
        operation: resolveResult.operation.operation,
        problem: targetIdProblem,
      });
      return refuseForTarget('INVALID_TARGET_ID', INVALID_TARGET_ID_MESSAGE);
    }
    // An operation whose path takes an id, posted with none, is refused here too, before the override bootstrap could sign a
    // token over the empty id segment that the dispatcher would then refuse (issue #284, cross-agent review CR-001).
    if (targetIdMissing(resolveResult.operation.operation, resolveResult.operation.target)) {
      logger.info('Dispatch refused: the operation needs a target id and the target names none', {
        requestId,
        operation: resolveResult.operation.operation,
      });
      return refuseForTarget('MISSING_TARGET_ID', MISSING_TARGET_ID_MESSAGE);
    }

    // A service with no base URL fails closed (OpenSpec change dispatch-fail-closed-and-report-reads, issue #328): refused after
    // every check of the posted input, whose refusals keep their answers, and before any confirmation body, token, preview or
    // request is built, in every mode. A preview or a bootstrap token for a request that cannot be sent would be refused only
    // after the caller confirmed it. The audit row records the refusal like any other result.
    const destination = serviceBaseUrl(isIdMs);
    if (!destination.baseUrl) {
      logger.warn('Dispatch refused: the service base URL is not configured', {
        requestId,
        service: destination.service,
        variable: destination.variable,
      });
      return {
        status: 'error',
        operation: postedOperation,
        operationClass: catalogueClass,
        error: { code: 'BASE_URL_NOT_CONFIGURED', message: baseUrlNotConfiguredMessage(isIdMs) },
        sessionId,
      };
    }

    // When the verdict is ready, resolveIntent already built + signed this
    // body and handed the token to the caller. When it is not (override
    // bypass), no prior body/token exists yet — build one now from the exact
    // same operation/target/requestBody so a fresh token can be issued and
    // later verified against it, without ever trusting an unverified token.
    // resolveResult.dispatch.confirmationBody is typed `unknown` at the MCP
    // schema boundary (it round-trips through a caller-opaque JSON blob), but
    // in practice it's always built by intent-resolution.ts's own call to
    // buildConfirmationBody() — same shape as the else-branch here.
    const confirmationBody = (verdictReady && resolveResult.dispatch?.confirmationBody
      ? resolveResult.dispatch.confirmationBody
      : buildConfirmationBody(resolveResult.operation, resolveResult.requestBody)) as ConfirmationBody;

    // Set once the token has verified: the body every real write is built from.
    let signedBody: ConfirmationBody | undefined;

    if (needsConfirmation) {
      if (!confirmationToken) {
        logger.info('Confirmation token missing', {
          requestId,
          operation: resolveResult.operation.operation,
        });
        // A bootstrap token (design D6): for an accepted override of a not-ready verdict, as before, and for a verified
        // ready result posted without its confirmation body (whose token, if any, the caller no longer holds beside it).
        // A forged result gets none: its verdict does not verify, so it never reaches this point.
        let bootstrapToken: string | undefined;
        const bootstrap = (trail.overrideAccepted && !verdictReady) || (verdictReady && resolveResult.dispatch?.confirmationBody == null);
        // No new token for a verdict a real write was already sent under: it could only send the same request again
        // (cross-agent review CR-001). The preview without a bootstrap and the dry run, which send nothing, stay answered.
        // A store that cannot answer issues no token (share-dispatch-spent-nonce-store, design D5).
        if (bootstrap && verdict.status === 'valid') {
          let verdictSpent: boolean;
          try {
            verdictSpent = await isVerdictSpent(verdict);
          } catch (error) {
            return refuseUnavailableStore(logger, requestId, error, 'check', sessionId);
          }
          if (verdictSpent) {
            return refuseSpentVerdict(logger, requestId, sessionId);
          }
        }
        if (bootstrap) {
          try {
            bootstrapToken = signConfirmation(confirmationBody, getConfirmationSecret());
          } catch (error) {
            // No guessed cause in the text: the error's class and message say what failed (a missing secret names itself).
            logger.warn('Could not bootstrap confirmation token', {
              // The name and the text are bounded and redacted as logUnexpectedError does (issue #424): a name is
              // writable, and a URL's user info is not for a log line.
              errorClass: boundedErrorClass(error),
              error: safeErrorText(error, MAX_LOGGED_ERROR_TEXT_LENGTH),
              requestId,
            });
          }
        }
        return {
          status: 'needs_confirmation',
          operation: resolveResult.operation.operation,
          operationClass: catalogueClass ?? suppliedClass,
          request: buildRequest(
            confirmationBody.method as DispatchRequest['method'],
            confirmationBody.path,
            confirmationBody.requestBody,
            { bearerToken }
          ),
          ...(bootstrapToken ? { confirmationToken: bootstrapToken } : {}),
          sessionId,
        };
      }

      // Verify the token against the signed body, in the canonical form the signature covers (the parse of
      // the JSON text that was signed). That same object is what the request is built from below, so what
      // was verified is what runs. Since issue #237 Phase 2 a token also expires and is used once (design D4, D5).
      let check: ReturnType<typeof checkConfirmation>;
      try {
        const secret = getConfirmationSecret();
        signedBody = canonicalConfirmationBody(confirmationBody);
        check = checkConfirmation(confirmationToken, signedBody, secret);
      } catch (error) {
        // Issue #424: the caller gets a fixed message naming the requestId (a missing secret or a failing verifier names
        // itself in its text, which is server state); the exception's class and text are logged only.
        logUnexpectedError(logger, 'Token verification error', error, { requestId });
        return {
          status: 'error',
          error: { code: 'TOKEN_ERROR', message: `Token verification failed (requestId ${requestId})` },
          sessionId,
        };
      }

      if (check.status === 'invalid') {
        logger.error('Confirmation token verification failed', new Error('Token mismatch'), { requestId });
        return {
          status: 'rejected',
          error: {
            code: 'INVALID_TOKEN',
            message:
              'Confirmation token does not match. Body may have been modified, or the token was issued before an upgrade. ' +
              'Resolve the intent again and confirm the new request.',
          },
          sessionId,
        };
      }
      if (check.status === 'expired') {
        logger.warn('Confirmation token expired', { requestId });
        return {
          status: 'rejected',
          error: { code: 'TOKEN_EXPIRED', message: 'Confirmation token has expired. Resolve the intent again and confirm the new request.' },
          sessionId,
        };
      }

      // The posted operation, target and request body must describe the request the token was issued for.
      // Rebuilt through the same builder that signed it; key order and null members, which the signature
      // does not see either, do not count. A difference is refused before anything is sent, and does not spend the token.
      const differing = differingConfirmationParts(signedBody, buildConfirmationBody(resolveResult.operation, resolveResult.requestBody));
      if (differing.length > 0) {
        return refuseUnconfirmedRequest(logger, requestId, differing, sessionId);
      }

      // Spend the token now, after the checks above and before anything is sent. The store's spend is atomic: of two calls
      // with one token only one gets `spent`, in this process with the in-memory store and across every server process with
      // the Postgres store (one transaction; OpenSpec change share-dispatch-spent-nonce-store, design D2). A downstream
      // failure after this point leaves it spent (#237 design D5). The verdict the write was confirmed under is spent with
      // it, so another token for the same resolve result, the resolve's own or a bootstrap, sends nothing more (cross-agent
      // review CR-001). The token is named first when both were spent. A store that cannot answer refuses the write and
      // sends nothing (share-dispatch-spent-nonce-store, design D5).
      let spend: Awaited<ReturnType<typeof spendConfirmationAndVerdict>>;
      try {
        spend = await spendConfirmationAndVerdict(check, verdict.status === 'valid' ? verdict : undefined);
      } catch (error) {
        return refuseUnavailableStore(logger, requestId, error, 'spend', sessionId);
      }
      if (spend === 'verdict-used') {
        return refuseSpentVerdict(logger, requestId, sessionId);
      }
      if (spend === 'token-used') {
        logger.warn('Confirmation token already used', { requestId });
        return {
          status: 'rejected',
          error: {
            code: 'TOKEN_ALREADY_USED',
            message: 'Confirmation token has already been used. Resolve the intent again to confirm another request.',
          },
          sessionId,
        };
      }
    }

    // Route to dispatcher (build request, check confirmation gate, support dry-run).
    // A verified write is built from the signed body (operation, target, request body) and from nothing
    // else the caller posted. A read or a dry-run has no verified body (a read signs nothing, a dry-run
    // sends nothing) and is built from the posted operation, as before.
    const dispatchOutcome = await dispatchOperation(
      signedBody
        ? { ...resolveResult.operation, operation: signedBody.operation, target: signedBody.target }
        : resolveResult.operation,
      {
        body: signedBody ? signedBody.requestBody : resolveResult.requestBody,
        target: signedBody ? signedBody.target : resolveResult.operation?.target,
        confirmationToken: confirmationToken || undefined,
      },
      { dryRun, bearerToken }
    );

    // If dry-run or not ready to execute, return the outcome as-is
    if (dryRun || dispatchOutcome.status !== 'dispatched') {
      logger.info('Dispatch outcome (no execution)', {
        requestId,
        status: dispatchOutcome.status,
        operation: dispatchOutcome.operation,
      });
      return {
        status: dispatchOutcome.status,
        operation: dispatchOutcome.operation as string,
        operationClass: dispatchOutcome.operationClass,
        reason: dispatchOutcome.reason,
        request: dispatchOutcome.request,
        error: dispatchOutcome.error,
        sessionId,
      };
    }

    // Execute the request
    if (!dispatchOutcome.request) {
      return {
        status: 'error',
        error: { code: 'NO_REQUEST', message: 'Dispatcher did not build a request.' },
        sessionId,
      };
    }

    // The request that leaves is checked against the signed body once more, so a later change to a
    // handler cannot decouple what is sent from what was confirmed.
    if (signedBody) {
      const differing = differingRequestParts(dispatchOutcome.request, signedBody);
      if (differing.length > 0) {
        return refuseUnconfirmedRequest(logger, requestId, differing, sessionId);
      }
    }

    logger.info('Executing dispatch request', {
      requestId,
      method: dispatchOutcome.request.method,
      path: recordedRequestPath(dispatchOutcome.request.path),
      operation: dispatchOutcome.operation,
    });

    const imClientOptions: IM_ClientOptions = {
      // Checked above, before anything was built: the request goes to the URL that check read.
      baseUrl: destination.baseUrl,
      bearerToken,
      timeoutMs: 30000,
    };

    let executionResult;
    // Keyed on the catalogue's ifMatch flag, not operationClass: deleteIntent is
    // 'destructive' (not 'conditional') but still requires If-Match per the
    // catalogue, so a class-only check would DELETE without ever fetching the
    // ETag and 428 against real IC-MS.
    if (getOperationMeta(dispatchOutcome.operation)?.ifMatch) {
      // ETag read-then-write pattern
      executionResult = await executeConditionalRequest(dispatchOutcome.request, imClientOptions);
    } else {
      // Simple request (POST create, GET read)
      executionResult = await executeRequest(dispatchOutcome.request, imClientOptions);
    }

    // Interpret the response
    const interpretation = interpretResponse(
      executionResult.status,
      executionResult,
      dispatchOutcome.operationClass
    );

    logger.info('Dispatch executed', {
      requestId,
      httpStatus: executionResult.status,
      outcome: interpretation.outcome,
      operation: dispatchOutcome.operation,
    });

    return {
      status: interpretation.outcome === 'dispatched' ? 'dispatched' : (interpretation.outcome === 'rejected' ? 'rejected' : 'needs_renegotiation'),
      operation: dispatchOutcome.operation as string,
      operationClass: dispatchOutcome.operationClass,
      reason: interpretation.message,
      request: dispatchOutcome.request,
      response: {
        status: executionResult.status,
        body: executionResult.body,
        etag: executionResult.etag,
      },
      sessionId,
    };
  } catch (error) {
    // Issue #375: the caller (and the audit row, which GET /api/v1/nlp/audit/dispatches returns) gets a fixed message
    // naming the requestId; the exception's text is logged only.
    logUnexpectedError(logger, 'Dispatch execution failed', error, { requestId });
    return {
      status: 'error',
      error: { code: 'INTERNAL_ERROR', message: unexpectedErrorMessage('dispatching the intent', requestId) },
      sessionId,
    };
  }
}

/**
 * The most characters of a request path the audit row's `request_path` and the 'Executing dispatch request' entry carry
 * (issue #295). Ten times the posted-id bound, so every path with one id that the row's `target_id` keeps whole is kept whole
 * too: the longest catalogue path without its id is 47 characters (`/intentManagement/v5/intentSpecification/draft/`) and one id
 * character encodes to at most 9 (a three-byte UTF-8 character), so 47 + 9 x 128 = 1199. A report read's path has two ids
 * (issue #328) around 42 characters of template, so it is kept whole when its encoded ids total at most 1238 characters: every
 * pair of ids resolveIntent writes (unreserved ASCII) up to 619 characters each. Two hand-posted non-ASCII ids can be longer, and
 * their path is cut like any other, a prefix of the sent path.
 */
const MAX_RECORDED_REQUEST_PATH_LENGTH = 10 * MAX_POSTED_TARGET_ID_LENGTH;

/**
 * A request path as the audit row and the log entry record it: cut to its first 1280 characters with boundAiText's identifier
 * mode, as postedTargetId cuts the id, so a record is always a prefix of the path and is never trimmed or redacted. Only the
 * records are cut: the request that is sent and the one returned to the caller keep the whole path. A value that is not a
 * string reads null (a posted confirmation body's path can be any JSON value).
 */
function recordedRequestPath(path: unknown): string | null {
  return typeof path === 'string' ? boundAiText(path, MAX_RECORDED_REQUEST_PATH_LENGTH, { normalize: false }) : null;
}

/** The path of the request built for the call, for the audit row; null when none was built or the path is not a string. */
function builtRequestPath(result: DispatchIntentResult): string | null {
  return recordedRequestPath(result.request?.path);
}

/** Best-effort extraction of the downstream id (intentId/specId/draftId) IC-MS/ID-MS
 *  returned, for audit correlation. `response.body` shape varies by operation and is
 *  never schema-tightened at this layer (see DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA), so
 *  this only handles the common `{ id: string }` shape and returns null otherwise. */
function extractDownstreamId(body: unknown): string | null {
  if (body && typeof body === 'object' && 'id' in body && typeof (body as { id: unknown }).id === 'string') {
    return (body as { id: string }).id;
  }
  return null;
}

/**
 * An identifier column of the dispatches row (`resolution_request_id`, `operation`, `downstream_id`) as recorded (issue #529): cut
 * to its first 128 characters (the bound of `target_id`) with boundAiText's identifier mode, which only cuts, so the record is
 * always a prefix of the value and is never trimmed or redacted; null when there is none. The three are btree-indexed filter or
 * join columns, and an incompressible value over about 2.7 KB fails the insert ("index row size exceeds btree version 4 maximum
 * 2704"), which, the write being fail-open, lost the whole row. The values are the caller's (the requestId and operation it
 * posted) or the downstream service's (the `id` of its response); a real one is far shorter (a requestId is at most 55
 * characters, an operation name is a catalogue key, a downstream id is a UUID), so a filter by a real value still matches. A
 * value that is not a string (a caller can post any JSON) is recorded as its text, as boundAiText converts it, not as an object.
 * `request_id`, `target_service` and `outcome` are minted by the service, and need no bound. The JSON columns are not cut here: the
 * mapper hands the response body on whole, and the repository stores a marker in place of a value over 64 KiB (issue #554).
 */
function recordedIdentifier(value: unknown): string | null {
  return value === undefined || value === null ? null : boundAiText(value, MAX_POSTED_TARGET_ID_LENGTH, { normalize: false });
}

/**
 * One of the two reads of the operation catalogue that build the audit row, made fail-open like the audit write itself (GitHub
 * issue #399). The catalogue is loaded lazily and getOperationCatalogue throws when the file is missing or invalid, so a read
 * here can throw. It runs after handleDispatchIntentToolInner has answered, outside that function's catch: an exception would
 * skip the audit write and replace the inner function's controlled result with the caller's generic backstop answer. So an
 * exception is logged through logUnexpectedError (its text reaches the server log only), and the field it feeds is recorded as
 * null, which the row already uses for "not known". Each read fails on its own: one that fails does not discard the other's fact.
 * `auditField` names the column the read feeds, in the log entry.
 */
function auditCatalogueRead<T>(logger: Logger, requestId: string, auditField: string, read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    logUnexpectedError(logger, 'Dispatch audit could not read the operation catalogue', error, { requestId, auditField });
    return null;
  }
}

/**
 * The `dispatches` audit row of one call: a function of the posted input, the result and the trail only, so it is pure and a test
 * can write its output to a real database (as buildResolutionAuditData is for the resolutions row). The two catalogue reads are
 * fail-open (auditCatalogueRead).
 */
export function buildDispatchAuditData(
  requestId: string,
  input: DispatchIntentInput,
  result: DispatchIntentResult,
  trail: DispatchAuditTrail,
  logger: Logger
): DispatchAuditData {
  const auditedOperation = result.operation ?? input.resolveResult?.operation?.operation ?? null;
  return {
    id: randomUUID(),
    request_id: requestId,
    resolution_request_id: recordedIdentifier(input.resolveResult?.requestId),
    // The service the catalogue assigns to the operation, the one the request goes to (or would have gone
    // to), not the `service` the posted result carries: that field no longer decides where a request is
    // sent, so the audit row must not report it as if it did.
    target_service: auditCatalogueRead(
      logger,
      requestId,
      'target_service',
      () => (auditedOperation && getOperationMeta(auditedOperation as IntentOperation)?.service) || null
    ),
    operation: recordedIdentifier(auditedOperation),
    http_status: result.response?.status ?? null,
    outcome: result.status,
    downstream_id: recordedIdentifier(extractDownstreamId(result.response?.body)),
    downstream_response: result.response?.body ?? null,
    error_detail: result.error ?? null,
    // Issue #237 Phase 1: what the row says about an accepted override. They record what the caller posted and
    // what the call built, not what resolveIntent decided, and they never hold a token, a body or the raw class.
    override_accepted: trail.overrideAccepted,
    // The next three describe the posted input only, so every row has them, a call rejected before the override
    // checks or before the class check included. The first two feed the 'Dispatch override accepted' log line too.
    posted_dispatch_ready: postedDispatchReady(input.resolveResult),
    target_id: postedTargetId(input.resolveResult),
    // The request that was built (what was sent for a confirmed write, built from the signed body), not the posted
    // target; null when the call built none. Only a string is recorded: a preview for a result posted with
    // `dispatch.ready: true` is built from the posted confirmation body, whose path the caller controls and which may
    // be any JSON value, and a non-string would otherwise reach the TEXT column as its JSON text.
    request_path: builtRequestPath(result),
    operation_class_mismatch: auditCatalogueRead(logger, requestId, 'operation_class_mismatch', () => postedClassMismatch(input.resolveResult)),
    caller_id: getCurrentCallerId(),
  };
}

/**
 * Public entry point (PRD #40): wraps handleDispatchIntentToolInner with a
 * synchronous-with-the-call, fail-open audit write — one dispatches row per
 * call, regardless of outcome (dispatched/rejected/error/dry_run/...),
 * correlated back to its originating resolveIntent call via
 * resolveResult.requestId (round-tripped by the caller, who received it
 * unchanged from resolveIntent's response). The row's two catalogue reads are
 * fail-open too (auditCatalogueRead): a catalogue that cannot be read at that
 * point nulls `target_service` and `operation_class_mismatch`, and the audit
 * write is still made and the inner result still returned.
 */
export async function handleDispatchIntentTool(
  nlpMs: NlpMs | null,
  logger: Logger,
  input: DispatchIntentInput
): Promise<DispatchIntentResult> {
  // `disp_<ms>_<uuid>` (GitHub issue #433): 55 characters, and no two calls share one. `dispatches.request_id` is unique and
  // the audit write fails open, so an id two dispatches could draw (the old `Math.random().toString(36)` string had no time
  // part) cost the second one its audit row. The prefix is `disp`, not `dispatch`, which would make 59 characters.
  const requestId = generateRequestId('disp');
  const trail: DispatchAuditTrail = { overrideAccepted: false };
  const result = await handleDispatchIntentToolInner(nlpMs, logger, input, requestId, trail);

  await auditDispatch(buildDispatchAuditData(requestId, input, result, trail, logger));

  // The one exit of the tool: every `request` that leaves is a copy without the service bearer token (#238).
  // The request that was sent is untouched (the inner function sent it before this point).
  return result.request ? { ...result, request: redactRequestForCaller(result.request as DispatchRequest) } : result;
}

// ── Tool Executor (for MCP server registration) ──────────────────────────────

export const createDispatchIntentExecutor = (nlpMs: NlpMs | null, logger: Logger): ToolExecutor =>
  async (input: unknown) => {
    const result = await handleDispatchIntentTool(nlpMs, logger, input as DispatchIntentInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  };
