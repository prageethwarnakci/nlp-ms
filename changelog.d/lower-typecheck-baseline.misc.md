## Lower the test-code type-check baseline and its ceiling from 107 to 80 errors

`typecheck-tests-baseline.json` records 80 type errors in 31 files instead of 107, and `TYPE_ERROR_CEILING` in `tests/unit/ci/static-check-baselines.test.ts` goes from 107 to 80.

Why: the vitest 4 upgrade fixed the type errors it introduced, and that left six file and error-code pairs below the old baseline, so `npm run typecheck:tests` passed with the note that the baseline can be lowered. The pairs are `tests/unit/core/tool-loop-retry.test.ts` TS2345 (8 to 0) and TS2558 (8 to 0), `tests/unit/mcp/server.test.ts` TS2322 (2 to 0), `tests/unit/tools/intent-resolution-concurrent.test.ts` TS2558 (5 to 0), and `tests/unit/tools/knowledge-ask.test.ts` TS2345 (2 to 0) and TS2558 (2 to 0). The baseline was rewritten with `npm run typecheck:tests:update`, without `--allow-increase`, so no count rose and no pair appeared. The file keeps its format (sorted keys, two-space indent, trailing newline).

Nothing else changed: the lint baseline (`eslint-suppressions.json`) and `LINT_ERROR_CEILING` are as they were, and no source file or other test file is touched. The ratchet works as before. A type error above the baseline still fails `npm run typecheck:tests`, and raising the baseline or the ceiling again stays a visible edit that needs `--allow-increase` and a change to the ceiling in the same pull request.
