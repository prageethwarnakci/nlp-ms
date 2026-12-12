## Why

The `Security Analysis` CI job (`.github/workflows/ci.yml:530-559`) runs
`npx --no-install better-npm-audit audit --level moderate` and currently fails
with 9 advisories (npm ids 1243661, 1246356, 1246358, 1244013, 1246368,
1246369, 1246373, 1246374, 1244623) on `hono`, `@hono/node-server`, `glob` and
`minimatch`. This is not caused by any open PR: PR #152 changes no dependency
file, and the same 9 advisories reproduce on a clean checkout of `main`
(`70bc77ca`). All nine GHSAs were published after the last green run
(2026-10-27) against versions already in `package-lock.json`, so the job stays
red for every PR until the lockfile moves.

## What Changes

- Refresh the vulnerable packages with a **targeted** `npm update <names>`
  (lockfile only, no `package.json` range change): `hono`,
  `@hono/node-server`, `glob`, `typescript-eslint` and the
  `@typescript-eslint/{parser,eslint-plugin,typescript-estree}` family. Clears
  7 of the 9 advisories, including all four `hono` and all three
  `@hono/node-server` ones.
- Add one scoped `overrides` entry, `"archiver-utils": { "glob": "^14.0.2" }`,
  to clear the last 2 (`GHSA-3g3m-2fjr-6pw4`, `GHSA-g3hv-75wg-m249`). They sit
  on a dev-only path (`@testcontainers/postgresql` > `testcontainers` >
  `archiver` > `archiver-utils` > `glob@10`) with no in-range fix: `glob@10`
  has no patched release, and the latest releases of `archiver-utils` (5.0.2)
  and `testcontainers` (12.2.2; this repo is on 12.0.4) still pin it.
- **Do not touch** `ai` or any `@ai-sdk/*` package (`.nsprc` records under
  GHSA-866g-f22w-33x8 that bumping that family breaks the tool-call loop in
  `src/core/providers/vercel-provider.ts`). Do not run `npm audit fix` or a
  blanket `npm update`.
- No `.nsprc` change. Existing exceptions (vitest chain, expiring 2026-12-10)
  are untouched.
- Add changelog fragment `changelog.d/ci-audit-fix-2026-11.misc.md`.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
(none — dependency maintenance; no spec-level behavior changes, so the change
sets `skip_specs: true`)

## Impact

- `package-lock.json` and `package.json` (one new `overrides` entry only).
- Runtime paths using updated packages: `hono` and `@hono/node-server` are
  **production** dependencies pulled in by `@modelcontextprotocol/sdk`
  (`@hono/node-server` is required by the SDK's `server/streamableHttp.js` and
  used from `src/interfaces/mcp.ts`). The repo never imports `hono`,
  `@hono/node-server`, `glob`, `minimatch` or `archiver` directly.
- Dev tooling: `typescript-eslint` 8.65.0 -> 8.73.0 (minor) affects `npm run
  lint`; `glob` 13 -> 14 is a transitive major whose only consumer is
  `@types/glob`; the override moves `glob` 10 -> 14 under `archiver-utils`
  (test infrastructure only, via testcontainers).
- Not in scope: `packages/agentic-tools` has its own lockfile with unrelated
  advisories; CI does not audit it.
- Merge ordering: PR #152 (`rename-regex-path-failed-warning`) is red on this
  same job and should be updated onto `main` after this lands.
