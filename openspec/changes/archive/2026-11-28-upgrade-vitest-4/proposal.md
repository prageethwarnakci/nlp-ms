## Why

`.nsprc` holds four accepted audit exceptions, all from the vitest chain, which is devDependency only: GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (`tinypool`, critical) and GHSA-qxg6-89mg-rqv8 (`@vitest/mocker`, moderate) expire on 2027-01-15 (`.nsprc:15`, `:20`, `:10`), and GHSA-82fw-gwwq-j7x9 (`vitest` and `@vitest/mocker`, moderate) on 2027-02-10 (`.nsprc:5`). CI's `Security Analysis` job runs `npx --no-install better-npm-audit audit --level moderate` (`.github/workflows/ci.yml:638`), and an expired exception makes it exit 1 (measured 2026-11-26 in the archived `extend-nsprc-vitest-exceptions`). `package.json:121` and `:130` still ask for `^3.2.4`; 3.2.6 is installed. Measured 2026-11-27 on a scratch lockfile: with vitest 4.1.12 the audit exits 0 with an empty `.nsprc`. This change plans that upgrade, to merge before 2027-01-15.

## What Changes

- Raise `vitest` and `@vitest/ui` from `^3.2.4` to `^4.1.12` (`package.json:130`, `:121`) and regenerate `package-lock.json`.
- Keep `vite` on 7.x with a direct devDependency instead of letting npm float it to 8.x (design D2; the owner confirms, see Open Questions).
- Apply the fixes the vitest 4 migration guide forces in this repo, found by grep and not yet by a run: the integration config's `poolOptions.forks.maxForks` (`vitest.integration.config.ts:12-16`), the `--poolOptions.forks.maxForks` flag in `tests/integration/infrastructure/run-integration-tests.sh` (`:566`, `:1721`, `:1766`) and the guard test that asserts it (`tests/integration/infrastructure/vitest-invocation-race-guard.test.ts:85-109`), and arrow-function constructor mocks in four unit test files. Anything else only a run shows is fixed in the same PR, one task each.
- Remove the four `.nsprc` entries in the same PR if, and only if, the audit exits 0 without them. Editing `.nsprc` needs the owner's explicit go-ahead.
- Add changelog fragment `changelog.d/upgrade-vitest-4.misc.md`.
- Not changed: vitest 5, anything under `@ai-sdk`, the audit level, `engines`, GHSA-866g-f22w-33x8 (low, unfixed, its own follow-up), and test code beyond what the migration forces.
- Nothing is implemented by this proposal: it adds only `openspec/changes/upgrade-vitest-4/`.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
(none: dev-tooling and dependency-audit housekeeping with no spec-level behavior change, so the change sets `skip_specs: true` in `.openspec.yaml`, as the archived `extend-nsprc-vitest-exceptions` did. `ls openspec/specs | grep -iE 'audit|nsprc|vitest|test'` on 2026-11-27 printed `fixed-connectivity-domain-test-coverage`, `test-code-static-checks` and `unit-test-coverage`, and `grep -rln vitest openspec/specs` printed nothing, so no capability spec covers the test runner or the audit. `test-code-static-checks` governs the lint and type-check baselines that this change must not raise; it needs no requirement change.)

## Impact

- `package.json` and `package-lock.json`: two devDependency ranges raised and one added (`vite`), a lockfile change that the design sizes (609 packages in the scratch lock against 618 now, 15 version changes).
- `vitest.integration.config.ts`, `tests/integration/infrastructure/run-integration-tests.sh`, `tests/integration/infrastructure/vitest-invocation-race-guard.test.ts`, up to four unit test files, and the comments and docs that name `maxForks` (listed in design Context).
- `.nsprc`: four entries removed, after the owner's go-ahead.
- CI: the `Security Analysis` job stops depending on exceptions; the `build` job (lint, build, `typecheck:tests`, `npm run test:unit`, `.github/workflows/ci.yml:65-75`) and the 14 `integration-test` matrix jobs run the new vitest.
- No runtime code or image change: the notes in `.nsprc` say the chain is dev-only, and the archived change measured that `npm ls tinypool @vitest/mocker vitest --omit=dev --all --package-lock-only` is empty on the current lockfile.
- Deadline: merge before 2027-01-15, 49 days from 2026-11-27.
