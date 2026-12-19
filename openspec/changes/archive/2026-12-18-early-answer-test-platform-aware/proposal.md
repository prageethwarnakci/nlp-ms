## Why

On `main` at `6f9b8af9`, on macOS (Darwin 27.2.0, arm64) with Homebrew's Node 26.15.0, `npx vitest run --config=vitest.unit.config.ts tests/unit/ci/integration-http-client-early-answer.test.ts` fails 6 of its 7 tests (GitHub #667; the file came with #349, PR #361). Each failing test expects `HttpRestApiClient` (`tests/integration/helpers/http-client.ts`) to return a 413 that the server sent early, or to reject with the reset's error name, and gets `Request failed after 5ms: write EPIPE (socket assigned: true)`. CI runs the file on Linux with Node 24.x (`.github/workflows/ci.yml:80`), where it passes.

#667 names Node 26 as the suspect and leaves the cause open. The cause is the operating system. The same official Node v26.15.0 returns the early 413 on Linux and loses it on macOS, and official Node 24.23.0 loses it on macOS in the same way (design.md has the runs). Two separate differences between the platforms are behind the six failures:

- Four failures are an error name. A write after a reset fails with `EPIPE` on macOS and with `ECONNRESET` on Linux. In these four the client does what the test wants: it returns the 413 (cases 3 and 4) or rejects (cases 5 and 6).
- Two failures (cases 1 and 2: an answer and a reset waiting together on a fresh connection) are a lost answer. On macOS, kqueue gives libuv the event of the failed write before the event of the read, so Node destroys the socket before it reads an answer that the kernel still holds. No change to the client reads it.

With a free event loop, which is how the integration suite runs, the real client returns the early 413 on macOS as well: 20 of 20 runs at each gap tried (0, 1, 5 and 20 ms) between the answer and the reset. Only the order this test forces, with the client thread blocked while both arrive, is lost.

#667 lists two ways out: make the client return the 413 on Node 26, or state the supported environments and skip the test outside them. The first is not possible (design.md D1). The owner chose the second, with the platform in place of the Node version: replied `go` on 2026-12-17 to the report that offered it (option a) and the alternative of leaving the test as it is (option b).

## What Changes

- `tests/unit/ci/integration-http-client-early-answer.test.ts`: the error-name checks use the platform's name (`EPIPE` on macOS, `ECONNRESET` on Linux), cases 1 and 2 are skipped on macOS, and the header says why. All seven stay active on Linux. The test names do not change.
- `docs/dev/integration-testing-guide.md`: an entry under "Common Issues" for the two skipped tests, with the real output.
- `changelog.d/667-early-answer-test-platform-aware.misc.md`.
- No change to `tests/integration/helpers/http-client.ts`, so nothing changes for the client on Linux or on Node 24. Not breaking: no published contract changes.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This is a change to a test and its documentation, not to what the product does, so the change sets `skip_specs: true`.

## Impact

- The three files above. No runtime change: no product code and no helper code moves.
- A local unit run of the file on macOS goes from 6 failed and 1 passed to 5 passed and 2 skipped. On Linux it stays 7 of 7.
- Not covered: the file was not run on Linux or on Node 24 here (the mirror CI is that check; the Linux runs in design.md came from a reproduction script with the test's server). Cases 3 and 4 could flake rarely on macOS. The other users of the helper were not run (design.md, Risks). #695 and the `https` branch of the client are not part of this change.
