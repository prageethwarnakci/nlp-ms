## Why

Nothing checks the repository's test code. `npm run lint` is `eslint src/` (`package.json:59`) and `tsconfig.json` includes only `src/**/*` and excludes `**/*.test.ts` (`tsconfig.json:24-32`), so a green lint, `tsc` or CI `build` job says nothing about `tests/`. Three recent PRs (#181, #186, #187) each had to say so in their notes. Measured on main `3be37ac5`: type-checking `tests/` gives 115 type errors (93 in `tests/unit`, 22 in `tests/integration`, none in `src/`) and `eslint tests/` gives 807 errors in 72 of 196 files (759 `no-explicit-any`, 43 `no-unused-vars`, 5 `no-require-imports`), and recent PRs keep adding to them (24 eslint errors on lines written by #183, #186 and #187). Turning either check on as a plain gate would fail today, and clearing 115 + 807 errors in one change would touch dozens of files that other work is editing.

## What Changes

- Both checks run on `tests/` with a **ratchet**: the existing errors are recorded in a committed baseline, and only errors beyond the baseline fail. Nothing is burned down in this change.
- ESLint: `npm run lint` covers `src/` and `tests/`, using ESLint's built-in bulk suppressions (`eslint-suppressions.json`, generated once with the lockfile's tool versions) and passing on suppressions that no longer occur, so fixing an error never fails a PR.
- Type-check: a new `tsconfig.test.json` and `npm run typecheck:tests`, which runs `tsc --noEmit` over `src/` and `tests/` and compares the errors per file and error code with a committed baseline; a small script does the comparison, ignores line numbers and fails closed if `tsc` does not run.
- A unit test pins the baselines' ceilings (807 lint errors, 110 type errors), so absorbing new errors into a regenerated baseline needs a visible edit to a test constant as well as to the baseline.
- CI: the `build` job's existing lint step now covers tests (same command), a new step runs `npm run typecheck:tests` after the build, and the manual fork-PR workflow gets the same two; the build's own lint (`prebuild`) stays on `src/` so the tests are linted once.
- Docs: what `npm run lint` and `npm run typecheck:tests` cover, and the one command to tighten each baseline.
- No change to any rule, rule severity or test, and no change to `src/` or production behaviour.

## Capabilities

### New Capabilities
- `test-code-static-checks`: test code is linted and type-checked in CI with a baseline of existing errors, new errors fail, and the baselines can only be tightened without a visible override.

### Modified Capabilities

None.

## Impact

- `package.json` (the `lint` and `prebuild` scripts and five new scripts: `lint:src`, `lint:tighten`, `lint:baseline`, `typecheck:tests`, `typecheck:tests:update`), `eslint-suppressions.json` (new, 72 file entries), `tsconfig.test.json`, `typecheck-tests-baseline.json` (new), a script under `scripts/`.
- `.github/workflows/ci.yml` (`build` job) and `.github/workflows/test-fork-pr.yml`.
- New unit tests under `tests/unit/ci/` (including one that runs the real `eslint` and the real script on a fixture tree); no test is edited. No cluster-based integration test applies to a lint and type-check script; that exception is recorded in the design (D7) for the owner to approve.
- Docs: `CONTRIBUTING.md` and the verification lines in `.claude/agents/coder.md` and `.dot-agent-deck.toml` that say "run `npm run lint`".
- CI cost: lint grows by about 2 s (measured 2.3 s for `eslint tests/`) and the type-check adds about 3 s (measured 3.1 s); the `build` job's linter step took 4 s and its build 10 s on the latest PR run.
- Not in scope: burning down the existing errors, `packages/agentic-tools/tests` (no lint script today), changing rules, and the unused legacy `.eslintrc.json` (flat `eslint.config.js` is the config that runs).
