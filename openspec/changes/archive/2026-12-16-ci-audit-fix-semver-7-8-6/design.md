## Context

See proposal.md for the problem. What shapes the approach:

- `npm update semver --package-lock-only --ignore-scripts --no-audit --no-fund` changes the lock and nothing else. In this worktree it changed three lines (`version`, `resolved` and `integrity` of `node_modules/semver`) and left `package.json` alone. A script that compares the lock on `main` with the new one entry by entry finds 606 package entries before and after, none added or removed, one changed; the fields outside `packages` and the root entry are equal.
- `npm view semver dist-tags` prints `latest: 7.8.6`, so the first patched 7.x release is also the newest. 7.8.6 was published on 2026-11-02T17:05:43Z by GitHub Actions, 43 days before the advisory. Its `package.json` has no install-time script and no dependency, and `engines.node` is `>=10`, as in the lock entry of 7.7.3.
- `npm audit` and `better-npm-audit` read the lock, not `node_modules`: the CI command went from exit 1 to exit 0 after the lock changed, while the linked `node_modules` still held 7.7.3. That link, from this worktree to the primary checkout's install, holds `semver` 7.7.3 (`node -p` on its `package.json`), so a unit test run there loads 7.7.3 and says nothing about this change.
- The plugin `packages/agentic-tools` has its own lock, which has no `semver` entry (`grep -c semver` prints 0). Its audit step (`.github/workflows/ci.yml:861-865`) runs after the root one.

## Goals / Non-Goals

**Goals:**
- `npx --no-install better-npm-audit audit --level moderate` exits 0 at the repository root, with nothing else in the lock moved.

**Non-Goals:**
- No `.nsprc` exception, no `overrides` entry and no `package.json` change.
- Not the low `minimatch` advisory (below the level of the step), not #687, and no analysis of whether the denial of service is reachable from this repository's code.

## Decisions

**D1. A one-entry update of the lock, not an exception.** The recorded order (proposal.md) puts the in-range update first and an `.nsprc` exception last. Alternatives: an `.nsprc` exception with a reason and an expiry (rejected: it leaves the covered range in the tree and needs the user's explicit approval, and an update that fits exists); an `overrides` entry (rejected: the three ranges already accept 7.8.6, so it would add a `package.json` change for nothing); `npm audit fix` or a bare `npm update` (rejected: they are not scoped to one package, and the point of the check is that only `node_modules/semver` moves).

**D2. The version is 7.8.6.** It is the first release outside the advisory's range, and the one that `npm update` picked (the newest that satisfies the three ranges), so there was no version to choose.

**D3. No test that pins the version.** PR #571 added `tests/unit/ci/protobufjs-lock-patched.test.ts` for `protobufjs` (73 lines: a table of first patched versions and two helpers); the one-package bumps #252 (`cross-spawn`) and #260 (`ws`) added none. The audit step already fails on a lock that resolves a covered `semver`, and that is how #688 was found. A pin would have to hold the three lines of this advisory (5.7.3, 6.3.2 and 7.8.6) and the next advisory would edit it, and a new test file adds scope to a three-line change.

**D4. Verify on a real install.** `npm ci --ignore-scripts` of the new lock in the worktree, in place of the link to the primary checkout's `node_modules`, so that the scoped unit tests load 7.8.6. The link is removed before that, because npm's documentation says `npm ci` removes an existing `node_modules` before it installs, and the link would point it at the primary checkout's. `npm ci --dry-run` runs in a scratch directory that holds copies of `package.json`, `.npmrc` and the lock. A negative control, the lock with `semver` at 7.4.0, shows that the dry run can fail.

## Risks / Trade-offs

- [7.7.3 to 7.8.6 spans seven releases, and the fix replaces a regular expression with a scanner (a new file, `internal/trim-comparator-whitespace.js`), so range-parsing code changed] → The `semver` calls that `grep` finds in the three dependents take a range written in the package (`jsonwebtoken`: three `satisfies(process.version, <fixed range>)`; `better-npm-audit`: `'<=8.13.2'`; `@typescript-eslint/typescript-estree`: a range built from a version number in the package). The two groups of scoped unit test files (4 files and 52 tests; 5 files and 86 tests) pass on the installed 7.8.6, a throwaway script signs and verifies RS256 and PS256 tokens with the real `jsonwebtoken`, and the mirror CI runs the full matrix on the pull request.
- [A new release of a package in the supply chain] → The integrity in the lock equals the registry's (`npm view semver@7.8.6 dist.integrity`; `npm pack` prints the same). The release has no install-time script and no dependency, and a `grep` of the lines added since 7.7.3 for process, network, filesystem and evaluation calls finds none. The registry signatures and the provenance attestation were not verified.
- [The lock was written with Node v26.15.0 and npm 11.21.3, while the CI job uses Node 24.x] → The three values that changed are the registry's, the fields outside `packages` and the root entry equal those on `main`, and `npm ci` in the job installs from the lock, which checks each tarball against its integrity.
- [The next `semver` advisory fails the audit again] → The same order applies. A lock that holds a covered release fails the audit step.

## Migration Plan

Nothing to migrate. To roll back, revert the commit: the lock returns to 7.7.3, and the audit step fails again because the advisory still covers it.
