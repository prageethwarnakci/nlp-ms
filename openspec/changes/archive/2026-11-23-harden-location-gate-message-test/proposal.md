## Why

`tests/integration/tools/intent-resolution-location-gate-messages.test.ts` (added with
`clarify-location-gate-warning-messages`) pins exact warning text on live AI-path
resolutions. Two review comments on PR #175 (Kody) say so: the exact assertions depend on a
live, nondeterministic AI call (High), and there is no explicit handling when the AI is
unavailable (Medium). Reading the file and the CI workflow confirms two concrete weaknesses
behind them:

- Tests 1 and 2 each make their own live call for the same input, so they can disagree with
  each other, and every extra call is another chance for a provider failure.
- A transient provider failure in the kept-`LOCATION_DIVERGENCE` test fails on
  `toMatchObject([{...}])` against an empty array. CI's one-shot rerun only fires when the log
  contains `Error during investigation`, `API error:` or `sampling error`
  (`.github/workflows/ci.yml`, "Re-run failed test file on known AI-provider-transient
  failure"), and that text appears only if the failing diff shows the `AI_PATH_FAILED`
  warning. Only the agreeing-path test checks for it today.

A skip is the wrong fix: a skipped test never triggers the rerun and would hide a code change
that breaks the AI path.

## What Changes

- Test-only. The file resolves each input once and shares that resolution across the
  concurrent tests.
- Every test that depends on the AI path first asserts, through a small shared helper, that no
  `AI_PATH_FAILED` warning is present. On failure the helper throws a message that names the
  input and quotes the warning's own `message` (for example "AI resolution failed (Error
  during investigation: ...)"), so CI's existing signature grep matches and the one-shot rerun
  fires. The test still fails hard: no skip, no in-test retry.
- The helper is pure, so it gets a unit test that proves the thrown text matches the CI
  signature, written first.
- The file header records what stays exposed (a semantic miss, where the AI returns a
  different value without an error, has no signature and fails loudly).
- No expected value, input or product code changes. No spec changes: the change sets
  `skip_specs: true`.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
<!-- None: test-only, no spec-level behavior changes. -->

## Impact

- **Tests**: `tests/integration/tools/intent-resolution-location-gate-messages.test.ts`
  (refactored), a new pure helper `tests/integration/tools/helpers/ai-path-guard.ts`, and a new
  unit test `tests/unit/tools/integration-ai-path-guard.test.ts`.
- **Code, API, docs, audit trail**: none. No changelog fragment of a user-facing type is
  needed; a `misc` fragment is added for the release notes.
- **CI**: no workflow change. The existing rerun step benefits from the clearer failure text.

## Non-goals

- No `ctx.skip` or `skipIf` guard (see Why).
- No in-test retry: the server's tool loop already retries up to three attempts
  (`src/core/tool-loop-retry.ts`) and CI adds one rerun, so another layer multiplies latency.
- No change to the frozen inputs, the admission rule or the assertions' expected text.
- No change to the other intent integration files, none of which has an AI guard today.
