# Tasks: make `src/mcp/server.ts` unit-testable

Work happens in the worktree `/Users/prageeth.warnak/workspace/ai/nlp-ms-mcp-server-testable`
on branch `mcp-server-testable`. Follow this repo's TDD rule: the unit test for a
piece of behavior is written and seen to fail before the production code that
satisfies it. Run only targeted patterns — never the full `npm run test:unit` or
`npm run test:integration` batch.

## 1. Establish the failing test (RED)

- [x] 1.1 Create `tests/unit/mcp/server.test.ts` targeting the not-yet-existing
      `src/mcp/server-main.ts`, with a `describe('Positive Cases')` /
      `describe('Negative Cases')` structure per this repo's convention.
- [x] 1.2 Write the side-effect assertion: importing the module registers no
      `uncaughtException` / `unhandledRejection` listeners and starts nothing.
      Capture `process.listenerCount(...)` before and after the import.
- [x] 1.3 Write positive coverage for `validateSessionDirectoryOrExit`: a real
      temp directory that exists and is writable passes, and the success line is
      written to stderr.
- [x] 1.4 Write negative coverage: directory missing, path exists but is a file,
      and directory not writable. Assert on both the `FATAL:`/`Solution:` stderr
      text and the `process.exit(1)` call (stub `process.exit`; do not let a test
      actually exit the runner).
- [x] 1.5 Run `npm run test:unit -- mcp/server` and confirm it fails for the right
      reason — module not found — not a typo or a bad matcher. Record the failure
      signature.

## 2. Extract the validation helper

- [x] 2.1 Create `src/mcp/server-main.ts` and move `main()` into it from
      `src/mcp/server.ts`, unchanged in behavior. Keep imports extensionful
      (`.js`) per this repo's convention.
- [x] 2.2 Add exported `validateSessionDirectoryOrExit(sessionDir)` implemented via
      `validateSessionDirectory(sessionDir, true)` from
      `src/core/session-utils.js`, catching what it throws and preserving the
      existing per-branch `FATAL:` / `Solution:` stderr messages and
      `process.exit(1)`.
- [x] 2.3 Replace the inline block at the old `server.ts:51-86` with a call to
      that helper. Delete the now-dead `await import('fs')` / `await import('path')`
      pair if nothing else in the function needs them.
- [x] 2.4 Confirm `server-main.ts` has **no** module-scope side effects: no
      `process.on`, no `main()` invocation, no `process.exit` outside a function
      body.

## 3. Reduce `server.ts` to a thin entrypoint

- [x] 3.1 Leave `src/mcp/server.ts` containing only: the `#!/usr/bin/env node`
      shebang, the import of `main`, the two global `uncaughtException` /
      `unhandledRejection` registrations, and the `main().catch(...)` call.
- [x] 3.2 Optionally add a CommonJS-only `require.main === module` guard as
      defence in depth (design D1). If added, it must not be depended on by any
      test. Skipping this is an acceptable outcome — record which you chose.
- [x] 3.3 Verify by eye that the entrypoint's startup sequence is byte-for-byte
      equivalent in effect to the pre-change file — same handlers, same order.

## 4. Green and verify

- [x] 4.1 Re-run `npm run test:unit -- mcp/server` and confirm all tests pass.
- [x] 4.2 Run `npm run test:unit -- core/session-utils` to confirm the reused
      function's existing coverage still passes and was not disturbed.
- [x] 4.3 `npx tsc --noEmit` — must exit 0. This is the check that catches a bad
      `.js` import specifier on the new module.
- [x] 4.4 `npm run lint` — must exit 0 (it is `eslint src/`, so it does cover the
      two changed source files here, unlike test-only changes).
- [x] 4.5 Confirm the emitted layout is unchanged where it matters: build and
      check `dist/mcp/server.js` still exists at the path the Dockerfile invokes.

## 5. Record the behavior deltas

- [x] 5.1 Note in the PR description that validation is now marginally stricter —
      the reused function adds a `readdirSync` read probe, so a writable-but-
      unreadable directory now fails where it previously passed (design D2).
- [x] 5.2 Note the write-probe filename change from `.mcp-test-write` to
      `.write-test-<timestamp>`.
- [x] 5.3 No changelog fragment: this is an internal refactor with no user-facing
      behavior change. Confirm that judgement still holds at the end of
      implementation, and add one if it does not.

## 6. Close out CR-009 (after the PR merges, not before)

- [x] 6.1 Tick task 6.4 in `openspec/changes/cr009-test-coverage-initiative/tasks.md`.
- [x] 6.2 Mark CR-009 `[RESOLVED]` in
      `.agent-reviews/active/main-2026-07-28-repo-health-check.md` with a dated
      verification note, now that item 24 of 26 is genuinely covered.
- [x] 6.3 All eleven findings then being terminal, move that review file to
      `.agent-exchange/reviews/archive/`.
