## 1. Core: session, plugin, and provider infrastructure

- [x] 1.1 `tests/unit/core/generic-session-manager.test.ts` for `src/core/generic-session-manager.ts`
- [x] 1.2 `tests/unit/core/session-utils.test.ts` for `src/core/session-utils.ts`
- [x] 1.3 `tests/unit/core/plugin-client.test.ts` for `src/core/plugin-client.ts`
- [x] 1.4 `tests/unit/core/plugin-registry.test.ts` for `src/core/plugin-registry.ts`
- [x] 1.5 `tests/unit/core/mcp-client-manager.test.ts` for `src/core/mcp-client-manager.ts`

## 2. Core: providers

- [x] 2.1 `tests/unit/core/providers/noop-provider.test.ts` for `src/core/providers/noop-provider.ts`
- [x] 2.2 `tests/unit/core/providers/provider-debug-utils.test.ts` for `src/core/providers/provider-debug-utils.ts`
- [x] 2.3 `tests/unit/core/model-config.test.ts` for `src/core/model-config.ts`

## 3. Core: vector services

- [x] 3.1 `tests/unit/core/base-vector-service.test.ts` for `src/core/base-vector-service.ts` (base class — cover first, others build on it)
- [x] 3.2 `tests/unit/core/capability-vector-service.test.ts` for `src/core/capability-vector-service.ts`
- [x] 3.3 `tests/unit/core/resource-vector-service.test.ts` for `src/core/resource-vector-service.ts`
- [x] 3.4 `tests/unit/core/pattern-vector-service.test.ts` for `src/core/pattern-vector-service.ts`
- [x] 3.5 `tests/unit/core/policy-vector-service.test.ts` for `src/core/policy-vector-service.ts`

## 4. Core: misc

- [x] 4.1 `tests/unit/core/shared-prompt-loader.test.ts` for `src/core/shared-prompt-loader.ts`
- [x] 4.2 `tests/unit/core/error-handling.test.ts` for `src/core/error-handling.ts` (Logger + error hierarchy)
- [x] 4.3 `tests/unit/core/capabilities.test.ts` for `src/core/capabilities.ts`
- [x] 4.4 `tests/unit/core/agent-display.test.ts` for `src/core/agent-display.ts`

## 5. Interfaces

- [x] 5.1 `tests/unit/interfaces/bearer-auth.test.ts` for `src/interfaces/bearer-auth.ts`
- [x] 5.2 `tests/unit/interfaces/error-response.test.ts` for `src/interfaces/error-response.ts`
- [x] 5.3 `tests/unit/interfaces/request-context.test.ts` for `src/interfaces/request-context.ts`

## 6. Tools, jobs, MCP entrypoint, db

- [x] 6.1 `tests/unit/tools/version.test.ts` for `src/tools/version.ts` — cover pure logic only (version string building, capability flags); do not duplicate the existing `version` integration batch's end-to-end coverage
- [x] 6.2 `tests/unit/tools/prompts.test.ts` for `src/tools/prompts.ts`
- [x] 6.3 `tests/unit/jobs/knowledge-ingest-worker.test.ts` for `src/jobs/knowledge-ingest-worker.ts`
- [x] 6.4 `tests/unit/mcp/server.test.ts` for `src/mcp/server.ts` — **DONE via
      PR #91** (`make-mcp-server-testable`, merged `4ee20ac6`). The production
      change this item originally called for landed: `src/mcp/server.ts` is now
      a thin `require.main === module` entrypoint, with the testable logic
      (including the former inline session-directory validation) extracted into
      `src/mcp/server-main.ts`. `tests/unit/mcp/server.test.ts` covers
      `server-main.ts` (5 tests: module-import safety plus
      `validateSessionDirectoryOrExit` positive/negative cases) without
      triggering a real server bootstrap.
- [x] 6.5 `tests/unit/db/pool.test.ts` for `src/db/pool.ts`
- [x] 6.6 `tests/unit/db/migrate-cli.test.ts` for `src/db/migrate-cli.ts`

## 7. Add negative/error cases to existing happy-path-only test files

- [x] 7.1 `tests/unit/core/visualization.test.ts` — add error/invalid-input cases
- [x] 7.2 `tests/unit/tools/operation-catalogue.test.ts` — add error/edge cases beyond the current single one
- [x] 7.3 `tests/unit/jobs/audit-retention-worker.test.ts` — add error/failure-path cases
- [x] 7.4 `tests/unit/core/ai-provider-factory.test.ts` — add invalid-input cases

## 8. Fix stale integration-test documentation

- [x] 8.1 `docs/integration-test-coverage.md` — add the missing `intent-resolution-location-type.test.ts` row to the intent batch
- [x] 8.2 `tests/integration/README.md` — update the CI-matrix job count/filenames to match `.github/workflows/ci.yml`'s actual 12 jobs
- [x] 8.3 `tests/integration/tools/kb-deduplication.test.ts:53` — remove/replace the stale comment referencing the deleted `manage-intent-specification.test.ts`
- [x] 8.4 `tests/integration/README.md` — correct the stale Batch Structure
      and Test Categories sections against `run-integration-tests.sh`'s
      `BATCH_*` definitions (batch count, missing `audit` batch, `spec` and
      `authentication` compositions, stale Dex/`rbac` callout, stale Test
      Categories file examples)

## 9. Verify

- [x] 9.1 Run each new/updated test file individually via `npm run test:unit -- <pattern>` (never the full batch) and confirm green
      — all 29 files across batches A/B/C run one pattern per invocation, every
      run reporting `Test Files 1 passed (1)` and matching only its intended
      file. 701 tests total (A 168, B 278, C 255). No cross-batch interference.
      Two patterns must stay qualified to keep matching exactly one file:
      `core/capabilities` (bare `capabilities` also pulls
      `capability-vector-service`) and `tools/operation-catalogue.test` (bare
      `operation-catalogue` also pulls `operation-catalogue-spec-drift`).
- [x] 9.2 Run `npm run audit:test-coverage` to confirm no orphaned integration test files were introduced
      — exit 0, "All integration tests are covered (22 files)".
- [x] 9.3 `tsc --noEmit` and `npm run lint` clean
      — both exit 0, but both are **vacuous for test files**: `tsconfig.json`
      excludes `**/*.test.ts` and `npm run lint` is `eslint src/`. So the test
      files were also typechecked explicitly, under the repo's own
      `compilerOptions` with `module`/`moduleResolution` set to
      `ES2022`/`bundler` to match how vitest transpiles them. That pass found
      8 real type errors vitest had transpiled straight past — all in batch A/B
      files (batch C had already had this treatment), all fixed test-side:
      `Logger` stubs in `mcp-client-manager` and `plugin-client` missing the
      required `fatal`; the `capability()` factory in
      `capability-vector-service` missing required `analyzedAt`/`confidence`;
      and the `sendMessage` stub in `capabilities` declared with no parameters,
      which typed `mock.calls[n]` as the empty tuple `[]` while the tests index
      it positionally. Explicit typecheck is now exit 0 over all 30 files, and
      the four touched files re-run green with unchanged test counts.
