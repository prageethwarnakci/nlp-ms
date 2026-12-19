## Fix CI Security Analysis Failure

CI's `Security Analysis` job (`better-npm-audit`) was failing on pre-existing advisories across several transitive dependencies.

Resolved with non-breaking `npm audit fix` (lockfile-only, no `package.json` changes): `fast-uri` 3.1.5 → 3.1.7 (via `ajv`), `@humanfs/node` 0.16.7 → 0.16.8 (with `@humanfs/core` 0.19.1 → 0.19.2, via `eslint`), `fflate` 0.8.2 → 0.8.3 (via `@vitest/ui`), `qs` 6.15.2 → 6.16.0 (via `body-parser`/`express`), `hono` 4.13.0 → 4.13.7, `js-yaml` 4.3.1 → 4.3.2.

Two remaining moderate advisories only have `--force`/breaking fixes and are recorded as time-boxed exceptions in `.nsprc` rather than applied blindly:
- `GHSA-82fw-gwwq-j7x9` (`@vitest/mocker`) — fix requires `vitest@5.0.0`, a breaking major bump; `vitest` is a devDependency never shipped in the production image.
- `GHSA-866g-f22w-33x8` (`@ai-sdk/provider-utils`) — fix bumps the entire `@ai-sdk/*` family (and `ai`) and was confirmed live to break `src/core/providers/vercel-provider.ts`'s tool-call loop (`tests/unit/core/providers/vercel-provider.toolloop.test.ts` goes from passing to the executor never being called). Needs a dedicated adaptation of `vercel-provider.ts`, not a version bump bundled into a security-lockfile PR.

`npx --no-install better-npm-audit audit --level moderate` now exits 0 (two documented exceptions, zero unhandled findings).
