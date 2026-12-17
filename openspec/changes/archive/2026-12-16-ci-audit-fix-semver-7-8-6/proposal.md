## Why

On `main` at `59ddb2a7`, `npx --no-install better-npm-audit audit --level moderate` exits 1 and prints `1 vulnerabilities found. Node security advisories: 1253088`. It is the step `Run dependency security audit` of the job `Security Analysis` (`.github/workflows/ci.yml:852-853`), so the mirror CI fails at it in the runs listed in GitHub #688 (49705622791 and 49705202736, both of 2026-12-16). The advisory is GHSA-rfgr-cjwv-66j6, published 2026-12-15T21:16:58Z, moderate in npm's scale: `semver` parses a crafted version range with a regular expression denial of service. For the 7.x line it covers `>= 7.0.0, < 7.8.6`, and 7.8.6 is the first patched release (`gh api /advisories/GHSA-rfgr-cjwv-66j6`).

`package-lock.json` holds one `semver`, 7.7.3 (`node_modules/semver`, line 6793, not marked `dev`), and `package.json` does not name it. Three lock entries ask for it: `jsonwebtoken` 9.0.3 (`^7.5.4`, a runtime dependency of the root package; `src/core/git-utils.ts:18` imports it and `:86-93` signs the GitHub App token with it), `better-npm-audit` 3.11.0 (`^7.6.3`) and `@typescript-eslint/typescript-estree` 8.73.0 (`^7.7.3`), both reached from `devDependencies`. 7.8.6 satisfies all three ranges. The lock did not change between the last green run and the red ones: a new advisory made the unchanged lock fail.

#688 lists two ways as an owner decision: update the lockfile, or record the advisory in `.nsprc` with a reason and an expiry. The order that this repository records for audit advisories is a safe in-range update first, then a range bump, then `overrides`, and an `.nsprc` exception last, which needs the user's explicit approval (`openspec/changes/archive/2026-11-21-ci-audit-fix-2026-11/design.md:40-42` and `:56`). The first rung fits here, so this change takes it and adds no exception.

## What Changes

- `package-lock.json`: the `version`, `resolved` and `integrity` of `node_modules/semver` go from 7.7.3 to 7.8.6, made with `npm update semver --package-lock-only --ignore-scripts --no-audit --no-fund`. No other lock entry changes, and `package.json` and `.nsprc` (which stays `{}`) are untouched.
- `changelog.d/688-bump-semver-7-8-6.misc.md`.
- Not breaking: no MCP tool schema, REST shape or other published contract changes.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This is dependency maintenance: it changes which patch release of a library the lock resolves, not what the product does, so the change sets `skip_specs: true`.

## Impact

- `package-lock.json` (3 lines) and `changelog.d/688-bump-semver-7-8-6.misc.md` (new).
- Runtime: `jsonwebtoken` loads `semver` 7.8.6 instead of 7.7.3 when `src/core/git-utils.ts` is loaded. `better-npm-audit` (the CI audit) and `@typescript-eslint/typescript-estree` (lint) load it too, in development and CI.
- Not covered: whether text from outside can reach the range parsing of `semver` in this repository or in its dependents was not analysed (the three dependents' calls found by `grep` take a range written in the package; their callers were not traced). The low `minimatch` advisory GHSA-3924-r96c-gp9w (below the level of the CI step), #687 and `.nsprc` are not part of this change.
