/**
 * The dispatch decision of a resolve result, without what changes on every call (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2).
 *
 * Since that change a confirmation token carries its issue time and a random nonce, and `dispatch.verdict` carries its issue
 * time, so two resolves of the same request no longer return equal tokens or verdicts. A test that compares two results, or a
 * result with an expected object, compares `decisionOf(result)` instead: the verdict becomes its signed payload without `iat` and `nonce`
 * (readiness, holds, operation, target ids and the request-body digest, all of which must still agree), and a token becomes
 * the marker SIGNED_TOKEN when it has the token format, so a missing or malformed token still differs.
 *
 * The formats are the current ones: token v3 and verdict v2 since OpenSpec change share-dispatch-spent-nonce-store (GitHub
 * issue #350, design D10).
 */
import type { IntentResolutionResult } from '../../../../src/tools/intent-resolution';

/** What decisionOf puts in place of a well-formed confirmation token. */
export const SIGNED_TOKEN = '<signed v3 confirmation token>';

const TOKEN_SHAPE = /^v3\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/;

/** The signed payload of a verdict string without its issue time and nonce, or the string itself when it is not a v2 verdict. */
export function verdictDecision(verdict: unknown): unknown {
  if (typeof verdict !== 'string' || !/^v2\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/.test(verdict)) return verdict;
  const payload = JSON.parse(Buffer.from(verdict.split('.')[1], 'base64url').toString('utf8'));
  delete payload.iat;
  delete payload.nonce;
  return payload;
}

/** `result` with its verdict reduced to verdictDecision and its token to SIGNED_TOKEN; everything else as it is. */
export function decisionOf<T extends IntentResolutionResult | Record<string, unknown>>(result: T): T {
  const dispatch = (result as IntentResolutionResult).dispatch;
  if (!dispatch) return result;
  const token = dispatch.confirmationToken;
  return {
    ...result,
    dispatch: {
      ...dispatch,
      ...('verdict' in dispatch ? { verdict: verdictDecision(dispatch.verdict) } : {}),
      ...(token !== undefined ? { confirmationToken: typeof token === 'string' && TOKEN_SHAPE.test(token) ? SIGNED_TOKEN : token } : {}),
    },
  } as T;
}
