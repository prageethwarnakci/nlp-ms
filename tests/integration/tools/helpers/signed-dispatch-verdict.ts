/**
 * A stand-in for resolveIntent's signed dispatch verdict, for the integration tests that post a hand-built resolve result
 * (OpenSpec change sign-dispatch-verdict-and-single-use-tokens, GitHub issue #237 Phase 2).
 *
 * Since that change dispatchIntent reads readiness and holds only from `dispatch.verdict`, which resolveIntent signs with the
 * dispatch token secret. A test whose subject is what happens after that check (a target id in the path, the class the
 * catalogue gives, a credential kept out of the response) posts a result it built itself, so it signs the verdict here with
 * signDispatchVerdict, the function resolveIntent uses, and the secret the integration runner gives the cluster (the
 * `dispatch-token-secret` literal of tests/integration/infrastructure/run-integration-tests.sh). Build the result first, then
 * sign it: a change after signing is a mismatch, as it is for any caller.
 */
import { signDispatchVerdict } from '../../../../src/tools/dispatch-verdict.js';
import type { IntentResolutionResult } from '../../../../src/tools/intent-resolution.js';

/** The dispatch token secret of the integration cluster. */
export const INTEGRATION_DISPATCH_SECRET = 'integration-test-dispatch-secret';

/**
 * `result` with a `dispatch.verdict` signed for its operation, target ids and request body. Ready unless `withheld` names a
 * hold; `noOverride` names the holds that refuse override:true. `dispatch.ready` follows the verdict unless `result` posts
 * its own.
 */
export function withSignedVerdict<T extends Record<string, unknown>>(
  result: T,
  holds: { withheld?: string[]; noOverride?: string[] } = {}
): T {
  const withheld = holds.withheld ?? [];
  const verdictHolds = { ready: withheld.length === 0, withheld, noOverride: holds.noOverride ?? [] };
  const verdict = signDispatchVerdict(result as unknown as IntentResolutionResult, verdictHolds, INTEGRATION_DISPATCH_SECRET);
  const dispatch = (result.dispatch ?? {}) as Record<string, unknown>;
  return { ...result, dispatch: { ready: verdictHolds.ready, ...dispatch, verdict } };
}

/**
 * The holds a resolve result's `dispatch.verdict` signed (its payload, read without verifying it), or undefined when the
 * result carries none. For a test whose expected outcome depends on live AI output: it reads which holds resolveIntent
 * found, and so whether dispatchIntent accepts an override, instead of guessing from the result's other fields.
 */
export function signedHolds(result: { dispatch?: { verdict?: unknown } } | undefined):
  | { ready: boolean; withheld: string[]; noOverride: string[] }
  | undefined {
  const verdict = result?.dispatch?.verdict;
  if (typeof verdict !== 'string') return undefined;
  const { ready, withheld, noOverride } = JSON.parse(Buffer.from(verdict.split('.')[1] ?? '', 'base64url').toString('utf8'));
  return { ready, withheld, noOverride };
}
