## Context

See `proposal.md` for the failure. The gate is
`better-npm-audit audit --level moderate`, which reads `.nsprc` for accepted
advisories. Current `.nsprc` entries: GHSA-82fw-gwwq-j7x9 (vitest, needs a
breaking vitest 5 bump) and GHSA-866g-f22w-33x8 (`@ai-sdk/*` family, breaks
the tool-call loop), both expiring 2026-12-10.

Dry-run `npm update` on `main` (2026-10-26) would change 149 packages including
`@ai-sdk/provider-utils` 4.0.30 → 4.0.62 and the rest of the `@ai-sdk/*`
family, i.e. exactly the bump `.nsprc` documents as breaking. The previous
audit fix (PR #149, commit 268fc549) was a lockfile-only change plus a
changelog fragment and troubleshooting notes.

## Goals / Non-Goals

**Goals:**
- `Security Analysis` passes, or fails only on advisories that are explicitly
  reported as unfixable-without-breakage.
- The lockfile diff is limited to the vulnerable packages and their
  dependency closure; `ai` and `@ai-sdk/*` versions are byte-identical.

**Non-Goals:**
- Fixing GHSA-866g-f22w-33x8 (needs adapting `vercel-provider.ts`; separate
  work) or bumping the `@ai-sdk/*` family.
- Any `.nsprc` exception beyond the three vitest-chain ids named in the
  proposal (those were explicitly approved by the user on 2026-10-26).
- Upgrading anything the audit does not flag.

## Decisions

**1. Targeted `npm update <names>`, not `npm audit fix` or `npm update`.**
`npm audit fix` and a blanket update both pull the `@ai-sdk/*` family because
those packages carry low-severity advisories with available fixes. Naming the
flagged packages keeps the diff reviewable. *Alternative:* `npm audit fix` then
revert the `@ai-sdk/*` hunks by hand — more error-prone and harder to prove
the family is untouched.

**2. Fall back to `overrides` in `package.json` only for transitive packages
whose parent range blocks the fixed version,** and only after `npm update`
alone fails to move them. *Alternative:* raising the parent dependency —
rejected where it drags in unrelated version changes.

**3. Migrate `simple-git` to 4.0.2 with a source edit.** (Revised
2026-10-26: the first pass bumped it, saw `tsc` fail on the removed default
export, and reverted.) It is a critical advisory on a direct, production
dependency used in one module (`src/core/git-utils.ts`). The migration is a
one-line import change plus the test mock, but the existing unit test mocks
the whole module, so it cannot detect a v4 behavior change (abbreviated long
options now throw; ambient env vars are filtered before reaching the git
child process). A characterization test against a real local repository,
written against v3 first and kept green on v4, covers that gap. Found while
checking `git-utils.ts` against the v4.0.0 notes (probed 2026-10-27 with a
`PATH` shim that dumps the git child's environment): v4 drops every ambient
`GIT_*` variable, plus `EDITOR`/`PAGER`/`VISUAL`/`SSH_ASKPASS`, from the child
unless listed in `allowEnvironment`; v3 passed them through. The KB sync
CronJob sets `GIT_SSL_CAINFO` for its simple-git clone, so `gitOptions()`
allow-lists exactly that variable (no `unsafe`). `HTTPS_PROXY`,
`SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` are not affected. *Alternative:*
leave `simple-git` excepted — rejected: it is production code that spawns git
and carries a critical advisory. Real-network clone behavior is covered by the
existing CI job `integration-test (kb-gitknowledgesource-sync)` when the PR
runs.

**4. Except the vitest chain; do not bump vitest.** (Revised 2026-10-26.)
`@vitest/mocker` and `tinypool` (two advisories) are reachable only through
`vitest`, a devDependency: `npm ls --omit=dev` shows none of them in the
production tree, and the Docker image installs the packed tarball, so they
never ship. Clearing them needs a vitest 4.1.12+/5.x major across the whole
unit and integration suite, which repo rules prevent validating end to end
here and which is already the documented reason for the GHSA-82fw-gwwq-j7x9
exception. The three new `.nsprc` entries mirror the existing two and share
their 2026-12-10 expiry, so the vitest upgrade is revisited once.
*Alternative:* attempt vitest 4.1.12 now — deferred.

## Risks / Trade-offs

- [A transitive bump changes runtime behavior of an updated direct dependency
  (`handlebars`, `@modelcontextprotocol/sdk`)] → Run the scoped unit tests for
  the modules that use them; `npx tsc --noEmit` must be clean.
- [Updating `zod` or `undici` under the AI SDK or MCP SDK shifts types or
  runtime behavior] → `ai`/`@ai-sdk/*` versions must be unchanged in the
  lockfile diff, and the provider unit tests
  (`npm run test:unit -- vercel-provider`) must still pass.
- [`simple-git` v4 behaves differently on a real clone] → Characterization
  test on a real local repository (green on v3, then v4), plus the CI job
  `integration-test (kb-gitknowledgesource-sync)` once the PR runs.
- [The vitest-chain exceptions mask a real exposure] → Dev-only (verified
  absent from `npm ls --omit=dev`), expiry 2026-12-10, and no further
  exceptions are allowed in this change; anything else remaining is reported.
- [New advisories appear between now and merge] → Re-run the audit
  immediately before pushing; the result at push time is what counts.
- [Branch is built before PR #150 merges] → Local verification only; push
  after #150 lands and rebase onto `main` (rebase of an unpushed branch).

## Migration Plan

No data migration. Rollback is reverting the single commit (restores the
previous lockfile). Deployed images pick the new dependencies up on the next
image build; no env changes.
