/**
 * Dispatch verdict — resolveIntent's signed statement of whether a result may be dispatched (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2, design D1 and D2).
 *
 * resolveIntent attaches one to every result that reaches its dispatch gate, as `dispatch.verdict`; dispatchIntent takes
 * readiness and the holds from it and from nothing else the caller posts. The verdict is a string
 * `v2.<base64url payload>.<hex mac>`, the MAC being HMAC-SHA256 under DISPATCH_TOKEN_SECRET over a versioned prefix and the
 * payload, so it can never equal a confirmation token's MAC. The version and the MAC domain moved from v1 to v2 in OpenSpec
 * change share-dispatch-spent-nonce-store (GitHub issue #350, design D10): a version that kept spent nonces in process
 * memory issued v1 verdicts, and their spends are lost with that memory, so a v1 verdict reads as invalid here. The
 * payload carries:
 *   - `ready`, `withheld` (every hold of a not-ready result) and `noOverride` (the holds that refuse override:true);
 *   - the operation name with the catalogue's service and safety class for it;
 *   - the target ids (`id`, `draftId`, `intentId`, `specId` as present);
 *   - a SHA-256 digest of the request body in canonical form (keys sorted, null members dropped), never the body;
 *   - `iat`, its issue time. It expires with the confirmation-token lifetime (confirmationLifetimeMs);
 *   - `nonce`, random per verdict: a real write spends it with the token's, so one verdict sends at most one write
 *     (cross-agent review CR-001).
 *
 * Reading compares the payload with the posted result, so a verdict cannot be carried over to another operation,
 * target or body, while a key order, a null member, a JSON or MCP round trip or a label the payload does not cover
 * (the posted operationClass, confidence, warnings, dispatch.ready) changes nothing.
 */

import { createHash, createHmac, randomBytes } from 'crypto';
import { comparable, type ConfirmationPart } from './operation-dispatcher';
import { getOperationMeta } from './operation-catalogue';
import { confirmationLifetimeMs, macEquals, MAX_CLOCK_SKEW_MS } from './confirmation-tokens';
import type { IntentOperation } from './operation-classifier';
import type { IntentResolutionResult } from './intent-resolution';

/** What a verdict says about readiness: the holds of a not-ready result, and which of them refuse an override. */
export interface VerdictHolds {
  ready: boolean;
  withheld: string[];
  noOverride: string[];
}

/**
 * What reading a posted verdict says. Only `valid` carries readiness, with the verdict's nonce and expiry time, which a real
 * write spends; every other state means "not ready, reasons unknown".
 */
export type VerdictReading =
  | ({ status: 'valid'; nonce: string; expiresAt: number } & VerdictHolds)
  | { status: 'missing' | 'invalid' | 'expired' }
  | { status: 'mismatch'; differing: ConfirmationPart[] };

interface VerdictPayload extends VerdictHolds {
  operation: string | null;
  service: string | null;
  operationClass: string | null;
  target: Record<string, unknown>;
  body: string | null;
  iat: number;
  nonce: string;
}

const VERDICT_VERSION = 'v2';
const VERDICT_MAC_DOMAIN = 'nlp-ms.dispatch-verdict.v2';
const VERDICT_SHAPE = /^v2\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;
/** The target keys the dispatcher reads an id from (targetIdOf), and so the ones the verdict binds. */
const TARGET_ID_KEYS = ['id', 'draftId', 'intentId', 'specId'] as const;

/** The posted request as the verdict binds it: the parts compared, each reduced to a comparable form. */
interface BoundRequest {
  operation: string | null;
  service: string | null;
  operationClass: string | null;
  target: Record<string, unknown>;
  body: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** What the verdict binds of a result: total, so a posted result of any shape reads without throwing. */
function boundRequestOf(result: unknown): BoundRequest {
  const operationObject = asRecord(asRecord(result)?.operation);
  const operation = typeof operationObject?.operation === 'string' ? operationObject.operation : null;
  const meta = operation === null ? undefined : getOperationMeta(operation as IntentOperation);
  const targetObject = asRecord(operationObject?.target);
  const target: Record<string, unknown> = {};
  for (const key of TARGET_ID_KEYS) {
    const id = targetObject?.[key];
    if (id !== undefined && id !== null) target[key] = id;
  }
  const bodyText = comparable(asRecord(result)?.requestBody);
  return {
    operation,
    service: meta?.service ?? null,
    operationClass: meta?.safetyClass ?? null,
    target,
    body: bodyText === undefined ? null : createHash('sha256').update(bodyText).digest('hex'),
  };
}

function verdictMac(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`${VERDICT_MAC_DOMAIN}\n${payload}`).digest('hex');
}

/** Sign the verdict for `result` (its operation, target ids and request body) with the given holds, issued at `now`. */
export function signDispatchVerdict(
  result: Pick<IntentResolutionResult, 'operation' | 'requestBody'>,
  holds: VerdictHolds,
  secret: string,
  now: number = Date.now()
): string {
  const payload: VerdictPayload = {
    ready: holds.ready,
    withheld: [...holds.withheld],
    noOverride: [...holds.noOverride],
    ...boundRequestOf(result),
    iat: Math.trunc(now),
    nonce: randomBytes(16).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${VERDICT_VERSION}.${encoded}.${verdictMac(encoded, secret)}`;
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isNonce = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/** The payload, when the decoded text is one this module wrote; undefined otherwise. */
function parsePayload(encoded: string): VerdictPayload | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const p = asRecord(value);
  if (!p) return undefined;
  const wellFormed =
    typeof p.ready === 'boolean' && isStringArray(p.withheld) && isStringArray(p.noOverride) &&
    isNullableString(p.operation) && isNullableString(p.service) && isNullableString(p.operationClass) &&
    asRecord(p.target) !== undefined && isNullableString(p.body) && typeof p.iat === 'number' && Number.isFinite(p.iat) &&
    isNonce(p.nonce);
  return wellFormed ? (p as unknown as VerdictPayload) : undefined;
}

/**
 * Read the verdict a posted result carries, at `now`:
 *   - `missing` when the result carries no verdict string;
 *   - `invalid` when there is no secret to verify it with (DISPATCH_TOKEN_SECRET unset), it is not a v2 verdict, its MAC
 *     does not verify under `secret`, or its payload is not one this module writes;
 *   - `expired` at or after its issue time plus the token lifetime, or when issued more than MAX_CLOCK_SKEW_MS after `now`;
 *   - `mismatch` when it verifies but the posted operation (name, or the catalogue's service or class for it), target ids
 *     or request body digest differ from the signed ones, naming those parts in ConfirmationPart order;
 *   - `valid` otherwise, with the signed `ready`, `withheld` and `noOverride`, its nonce and the time it expires.
 */
export function readDispatchVerdict(result: unknown, secret: string | undefined, now: number = Date.now()): VerdictReading {
  const verdict = asRecord(asRecord(result)?.dispatch)?.verdict;
  if (typeof verdict !== 'string' || verdict === '') return { status: 'missing' };
  if (!secret) return { status: 'invalid' };

  const parts = VERDICT_SHAPE.exec(verdict);
  if (!parts) return { status: 'invalid' };
  const [, encoded, mac] = parts;
  if (!macEquals(mac, verdictMac(encoded, secret))) return { status: 'invalid' };
  const payload = parsePayload(encoded);
  if (!payload) return { status: 'invalid' };

  const lifetime = confirmationLifetimeMs();
  if (now >= payload.iat + lifetime || payload.iat > now + MAX_CLOCK_SKEW_MS) return { status: 'expired' };

  const posted = boundRequestOf(result);
  const differing: ConfirmationPart[] = [];
  if (posted.operation !== payload.operation || posted.service !== payload.service || posted.operationClass !== payload.operationClass) {
    differing.push('operation');
  }
  if (posted.body !== payload.body) differing.push('requestBody');
  if (comparable(posted.target) !== comparable(payload.target)) differing.push('target');
  if (differing.length > 0) return { status: 'mismatch', differing };

  return {
    status: 'valid',
    ready: payload.ready,
    withheld: payload.withheld,
    noOverride: payload.noOverride,
    nonce: payload.nonce,
    expiresAt: payload.iat + lifetime,
  };
}
