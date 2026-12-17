## Context

See proposal.md - Why. Current state (paths and line numbers on main at 9b3482ff; each was read at
that revision):

- `tests/integration/tools/intent-resolution-location-gate-messages.test.ts` has four tests on
  three frozen inputs: `spin up LB in Sydni DC` (tests 1 and 2), `create load balancer in
  Nowhereville` (test 3, the agreeing path) and `spin up LB in Sydney DC` (the negative test). Each
  test calls the local `resolve(intent)` (a fresh `POST /api/v1/nlp/resolutions`), so the
  misspelled input is resolved twice. `describe.concurrent` runs the tests together.
- Only test 3 asserts that `AI_PATH_FAILED` is absent, as a tripwire against a deterministic-only
  fallback. Tests 1, 2 and the negative test do not look at it.
- CI's "Re-run failed test file on known AI-provider-transient failure" step reruns a failed file
  once only if `./tmp/integration-full.log` matches
  `Error during investigation|API error:|sampling error` (`.github/workflows/ci.yml`, run block
  near the end of that step). The text comes from the failing diff or error message that vitest
  prints; an `AI_PATH_FAILED` warning's `message` has the form `AI resolution failed (Error during
  investigation: ...); this result is from the deterministic path only.` The runner also captures
  `kubectl logs --tail=500` of the server pod on a test failure, which can contain the same text.
- A failure with no signature is deliberately not retried (the same step's `else` branch).
- The server already retries the AI call up to three times on 401, 403, 408, 429 and 5xx
  (`src/core/tool-loop-retry.ts`), so a test-level retry would stack on both.
- No intent integration file has a skip guard (`grep` for `skipIf`, `test.skip`, `ctx.skip` over
  `tests/integration/tools/intent-*.test.ts` finds none); `skipIf` appears only in
  `copilot-provider.test.ts`, gated on environment variables.
- Vitest is 3.2.x (`package.json`), where `ctx.skip()` inside a running test exists, which is why
  rejecting it is a decision and not a limitation (D3).
- A vitest `expect` failure's `message` holds only a one-line summary; the received value is in
  the reporter's diff block. A helper that throws its own `Error` therefore controls exactly what
  text reaches the log and can be unit-tested on `message`.

## Goals / Non-Goals

**Goals:**
- One live resolution per distinct input per run.
- A transient provider failure is reported in a form CI's existing rerun recognises, and is never
  turned into a skip or a pass.
- That behaviour is itself tested, so it cannot silently regress.

**Non-Goals:**
- No skip, no in-test retry, no change to expected values, inputs or the other test files.
- No new CI step or workflow change.
- No attempt to make a semantic miss (the AI returning a different value without an error)
  retryable: it has no signature and stays a hard failure.

## Decisions

**D1. Memoize the resolution per input.** A `Map<string, Promise<any>>` inside the `describe`
returns the same in-flight promise to every test asking for the same intent. Tests 1 and 2 can no
longer disagree, one call is saved, and the concurrent tests still run concurrently (they await
the same promise). The shared object is treated as read-only; the helpers only filter and read
it. Alternative rejected: resolving once in `beforeAll`. It would hide which test's failure a
provider error belongs to and would run all three calls serially before any test starts.

**D2. Every test asserts the AI path ran, through a shared helper.** `expectAiPathRan(result,
intent)` in `tests/integration/tools/helpers/ai-path-guard.ts` is called first in each test. If
`result.warnings` holds `AI_PATH_FAILED` entries it throws `AI path failed for "<intent>": <each
warning's message>`, so the log carries `Error during investigation` (or `API error:`, `sampling
error`) whenever the provider says so, and the rerun fires. It is a plain `Error`, not a vitest
`expect`, because the text must be in the message and be unit-testable. Applying it to the
negative test as well keeps the claim uniform: a pass means both paths ran. Alternative rejected:
only strengthening the kept-divergence test. The same blind spot would remain in the others.

**D3. No skip.** `ctx.skip()` works in Vitest 3.2, but a skipped test is neither a failure nor a
rerun trigger, so a transient outage silently loses the coverage, and a code change that breaks
the AI path would turn every AI-dependent test into a skip. Failing loudly with the signature is
the repo's existing recovery path.

**D4. No in-test retry.** The server retries three times and CI reruns once; a third layer
multiplies worst-case latency (the CI workflow already records that stacked retries did exactly
that). The existing bounded-retry style in `domain-ambiguity-override-gate.test.ts` is for a
different problem (reaching a target response shape).

**D5. The helper is unit-tested, test first.** The unit test calls the helper with synthetic
results: one carrying an `AI_PATH_FAILED` warning whose message includes `Error during
investigation`, one carrying a `PARSE_FAILURE`-style `AI_PATH_FAILED` without a signature, one with
no such warning, one with `warnings` undefined. It asserts the thrown text matches the CI grep
pattern in the first case (a copy of the pattern lives in the test with a comment pointing at
`ci.yml`), contains the input and each warning message, and that nothing is thrown otherwise. The
second case documents honestly that a provider-less failure carries no signature and will not be
rerun.

**D6. What stays exposed, recorded in the file header.** A semantic miss, where the AI returns
`resolved:true` but a different location, has no signature and fails loudly with no retry. The
admission rule (an input is frozen only after five identical resolve-only runs) is the mitigation
and is unchanged.

## Risks / Trade-offs

- [The CI grep pattern changes and the unit test's copy goes stale] -> The unit test comment names
  the workflow line, and the pattern is a three-alternative regex a reviewer can compare at a
  glance; a mismatch would show in review, not silently.
- [Sharing one resolution couples the tests' outcomes] -> Intended: they describe the same
  response. Assertions are read-only, and the tests on that response are independent checks.
- [The helper masks a real regression by classifying it as transient] -> It never classifies: it
  only reports `AI_PATH_FAILED` loudly. Whether CI reruns is decided by the existing grep, and a
  genuine failure that reproduces on the rerun still fails the job.

## Migration Plan

No migration. Test-only; revert restores the previous file.

## Open Questions

None.
