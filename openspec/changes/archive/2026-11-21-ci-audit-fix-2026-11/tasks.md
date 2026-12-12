## 1. Baseline

- [x] 1.1 In the worktree run `npm ci` (do not symlink `node_modules`), then `npx --no-install better-npm-audit audit --level moderate`; confirm exit 1 with the same 9 advisories (1243661, 1246356, 1246358, 1244013, 1246368, 1246369, 1246373, 1246374, 1244623) and save the output to `./tmp/audit-before.txt` (done: `npm ci` ok; exit 1, 9 advisories 1243661, 1246356, 1246358, 1244013, 1246368, 1246369, 1246373, 1246374, 1244623; output in `./tmp/audit-before.txt`)
- [x] 1.2 Record the pre-change versions of `ai` and every `@ai-sdk/*` package (`npm ls ai @ai-sdk/provider-utils --all` or from the lockfile) into `./tmp/aisdk-before.txt`, to prove they are unchanged afterwards (done: 10 lockfile entries (`ai` 6.0.208, `@ai-sdk/provider-utils` 4.0.30, ...) plus `npm ls` in `./tmp/aisdk-before.txt`)

## 2. Targeted update (lockfile only)

- [x] 2.1 Run `npm update hono @hono/node-server glob @typescript-eslint/typescript-estree @typescript-eslint/parser @typescript-eslint/eslint-plugin typescript-eslint` (exactly these names; no blanket update, no `npm audit fix`); verify `package.json` is unchanged and `git diff --stat` shows only `package-lock.json` (done: `package.json` unchanged, `git diff --stat` showed only `package-lock.json`; typescript-eslint family 8.65.0 -> 8.73.0, hono 4.13.14 -> 4.13.19, @hono/node-server 2.0.12 -> 2.1.11, glob 13.0.1 -> 14.0.6, minimatch 10.2.5 -> 11.0.9 x2, brace-expansion 5.0.12 -> 5.0.13 x2, path-scurry 2.0.1 -> 3.0.0, minipass 7.1.2 -> 7.1.3, lru-cache 11.2.5 -> 11.5.3, added @isaacs/nonrecursive-glob-match 1.1.0)
- [x] 2.2 Re-run the audit; verify exactly 2 advisories remain (1244013, 1244623), both on the `archiver-utils` `glob@10` path, and save to `./tmp/audit-after-update.txt` (done: exit 1, exactly 2 advisories 1244013 (`archiver-utils>glob`) and 1244623 (`minimatch`); output in `./tmp/audit-after-update.txt`)

## 3. Scoped override

- [x] 3.1 Add `"archiver-utils": { "glob": "^14.0.2" }` to the existing `overrides` block in `package.json` (keep `fast-uri` and `hono` as they are); verify the JSON is valid (done: override added, `package.json` parses as valid JSON; existing `fast-uri` and `hono` entries kept)
- [x] 3.2 Delete the lockfile entries under `node_modules/archiver-utils/node_modules/*` and the hoisted `node_modules/minimatch` (9.0.9), then `npm install` to re-resolve (a plain `npm install` without the prune does not apply the override); verify `npm ls glob minimatch --all` shows no `glob@10` or `minimatch@9` left and archiver-utils resolves to the root `glob@14` (done: pruned 6 lock entries, `npm install` removed 20 packages and re-resolved; `npm ls glob minimatch --all` shows `archiver-utils@5.0.2 -> glob@14.0.6 deduped`, no `glob@10`, no `minimatch@9`; `npm install --package-lock-only` and a fresh `npm ci` leave the lockfile byte-identical)
- [x] 3.3 Run `npx --no-install better-npm-audit audit --level moderate`; verify exit 0 ("All good!") with only the 5 existing `.nsprc` exceptions reported, saved to `./tmp/audit-final.txt`. If anything else remains or the override cannot be made to apply, STOP and report; do NOT edit `.nsprc` (the fallback needs the user's approval) (done: exit 0, "All good!", only the 5 existing `.nsprc` exceptions listed, `.nsprc` unchanged; output in `./tmp/audit-final.txt`)

## 4. Verification

- [x] 4.1 Confirm `ai` and all `@ai-sdk/*` versions match `./tmp/aisdk-before.txt` exactly, and `git diff --stat` shows only `package.json` (one `overrides` entry) and `package-lock.json` changed (done: `ai` and 9 `@ai-sdk/*` lock entries byte-identical to `./tmp/aisdk-before.txt`; `git diff --stat` shows only `package.json` (+3 lines, the one override) and `package-lock.json`)
- [x] 4.2 `npx tsc --noEmit`, `npm run build` and `npm run lint` all clean (done: `npx tsc --noEmit` exit 0, `npm run build` exit 0, `npm run lint` exit 0)
- [x] 4.3 Run only these scoped unit patterns (never the full suite, never integration): the MCP transport tests (`tests/unit/interfaces/mcp-streamable-http-client.test.ts`, `mcp-reconnect.test.ts`, `mcp-structured-output.test.ts`, `mcp-tool-annotations.test.ts`, `mcp-output-schema-registration.test.ts`) and one testcontainers-backed test that exercises archiver (`tests/unit/db/postgres-client.test.ts`); all must pass. If a testcontainers test cannot run locally, say so rather than skipping silently (done: the 5 MCP files 22/22 passed; `tests/unit/db/postgres-client.test.ts` 10/10 passed against a real Docker Postgres; that default start path does not itself call the archiver tar code, so archiver was additionally smoke-tested directly and via a testcontainers start that copies content/file/directory, all OK)
- [x] 4.4 Add `changelog.d/ci-audit-fix-2026-11.misc.md` in the style of `changelog.d/ci-audit-fix-2026-10.misc.md` (packages moved from->to, the override and its removal condition, and that nothing is left unfixed); verify the filename matches `<desc>.<type>.md` (done: `changelog.d/ci-audit-fix-2026-11.misc.md`)
- [x] 4.5 `openspec validate ci-audit-fix-2026-11` passes (done: "Change 'ci-audit-fix-2026-11' is valid")

## 5. Release

- [x] 5.1 Re-run the audit command immediately before pushing (advisories change daily); push and open the PR with a matching Cross-Agent Review request (done: PR prageethwarnak/nlp-ms#153 merged as e672c4de; the audit command was re-run immediately before the push and exited 0)
- [x] 5.2 After merge, archive this change via `/opsx:archive` (done: archived in this PR)
