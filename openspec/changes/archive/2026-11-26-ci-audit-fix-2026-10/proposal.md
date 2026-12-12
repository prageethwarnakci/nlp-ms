## Why

The `Security Analysis` CI job (`.github/workflows/ci.yml:530-562`) runs
`npx --no-install better-npm-audit audit --level moderate` and currently
fails with 33 advisories at moderate or above, affecting 17 packages:
`@grpc/grpc-js`, `@modelcontextprotocol/sdk`, `@simple-git/argv-parser`,
`@vitest/mocker`, `body-parser`, `fast-uri`, `handlebars`, `hono`,
`ip-address`, `proxy-addr`, `simple-git`, `source-map-js`, `tinypool`,
`undici`, `vite`, `vitest`, `zod`. This is not caused by any open PR: the same
33 advisories reproduce on a clean checkout of `main` (verified 2026-10-26,
exit 1), and the job also failed on PR #150, which touches no dependency
file. The advisories are newly published against versions already in
`package-lock.json`, so the job will stay red for every PR until the
lockfile moves.

## What Changes

- Update the vulnerable packages to their fixed versions with **targeted**
  `npm update <package…>` calls, not a blanket `npm update` / `npm audit fix`.
- **Do not touch** `ai` or any `@ai-sdk/*` package. `.nsprc` records
  (GHSA-866g-f22w-33x8, expires 2026-12-10) that bumping that family breaks
  the tool-call loop in `src/core/providers/vercel-provider.ts`; a blanket
  update would pull `@ai-sdk/provider-utils` 4.0.30 → 4.0.62 among others.
- Migrate `simple-git` 3.36.0 → 4.0.2 (4 advisories: GHSA-x6jw-m9v5-85vh
  critical, GHSA-g4wm-2vf7-vfgr and GHSA-858h-whjf-mvg5 high, plus
  GHSA-v5rq-49vh-5v5c critical in `@simple-git/argv-parser`). v4 removed the
  default export, so `src/core/git-utils.ts:15` moves to the named
  `simpleGit` import and the module mock in
  `tests/unit/core/git-utils-override-auth.test.ts` moves to a named export.
  Add a unit test that drives the real (unmocked) library against a local
  repository, since the existing mock cannot detect a v4 behavior change.
- Add three `.nsprc` exceptions for the vitest dependency chain, expiring
  2026-12-10 like the two existing entries: GHSA-qxg6-89mg-rqv8
  (`@vitest/mocker`, moderate), GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr
  (`tinypool`, critical). All three sit under `vitest`, a devDependency that
  is absent from the production dependency tree (`npm ls --omit=dev` shows
  none of them), and clearing them needs a vitest major bump (4.1.12+ / 5.x)
  across the whole unit and integration suite, deferred for the same reason
  as GHSA-82fw-gwwq-j7x9. Both this migration and these exceptions were
  explicitly approved by the user on 2026-10-26. No other `.nsprc` change.
- Add changelog fragment `changelog.d/ci-audit-fix-2026-10.misc.md`.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
(none — dependency maintenance; no spec-level behavior changes, so the change
sets `skip_specs: true`)

## Impact

- `package-lock.json` (and `package.json` only if a range must be raised, for
  example a direct dependency whose fixed version is outside its current
  range).
- Runtime code paths that use updated direct dependencies:
  `handlebars` (`src/core/shared-prompt-loader.ts`),
  `@modelcontextprotocol/sdk` (MCP server), and `simple-git`
  (`src/core/git-utils.ts`, `package.json` range becomes `^4.0.2`; one source
  line and one existing unit-test mock change, plus one new unit test file).
- `.nsprc`: three new accepted-advisory entries (vitest chain, dev-only).
- CI: `Security Analysis` should go green. Other CI jobs are unchanged in
  content but rerun against the new lockfile.
- Sequencing: CI's `AI_MODEL` repository variable is `gpt-6-luna`, which
  needs the routing fix in PR #150. A branch cut from `main` before that
  merges gets `AI_PATH_FAILED` in its AI-dependent integration jobs, so this
  branch is built and verified locally and is not pushed until #150 has
  merged (then rebased onto the new `main`).
