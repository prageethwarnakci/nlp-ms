# Make `src/mcp/server.ts` unit-testable

## Why

`src/mcp/server.ts` (246 lines) is the only module named in cross-agent review
finding **CR-009** that still has zero unit test coverage — item 24 of 26 in its
"missing unit test files" list. It is untestable today because importing it has
irreversible side effects: it registers global `uncaughtException` /
`unhandledRejection` handlers at module scope and then calls `main()`
unconditionally, so a test that so much as imports the module boots a real
server and hijacks the test runner's process-level error handling.

That single gap is what holds CR-009 at `ACCEPTED` rather than `RESOLVED`, which
in turn keeps `.agent-reviews/active/main-2026-07-28-repo-health-check.md` out of
`archive/` even though its other ten findings are closed. OpenSpec change
`cr009-test-coverage-initiative` left this as task 6.4, deliberately unticked,
because its §7 forbade production changes — so closing it needs its own change.

## What Changes

- **Add a module-load guard** so `main()` runs only when the module is executed
  as the process entrypoint, not when it is imported. Importing the module must
  install no global handlers and start no server.
- **Move the global `uncaughtException` / `unhandledRejection` registrations**
  (currently at module scope, `server.ts:~215-225`) behind the same guard, so
  importing the module cannot hijack the test runner's process.
- **Extract the inline session-directory validation** at `server.ts:51-86` into
  a named, exported, testable function, and implement it in terms of the
  already-tested `validateSessionDirectory` in `src/core/session-utils.ts:32`
  rather than re-implementing `existsSync` / `statSync` / write-probe logic a
  second time.
- **Add unit coverage** for the extracted validation function and for the
  import-has-no-side-effects property, creating `tests/unit/mcp/server.test.ts`.

Not a breaking change: the server's externally observable behavior as a
container entrypoint — the messages it writes to stderr, the conditions under
which it exits non-zero, and the fact that it starts and serves — is unchanged.

## Capabilities

### New Capabilities

None. This change adds no user-facing or contract-level behavior.

### Modified Capabilities

None. No requirement changes: the MCP server's runtime behavior as an entrypoint
is deliberately preserved bit-for-bit, and no MCP tool schema or REST contract is
touched. This change sets `skip_specs: true` in its `.openspec.yaml` accordingly
— per the schema's own guidance, a pure refactor plus test coverage should not
invent a requirement just to satisfy validation.

## Impact

**Code:**
- `src/mcp/server.ts` — guard added, error handlers moved behind it, inline
  validation block replaced by a call to the extracted function.
- `src/core/session-utils.ts` — read-only dependency; reused, not modified.
- `tests/unit/mcp/server.test.ts` — new.

**Review artifacts (follow-on, not part of this change's code):**
- CR-009 in `.agent-reviews/active/main-2026-07-28-repo-health-check.md` becomes
  eligible for `RESOLVED`, which in turn makes that whole file archivable.
- Task 6.4 in `openspec/changes/cr009-test-coverage-initiative/tasks.md` becomes
  tickable.

**Risk / regression surface:**
The one real risk is the guard being wrong in a way that stops the server
starting in its container. Nothing about that is caught by unit tests. The
existing integration suite is the regression net — it cannot start without this
entrypoint working — and it runs as the PR's CI gate.

**Known constraint carried into design:** `tsconfig.json` sets
`"module": "commonjs"`, so `require.main === module` is valid in emitted JS — but
vitest transpiles these files as ESM (`module: ES2022`), where `require` is not
defined. The guard idiom must be verified to work under both, not assumed.
