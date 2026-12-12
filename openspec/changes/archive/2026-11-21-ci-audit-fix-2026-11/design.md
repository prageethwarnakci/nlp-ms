## Context

See proposal.md - Why/What Changes. Investigation (2026-11-21, read-only, on
`origin/main` `70bc77ca`; CI command and the 9-advisory result reproduced
locally with `npm ci` then the CI command):

- CI audits the **root only** (`ci.yml:530-559`); `packages/agentic-tools` is
  never audited.
- Seven advisories have a fix inside their parents' declared ranges:
  `hono` (4.13.14 -> >=4.13.16), `@hono/node-server` (2.0.12 -> >=2.1.6) via
  `@modelcontextprotocol/sdk@1.32.2`, `minimatch` under `typescript-estree`
  (fixed by `typescript-eslint` >=8.73.0), and the `glob@13` copy under
  `@types/glob` (`glob: "*"`, fixed in 14.0.2+).
- Two have no in-range fix: `glob@10.5.0` and `minimatch@9.0.9` under
  `archiver-utils@5.0.2` (pins `glob ^10.0.0`). `archiver-utils` is at its
  latest release, and the latest `testcontainers` (12.2.2; the lockfile holds
  12.0.4) still pins `archiver ^7.0.1`, so upgrading it does not help. `archiver@8` drops
  `archiver-utils` but is ESM-only and outside testcontainers' range;
  `npm audit`'s own suggestion is a major downgrade of
  `@testcontainers/postgresql`. All of it is dev-only (`npm ls --omit=dev` is
  empty for these two advisories).
- The root `package.json` already has an `overrides` block (`fast-uri`,
  `hono`).

## Goals / Non-Goals

**Goals:**
- `npx --no-install better-npm-audit audit --level moderate` exits 0 with no
  new `.nsprc` exception.
- No runtime behavior change in the MCP server; no change to `ai` /
  `@ai-sdk/*`.

**Non-Goals:**
- No vitest major bump, no `packages/agentic-tools` audit, no change to the
  existing `.nsprc` entries.
- No blanket `npm update` / `npm audit fix`.

## Decisions

**Targeted `npm update` first, lockfile only.** Preferred order is: safe
in-range update, then range bump, then `overrides`, then `.nsprc` exception
(an exception is the last resort). Seven of nine clear at the first rung, with
no major bump to any direct dependency.

**Scoped override for the archiver-utils path rather than two `.nsprc`
exceptions.** `"archiver-utils": { "glob": "^14.0.2" }` clears the remaining
two. Evidence it is safe: `archiver-utils` calls `glob.sync` only in
`file.js:65` (`file.expand`), nothing in `archiver` / `zip-stream` uses
`util.file`, `glob@14.0.6` still ships a CJS `require` export with
`exports.sync` and supports Node `18 || 20 || >=22`, and a smoke test on a
scratch lockfile (`archiver-utils.file.expand` returned files; `archiver('tar')`
produced a valid tar) passed. Alternative considered: `.nsprc` exceptions for
GHSA-3g3m-2fjr-6pw4 and GHSA-g3hv-75wg-m249 (dev-only, expiring 2026-12-10).
Kept as the **fallback** if the override fails verification, because an
exception leaves the vulnerable code in the tree while the override removes it;
adding any exception needs the user's explicit approval.

**The override only takes effect after pruning the lock.** A plain
`npm install --package-lock-only` keeps `archiver-utils/node_modules/glob`
10.5.0. The lock entries under `node_modules/archiver-utils/node_modules/*` and
the hoisted `node_modules/minimatch` (9.0.9) must be deleted before
re-resolving. Expected side effect: `archiver-utils/node_modules/readable-stream`
4.7.0 -> 4.8.0.

## Risks / Trade-offs

- [`hono` / `@hono/node-server` are runtime deps; a regression would hit the
  MCP HTTP transport] → minor/patch bumps inside the SDK's own ranges; verify
  with the MCP transport unit tests and CI's integration jobs
  (`mcp-client-auth`, `version`).
- [`typescript-eslint` 8.73 changes lint results] → run `npm run lint`
  (`eslint src/`); a new lint error is fixed or the bump is narrowed, not
  suppressed.
- [`glob` 10 -> 14 under `archiver-utils` is outside its declared range] →
  dev-only; the only call site is not reached by `archiver` / `zip-stream`;
  testcontainers-backed unit tests exercise archiver; fallback is the
  `.nsprc` route above.
- [Advisories change daily; a new one lands before merge] → re-run the CI
  audit command immediately before pushing and again on the PR.
- [The override is an unvalidated combination upstream] → documented in the
  changelog fragment with the removal condition: drop the override once
  `archiver-utils` (or `testcontainers`) ships a `glob >=14.0.2` range.

## Migration Plan

No data migration and no deploy ordering (lockfile and one `overrides` entry).
Rollback is reverting the PR.
