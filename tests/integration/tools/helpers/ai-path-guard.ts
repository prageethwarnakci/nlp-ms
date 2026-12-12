/**
 * Guard for integration tests whose expected values depend on the AI path having run
 * (OpenSpec change harden-location-gate-message-test, design D2).
 *
 * resolveIntent runs the AI tool-loop and the deterministic path concurrently. When the AI
 * provider fails (or the AI returns resolved:false), the server falls back to the
 * deterministic result and adds an AI_PATH_FAILED warning whose own message carries the
 * provider's text, for example "AI resolution failed (Error during investigation: This
 * operation was aborted); this result is from the deterministic path only.".
 *
 * expectAiPathRan throws a plain Error (not a vitest `expect`, whose message holds only a
 * one-line summary) naming the input and quoting each such warning, so that text reaches the
 * CI log. CI's step "Re-run failed test file on known AI-provider-transient failure"
 * (.github/workflows/ci.yml) greps that log for `Error during investigation|API error:|sampling
 * error` and reruns the failed file once when it matches.
 *
 * It only reports: it never skips, never retries and never classifies a failure as transient.
 * A failure whose message carries none of those phrases is not rerun by CI. Pure and
 * dependency-free so it can be unit-tested (tests/unit/tools/integration-ai-path-guard.test.ts).
 */
export function expectAiPathRan(result: any, intent: string): void {
  const warnings: any[] = Array.isArray(result?.warnings) ? result.warnings : [];
  const failed = warnings.filter((warning) => warning?.reason === 'AI_PATH_FAILED');
  if (failed.length === 0) return;

  const messages = failed.map((warning) => String(warning.message ?? '(AI_PATH_FAILED warning without a message)'));
  throw new Error(`AI path failed for "${intent}": ${messages.join(' | ')}`);
}
