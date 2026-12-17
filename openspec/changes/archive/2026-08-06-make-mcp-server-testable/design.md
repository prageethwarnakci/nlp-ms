# Design: make `src/mcp/server.ts` unit-testable

## Context

Verified against the code as it stands on `main` at `dfd18945`:

- `src/mcp/server.ts` is **246 lines**. Its module scope has three side effects:
  `process.on('uncaughtException', …)` and `process.on('unhandledRejection', …)`
  near the end of the file, followed by a bare `main().catch(…)` call as the
  final statement. Importing the module therefore always boots a server and
  always replaces the importing process's global error handling.
- `SIGINT`/`SIGTERM` handlers are registered **inside** `main()`, not at module
  scope — so those are reached only via the `main()` call, not by import alone.
- The inline session-directory validation occupies `server.ts:51-86`: an
  `await import('fs')` / `await import('path')` pair, then `existsSync`,
  `statSync().isDirectory()`, and a write probe using the literal test filename
  `.mcp-test-write`. Each failure branch writes a `FATAL:` line plus a
  `Solution:` line to stderr and calls `process.exit(1)`.
- `src/core/session-utils.ts:32` already exports
  `validateSessionDirectory(sessionDir, requireWrite = false)`. It performs
  `existsSync`, `statSync().isDirectory()`, `readdirSync` (a read probe the
  server's copy lacks), and — when `requireWrite` is true — a write probe using
  a *different* filename, `.write-test-<Date.now()>`. It signals failure by
  **throwing**, never by exiting. It already has unit coverage.

Two constraints shape everything below:

- `tsconfig.json` sets `"module": "commonjs"` / `"moduleResolution": "node"`, and
  `package.json` has no `"type": "module"`. Production runs the emitted
  **CommonJS**.
- The CR-009 work established that vitest transpiles this repo's files as **ESM**
  (`module: ES2022`, `moduleResolution: bundler`). `require` and `__filename` are
  not reliably defined there, and `import.meta` will not compile under a
  `commonjs` tsconfig. So the two obvious guard idioms each work in exactly one
  of the two environments.

## Goals / Non-Goals

**Goals:**

- Importing the server's logic in a unit test must start no server, register no
  global process handlers, and exit no process.
- The session-directory validation must have exactly one implementation in the
  codebase, reusing `validateSessionDirectory`.
- Real unit coverage for that validation logic, closing CR-009's item 24.
- The server's behavior as a container entrypoint stays **observably identical** —
  same stderr text, same exit codes, same startup sequence.

**Non-Goals:**

- Not changing what the server does, in any observable way. This is a structural
  change only.
- Not achieving 100% line coverage of `src/mcp/server.ts`. A thin entrypoint
  shim will remain, deliberately uncovered by unit tests and covered instead by
  the integration suite.
- Not touching `src/core/session-utils.ts`. It is reused as-is; if its behavior
  needed to change, that would be a different change with its own blast radius.
- Not restructuring any other entrypoint (`src/index.ts`, the REST API bootstrap)
  even though they may share this shape. Out of scope; flag separately if found.
- Not altering the Docker/`bin` entrypoint path. The file invoked in production
  stays `src/mcp/server.ts` → its emitted `dist/mcp/server.js`.

## Decisions

### D1 — Split the file, rather than guarding it in place

**Decision:** move the server's logic into a new, side-effect-free module
`src/mcp/server-main.ts` that exports `main()` and the extracted validation
helper. Reduce `src/mcp/server.ts` to a thin entrypoint that imports `main` and
invokes it, carrying the shebang and the two global handler registrations.

**Why:** it removes the CJS-versus-ESM guard problem entirely instead of solving
it. Unit tests import `server-main.ts`, which has no module-scope side effects in
*either* module system, so no idiom needs to behave correctly under both. The
untested remainder shrinks to a handful of lines with no branching.

**This refines the mechanism the proposal assumed.** `proposal.md` and task 6.4
of `cr009-test-coverage-initiative` both describe adding a
`require.main === module` guard. The goal is identical — imports must have no
side effects — but the guard idiom is the wrong tool here, for the reason in D2.
Scope is unchanged; only the mechanism is.

**Alternatives considered:**

- **`require.main === module` in place.** Correct in the emitted CommonJS, and
  it is what production actually runs. Rejected because it is a `ReferenceError`
  under vitest's ESM transpile, so the very test that is supposed to prove
  "import has no side effects" cannot import the module to check.
- **`import.meta.url` comparison.** The ESM-native idiom. Rejected outright: it
  does not compile under `"module": "commonjs"`.
- **`process.argv[1]` compared against `__filename`.** Works in CJS, but
  `__filename` is not reliably defined under the ESM transpile, so it inherits
  the same defect as the first option.
- **Child-process invocation of the real entrypoint.** Would test the true
  binary, but the CR-009 investigation already found this route blocked: the
  file's extensionful `.js` import specifiers do not resolve under `ts-node`
  against the TypeScript sources. Running it against built `dist/` output would
  couple the unit suite to a build step, which this repo's fast unit tier
  deliberately avoids.
- **Keep a guard as well, as defence in depth.** Reasonable, and cheap. Left to
  implementation discretion: if a guard is added to the thin entrypoint it must
  use the CommonJS idiom only, and must not be relied upon by any test.

### D2 — Reuse `validateSessionDirectory`, wrapping it for exit semantics

**Decision:** the extracted helper — `validateSessionDirectoryOrExit(sessionDir)`
in `server-main.ts` — calls
`validateSessionDirectory(sessionDir, /* requireWrite */ true)` from
`src/core/session-utils.ts:32`, catches what it throws, and preserves the
server's existing stderr-plus-`process.exit(1)` behavior.

**Why:** the duplication CR-009 objects to is the *validation logic*, not the
exit policy. A library that throws and an entrypoint that exits are the correct
split of responsibilities; collapsing them would push `process.exit` into a
shared core module used elsewhere.

**Acknowledged call sites:** `validateSessionDirectory` is shared. This change
only adds a caller — it does not alter the function, so existing callers and
their tests are unaffected. Implementation must confirm that claim rather than
assume it.

**Behavioral deltas to reconcile deliberately, not silently:**

- The shared function additionally does a `readdirSync` read probe. This makes
  validation *stricter*: a directory that is writable but not readable would now
  fail where it previously passed. Judged acceptable and arguably a fix — but it
  is a real behavior change and must be called out in the PR description.
- The write-probe filename changes from `.mcp-test-write` to
  `.write-test-<timestamp>`. Both are created and unlinked immediately. No
  consumer depends on either name; the timestamped form is marginally safer
  against concurrent probes.
- The distinct `FATAL:`/`Solution:` stderr messages per failure branch must be
  preserved. The shared function's thrown messages differ in wording, so the
  wrapper must map them rather than passing them straight through. Preserving
  operator-facing diagnostics is a goal, not an optional nicety.

### D3 — Test the logic, let integration cover the entrypoint

**Decision:** `tests/unit/mcp/server.test.ts` targets `server-main.ts`. It
asserts, at minimum, that importing the module registers no process listeners and
starts nothing; and it covers `validateSessionDirectoryOrExit` across its
positive and negative branches (missing directory, path-is-a-file,
non-writable), using a temp directory and a stubbed `process.exit`.

**Why:** it is the only tier that can assert the property this change exists to
create. The thin entrypoint's correctness — does the server actually still
boot — is not a unit-testable question, and the integration suite already
depends on it end to end.

## Risks / Trade-offs

- **[The server stops starting in its container, and unit tests still pass]** →
  This is the one failure mode that matters. Mitigation: the full integration
  suite cannot pass unless this entrypoint boots, and it runs as the PR's CI
  gate before merge. Additionally, the thin entrypoint must be inspected by
  eye in review — it is small enough for that to be meaningful.
- **[Stricter validation rejects a directory that used to be accepted]** → The
  added read probe changes behavior for a writable-but-unreadable directory.
  Mitigation: call it out explicitly in the PR description; the case is
  pathological in practice and the stricter check is defensible.
- **[Operator-facing stderr diagnostics regress during extraction]** → Mitigation:
  D2 makes message preservation an explicit requirement, and the unit tests
  assert on the emitted messages, not merely on the exit code.
- **[Splitting the file breaks the build's entrypoint resolution]** → New module,
  new import specifier, and this repo requires extensionful `.js` specifiers.
  Mitigation: `npx tsc --noEmit` plus confirming the emitted `dist/` layout still
  has `dist/mcp/server.js` where the Dockerfile expects it.
- **Trade-off accepted:** `src/mcp/server.ts` itself ends up *less* covered by
  line count than a successful in-place guard would have produced, because the
  logic moved out from under its filename. CR-009's intent — that this code be
  covered — is met; a literal reading of "server.ts has a test file" is met by
  the new test importing its extracted half.

## Migration Plan

None required. No persisted data, no deployed configuration, and no public
contract changes. Rollback is a straight `git revert` of the single PR: the
change is confined to two source files and one new test file, with no state to
unwind.

## Open Questions

None blocking implementation. Two items are explicitly delegated to
implementation discretion and are *not* unresolved design questions: whether to
add a belt-and-braces CommonJS guard to the thin entrypoint (D1), and the exact
naming of the new module and helper.
