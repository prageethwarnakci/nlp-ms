## Context

See proposal.md for the problem. What was measured on 2026-12-17, on this Mac (macOS, Darwin 27.2.0, arm64). "Linux" is Docker's VM (kernel 7.0.14-linuxkit). The reproduction (`order.mjs`) is the test's own setup with no repository code: a worker-thread TCP server that never reads, a 32 MB body, and a client thread that blocks until the server has answered and reset, so the client finds both waiting together.

- **Cases 1 and 2** (an answer and a reset waiting together on a fresh connection). The answer was returned before the write error in 0 of 8 runs on macOS with each of three Node builds (Homebrew's 26.15.0, official 26.15.0, official 24.23.0), and in 3 of 3 runs on Linux with each of three (official 26.15.0, 24.23.0 and 20.20.2). On macOS the first event was `write EPIPE` and `socket.bytesRead` stayed 0 until the socket closed. On Linux the order was response, data, end, and then the write error.
- **Cases 3 and 4** (the answer read in an earlier turn, or on a reused connection) return the answer first on every platform and build: 24 of 24 runs on macOS, 3 of 3 per build on Linux.
- **The error name.** The connection's write error was `EPIPE` in every macOS run of every case. On Linux it was `ECONNRESET` after a reset and `EPIPE` after the half-close of case 2.
- **The kernel, with no Node (Python 3.15.3).** After a reset, macOS `recv()` still returns the answer (76 bytes) and `send()` returns `EPIPE`. Raw kqueue returns the WRITE event (with `EV_EOF`) before the READ event in 3 of 3 trials on a fresh connection, whichever filter was registered first.
- **libuv (v1.52.1).** `src/unix/kqueue.c:362-400` turns each kevent into its own `uv__io_cb(loop, w, revents)` call (READ gives `POLLIN`, WRITE gives `POLLOUT`). `src/unix/linux.c:1517-1546` makes one call per socket with the epoll bits merged. `src/unix/stream.c:1207-1239` (`uv__stream_io`) reads when the event holds `POLLIN`, then writes when it holds `POLLOUT`. On macOS the write event comes alone and first: `uv__write` fails, Node destroys the socket, and the read event finds nothing. This is a reading of the source that fits every trace, not something stepped through in a debugger. libuv 1.53.0 keeps the per-event dispatch and the read-then-write order. It removed the epoll block that adds read and write bits when only `EPOLLERR` or `EPOLLHUP` is reported, and it changed the EOF check in `uv__stream_io`. The host's `node` is Homebrew's build and links libuv 1.53.0, while official 26.15.0 bundles 1.52.1. Both lose the answer on macOS.
- **A free event loop.** The real `HttpRestApiClient` (run with Node's type stripping), a server that waits until the 32 MB body is stuck, answers 413 and resets `gap` ms later: the 413 was returned in 20 of 20 runs for each gap of 0, 1, 5 and 20 ms, with official and Homebrew Node 26.15.0 on macOS and with Node 24.23.0 on Linux.

## Goals / Non-Goals

**Goals:**
- The file passes on macOS (5 passed, 2 skipped) and is unchanged in what it runs on Linux (7 of 7).
- The file says why two cases are skipped on macOS, and a developer on a Mac finds the same in the docs.

**Non-Goals:**
- No change to `tests/integration/helpers/http-client.ts`, and nothing new for the client on Linux or Node 24.
- Not #695 (`IntegrationTest#kubectl`), not the `https` branch of the client, and no change to the Node versions the repository supports (`engines.node` stays `>=20.0.0`).
- No way to run the file in Linux from a Mac: the mirror CI does that.

## Decisions

**D1. A platform-aware test, not a client change.** The client cannot return an answer that Node has destroyed the socket before reading. What was considered for it: (a) today's single write: fails on macOS; (b) writing the body in chunks on `drain`: it cannot change which event kqueue returns first, and the header of the test and PR #361 record that it brings back the race that #339 fixed in `sendRaw`; (c) `Expect: 100-continue`: the test's server never sends `100` and the test waits for the body to be stuck in the write queue, so the test could not run, and it would change what the client does on Linux; (d) keeping Node from destroying the socket after the failed write (the private `autoDestroy` flag of both streams, and removing the listener `socketErrorListener` of `_http_client.js`): tried. libuv then read the answer (`bytesRead` 0 to 209) but no data event followed, because the failed write had already marked the socket's readable side as errored. Making it work would mean rewriting private stream state in a test helper, so it is rejected. The alternative of leaving the test as it is and only documenting it (option b) keeps six red tests on every Mac.

**D2. Skip on `darwin` only.** macOS and Linux are the two platforms measured. Every other platform keeps all seven cases, so a surprise there shows up as a failure and not as a silent skip.

**D3. One constant for the error name.** `RESET_WRITE_CODE` is `'EPIPE'` on macOS and `'ECONNRESET'` on Linux. It replaces the literal `'ECONNRESET'` in the four checks of the connection's error (cases 1, 3, 4 and 6) and the two checks of the rejection's message (cases 5 and 6). Case 2 keeps `'EPIPE'`: that is what Linux reports after a half-close, and macOS skips the case.

**D4. The test names do not change.** They are the record in #667 and in this change. vitest prints no reason for a skipped test, so the reason is a comment at the two cases and the paragraph in the file's header.

**D5. The docs note goes in `docs/dev/integration-testing-guide.md`, "Common Issues".** That section already pairs a symptom with a command and its real output. `docs/troubleshooting.md` "Known Gaps" lists conditions of dependencies and CI, and this is a difference between the platforms a developer runs unit tests on.

**D6. Who decided.** The owner, by replying `go` in the worker pane on 2026-12-17 to the report that offered option a (this change) and option b (leave the test as it is, document it). The issue itself lists the choice (a client change, or skipping outside the supported environments), so the question was the owner's and this change does not settle it alone.

## Risks / Trade-offs

- [Cases 1 and 2 do not run on macOS] → They run on Linux in the mirror CI on every push of the pull request, and the reason is in the file and the docs.
- [Cases 3 and 4 on macOS rely on the order kqueue gives when the answer was read in an earlier turn] → 24 of 24 Node runs and 3 of 3 runs of the edited file passed, but the raw kqueue trial of that setup showed both orders (write first in 2 of 3). If they flake on a Mac, they get the same skip.
- [The Linux and Node 24 results came from the reproduction, not from this file] → The mirror CI runs this file on Linux with Node 24.x on the pull request. The edit does not change what runs there: `RESET_WRITE_CODE` is `'ECONNRESET'` and the skip condition is false.
- [No Linux run used libuv 1.53.0 (Homebrew's Node 26)] → The epoll block it removed matters when epoll reports `EPOLLERR` or `EPOLLHUP` alone, and a reset with data pending reports them together with `EPOLLIN`. Not run, so not verified.
- [The other users of the helper] → The helper did not change. The two other unit files that import it (`tests/unit/tools/integration-kb-delete-all.test.ts`, `tests/unit/ci/kb-fixture-ensure.test.ts`) and the 11 integration files that import it were not run, among them the two that expect a 413 from it (`tests/integration/tools/plugin-body-limit.test.ts`, `tests/integration/interfaces/knowledge-rest-api.test.ts`). No cluster was created.

## Migration Plan

Nothing to migrate. To roll back, revert the commit: the file returns to 6 failed and 1 passed on macOS and is unchanged on Linux.
