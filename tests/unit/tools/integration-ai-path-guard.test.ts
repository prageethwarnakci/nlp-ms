import { describe, test, expect } from 'vitest';
import { expectAiPathRan } from '../../integration/tools/helpers/ai-path-guard.js';

// OpenSpec `harden-location-gate-message-test` (design D2, D5). expectAiPathRan is the
// guard that every AI-dependent integration test in
// tests/integration/tools/intent-resolution-location-gate-messages.test.ts calls first.
// When resolveIntent reports AI_PATH_FAILED it throws a plain Error whose message names the
// input and quotes each AI_PATH_FAILED warning's own message, so the provider's text
// ("Error during investigation: ...") reaches the CI log and the existing one-shot rerun
// can match it. It never skips and never retries; it only reports loudly.

// Copy of the CI rerun grep in .github/workflows/ci.yml, step "Re-run failed test file on
// known AI-provider-transient failure" (`grep -qE "Error during investigation|API error:|sampling error"`).
// If that pattern changes, change this copy with it.
const CI_RERUN_SIGNATURE = /Error during investigation|API error:|sampling error/;

const INTENT = 'spin up LB in Sydni DC';

function warning(reason: string, message: string) {
  return { code: 'VALIDATION_WARNING', reason, message, httpStatus: 200 };
}

function thrownMessage(fn: () => void): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error('expected expectAiPathRan to throw, but it returned');
}

describe('expectAiPathRan', () => {
  test('throws when the AI path failed with a provider error: the message carries the CI rerun signature, the input and the warning text', () => {
    const providerFailure = warning(
      'AI_PATH_FAILED',
      'AI resolution failed (Error during investigation: This operation was aborted); this result is from the deterministic path only.',
    );
    const message = thrownMessage(() => expectAiPathRan({ warnings: [providerFailure] }, INTENT));

    expect(message).toBe(`AI path failed for "${INTENT}": ${providerFailure.message}`);
    expect(message).toMatch(CI_RERUN_SIGNATURE);
    expect(message).toContain(INTENT);
    expect(message).toContain(providerFailure.message);
  });

  // A failure with none of the three CI phrases is still reported loudly and names the input,
  // but it has no CI-rerun signature, so CI will NOT retry it (the workflow's else branch).
  // That is deliberate and recorded here as the honest limit of this guard.
  test('throws and names the input when the AI_PATH_FAILED message carries no CI rerun signature (so CI will not retry it)', () => {
    const noSignature = warning(
      'AI_PATH_FAILED',
      'AI resolution failed (Could not parse the AI response); this result is from the deterministic path only.',
    );
    const message = thrownMessage(() => expectAiPathRan({ warnings: [noSignature] }, INTENT));

    expect(message).toBe(`AI path failed for "${INTENT}": ${noSignature.message}`);
    expect(message).not.toMatch(CI_RERUN_SIGNATURE);
  });

  test('joins the messages of every AI_PATH_FAILED warning with " | " and ignores other warnings', () => {
    const first = warning('AI_PATH_FAILED', 'AI resolution failed (API error: 503); this result is from the deterministic path only.');
    const other = warning('LOCATION_NOT_GROUNDED', 'Location "x" was resolved but could not be verified deterministically.');
    const second = warning('AI_PATH_FAILED', 'AI resolution failed (sampling error); this result is from the deterministic path only.');
    const message = thrownMessage(() => expectAiPathRan({ warnings: [first, other, second] }, INTENT));

    expect(message).toBe(`AI path failed for "${INTENT}": ${first.message} | ${second.message}`);
    expect(message).not.toContain(other.message);
  });

  test('does not throw when the result carries other warnings only', () => {
    const result = { warnings: [warning('LOCATION_NOT_GROUNDED', 'Location "x" was resolved but could not be verified deterministically.')] };

    expect(() => expectAiPathRan(result, INTENT)).not.toThrow();
  });

  test('does not throw when the result has no warnings at all', () => {
    expect(() => expectAiPathRan({ warnings: undefined }, INTENT)).not.toThrow();
  });
});
