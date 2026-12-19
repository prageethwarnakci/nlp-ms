## Context

See proposal.md for the problem. Everything below was measured on 2026-12-18 on one Mac (macOS 27.2 arm64, Node v26.15.0) with the nushell the repository pins, 0.112.2 (`../nlp-ms/.devbox/nix/profile/default/bin/nu`, ad-hoc signed, no hardened runtime), unless it says otherwise.

**The code.** `scripts/nlp-ms.nu:564-572` (`main`, at `e32173b0`) runs `<string> | kubectl create secret generic ... --from-env-file=/dev/stdin ... -o yaml | mark-restart-pending <bool> | kubectl apply -f -`. `mark-restart-pending` (`:295-302`) does `let manifest = $in` and then either `$manifest | ^kubectl annotate --local -f - ... -o yaml` (a restart is due) or `$manifest`. `let manifest = $in` collects the output of `kubectl create` into a **string value**; that value is what nu pipes into the next external, `annotate` or `apply`. The stubs the tests put in their place read their stdin with `cat > /dev/null` (`RECORDING_STUB`, `tests/unit/ci/_helpers/bash-function.ts:45-58`).

**How nu writes a value into an external** (the stack below is from a live hang). An external whose stdin is a stream of another external gets that pipe directly. Any other input is written by a worker thread (`external stdin worker`): `nu_command::system::run_external::write_pipeline_data` runs nu's `table` command on a value that is not binary, and writes what `table` printed. `table` needs a width: `crossterm::terminal::sys::unix::size` tries a terminal and, with none (`runNu` starts nu in a session of its own, so a test run never has a terminal, and neither has a run from a script or from CI), falls back to `tput_value`, that is `std::process::Command::output` of `tput cols` and of `tput lines`. Each `output()` makes two pipes (stdout, stderr) and waits for the end of file of both. Measured with a thread-aware log of `pipe()` and `posix_spawn` (a `DYLD_INSERT_LIBRARIES` interposer, kept in `tmp/probe/`, not committed):

| value piped into one external | `tput` processes started by a worker thread |
|---|---|
| a string literal, a record or a list; the empty string; a string held in a variable (`let s = ...`) | 2 |
| `into binary` or `encode utf-8` (bytes) | 0 |
| the output of another external; the result of `each \| str join` | 0 |

So the string that `mark-restart-pending` holds in `$manifest` costs two `tput` processes on a worker thread, started right when the main thread starts the next stage. The string piped into `kubectl create` does not: it comes from `each | str join`, which nu hands over without `table` (0 worker spawns in the real script's log).

**The race.** macOS has no `pipe2`, and Rust's standard library, which nu uses, makes a pipe with `pipe()` and then marks both ends close-on-exec in a second call. A `posix_spawn` by another thread between the two calls gives the child both ends. The log of a hung run of the real script (the unfixed script, the real test harness, stubs from the test file) shows the order, in microseconds:

```
.169296  main    posix_spawnp kubectl apply -f -          (the next stage starts)
.169368  worker  pipe() -> 7,8   no close-on-exec yet     (tput cols: stdout pipe)
.169569  main    posix_spawn  kubectl apply -f -          (the stage gets pipes 7 and 8)
.169618  worker  pipe() -> 9,10  no close-on-exec yet     (tput cols: stderr pipe)
```

**What a hung run looks like** (two live captures of this pipeline shape, `lsof` and `sample` of the processes): `nu` holds the write end of the annotate stage's stdin and the read end of a pipe whose two ends the apply stage also holds; the annotate stage waits for the end of its stdin, the apply stage for the end of the annotate output; a defunct `tput` waits to be reaped; the worker thread is in `tput_value` → `Command::output` → `read_output` → `read`, waiting for the end of file the apply stage keeps from coming; the main thread is in `ChildProcess::wait`. That is the picture #675 recorded for hang 4 (`nu` fd 4 and fd 8, the apply stub's fds 8 and 9).

**Why it never showed on Linux.** `pipe2(O_CLOEXEC)` makes the pipe close-on-exec atomically, so no child can inherit it. The mirror CI runs this file on Linux only.

**Why it needs a restart.** The race needs a worker thread and a second external started by the main thread while the worker runs. Only `mark-restart-pending` with `$pending` true has both: `annotate`'s worker is running when `apply` starts. With no restart due the worker belongs to `apply`, the last stage, and the main thread starts nothing until `apply` has ended. The four hangs in #675 were in two of the tests that restart.

## Goals / Non-Goals

**Goals:**
- No process is started by a worker thread of nu in the Secret pipeline of `main apply nlp-ms`, so there is no pipe for the next stage to inherit.
- The bytes the externals read, their arguments and their exit statuses stay the same.
- A test that fails on `main` and holds wherever nu runs.

**Non-Goals:**
- No change to the 60-second bound of `runNu`, and no change to `runNu`, `applyNlpMs` or the stubs.
- No patch of nushell and no issue filed with it: that is outward-facing and the owner's decision. The trigger is nu's (a worker thread that starts processes while the main thread does), and macOS's (no atomic close-on-exec).
- No change to any other script. The survey of `scripts/*.nu` and `nlp.nu` for a pipeline that starts with a pipe into an external and holds another external after it finds `scripts/kubernetes.nu:282` (one external stage: nothing is started while its worker runs) and this one.

## Decisions

**D1. `let manifest = ($in | into binary)` in `mark-restart-pending`, and nothing else in the script.** One word in one line, with a comment that says why. Both branches get bytes: `$manifest | ^kubectl annotate ...` and, when no restart is due, `$manifest` into `kubectl apply`. Alternatives:
- *Pass the stream on* (`$in | ^kubectl annotate ...` with no `let`). Rejected: it would change which exit statuses nu checks and when, and the failure paths of the stages are not covered by a test of this file. `into binary` changes none of that (D3).
- *Write the manifest to a file and give it to `kubectl -f <file>`.* Rejected: the manifest holds the Secret values, and #500 keeps them in a pipe, never in an argument or on disk.
- *Collect the output of `annotate` before `apply` starts.* Rejected: it changes the streaming and failure behaviour of the pipeline, and `apply` would then be fed a string, with a worker thread of its own.
- *Give nu a terminal width so it never runs `tput`.* Rejected: `write_pipeline_data` calls `table` with no width argument, and there is no setting that skips the fallback. A terminal is exactly what a run from a script does not have.
- *Take `tput` off the PATH of the tests, or stub it in `runNu`.* Rejected: it hides the trigger in the tests only; a run of `./nlp.nu setup` from a script on macOS would still race, and the helper is not this issue's.
- *Convert the string piped into `kubectl create` too.* Rejected: it is not a string value (0 worker spawns), so it changes nothing; the least change is the one line.

**D2. The guard is an order check in the call log, not a count and not a text match.** The test puts a stub `tput` (a `RECORDING_STUB`) first on the PATH of two runs of `main apply nlp-ms`, one that restarts and one that does not, and asserts that no `tput` call lies between the `kubectl create secret` call and the next call after the pipeline, `helm dependency update`. Why that window: nu's main thread also runs `tput` (22 calls in one run: it does so for what it prints) but prints nothing between the two calls, and `kubectl create` writes its call line only after it has read its stdin, so the only process that can be started in that window is one of the pipeline's worker threads. On `main` the window holds the pair `tput cols`, `tput lines` in both runs (RED, 2 of 2); with the fix it is empty (GREEN). A count of all `tput` calls would be wrong (the main thread's calls are legitimate); a match on the script text would pin the spelling, not the behaviour; detecting the race itself needs macOS and a widened window. It holds on Linux too, where nu runs `tput` without a terminal all the same, so the mirror run checks the cause even though it cannot show the hang.

**D3. The bytes and the failure behaviour are unchanged.** Measured with the real nu: a string piped into an external and the same string through `into binary` give the same bytes in 11 cases (plain, trailing newline, two, none, empty, only a newline, tab and CRLF, non-ASCII, an env file, YAML, a 400-character line, an ANSI sequence). A copy of the pipeline (stubs shaped like `RECORDING_STUB`) with and without the change gives the same exit status, output and set of `kubectl` calls in 9 cases: every stage succeeding, `create`, `annotate` and `apply` failing, an empty manifest, with and without a restart. In the `annotate`-fails case `apply` still runs and the script still ends with status 1, before and after.

**D4. How the fix is measured.** A real nu hangs rarely (the issue found about 8 % of passes of the file as it was; it has 66 tests now, one pass takes about 78 s on this Mac, and only the runs that write the annotation can hang), so the measurement is four things, all kept under `tmp/` while the work lasts:
1. A reproducer of the pipeline (real nu, stub `kubectl`, the same shape): natural window and a window widened by an interposer that sleeps after `pipe()`. It is fast (0.14 s a run) and found the hang at a measurable rate.
2. The same test file on the unfixed copy of `main` and on the fix, one run of each in turn (so both see the same load), restricted by test name to the 7 tests that run `kubectl annotate --local`, because the other tests cannot hang.
3. The same two with the window widened (the launcher puts the interposer in front of the real nu).
4. A thread-aware log of the real script: which thread starts which process.

Results are in "Measurements" below.

## Measurements

All on one Mac that other sessions kept busy (load average between 3 and 29 during the runs), 2026-12-18. "Unfixed" is an exact copy of `main` at `e32173b0` (`git archive`); "fixed" is this branch.

| What was run | Unfixed | Fixed |
|---|---|---|
| Live hangs captured with `lsof` and `sample` (the pipeline of `main apply nlp-ms`; a two-stage `cat` pipeline) | 2, the same picture each time | none seen |
| Process starts by a worker thread of nu, from the thread-aware log of the real script in the real test | 1 `tput` before the run hung (the worker's, 72 µs after the main thread began starting `kubectl apply`) | 0: all 22 `tput` and every other process start are on the main thread |
| Reproducer (real nu, stub `kubectl`, the pipeline shape), natural windows | 7 hangs in 400 runs (1.75 %) | 0 in 400 |
| The same, a window widened by 3 ms after every `pipe()` | 16 in 20 | 0 in 20 |
| The real test file, the 2 tests that restart, 3 passes, a window widened by 2 ms after every `pipe()` of a worker thread (unfixed and fixed in turn) | 6 of 6 restart cases timed out at the 60-second bound, all 3 passes failed (`runNu: case "<n>" timed out after 60000 ms`, then `expected -1 to be greater than -1`: the signature of hangs 2 and 4 of #675) | 0 of 6, all 3 passes green (2 to 3 s each) |
| The real test file, natural windows, the 7 tests that run `kubectl annotate --local`, 40 passes of each in turn (280 restart cases each) | 0 hangs | 0 hangs |

What the last row says, and does not: **the natural hang rate of the real file was too low to show in 40 passes**, so this change claims no measured natural-rate reduction on the real file. #675 found 3 hangs in about 36 passes of the file as it was then (23 tests, the older helper, a busier Mac); the runs of #684 after its fix saw none in 18 passes; this loop saw none in 40 passes. Taking the reproducer's 1.75 % as the chance per restart case, 280 cases show no hang with probability 0.7 % (0.5 % per case: 25 %), so the real file's rate under the present helper is probably lower. The loop restricts itself to the 7 tests that restart because only a run that writes the annotation starts a second external while a worker thread runs (the other tests cannot hang), and because the file now has 66 tests that take about 78 s a pass, not the 23 tests and 14 s that #675 describes. The claim for the real file rests on the widened window (6 of 6 against 0 of 6, with the same signature as #675's hangs), the thread log (no process started by a worker thread), the reproducer's natural rate (7 of 400 against 0 of 400), and the mechanism: a worker thread that starts nothing cannot leak a pipe. The assumptions behind the figures: runs are independent, the chance per restart case is the same for each of the 7 tests, and a hang is the helper's `timed out after 60000 ms` line. All of it is macOS-only: Linux has no such race (`pipe2(O_CLOEXEC)`).

## Risks / Trade-offs

- [A later nushell changes how it writes a value into an external, or fixes the race] → The guard asserts what nu started, not how it writes, and `into binary` stays correct; nothing in the change depends on a nu defect. The repository pins 0.112.2 through devbox.
- [Someone adds another stage after a string value in this pipeline, or another script gets the same shape] → The guard covers this pipeline only. The comment at `mark-restart-pending` says why, and the survey above is the record for the other scripts. A new instance would need the same one-word fix and a guard of its own.
- [`into binary` on a manifest of a few kilobytes] → No cost: the manifest is one Secret.
- [The mirror CI cannot show that the fix works: Linux has no such race] → Said in the pull request. The guard runs there, and the measurements above are macOS-only.
- [The test file now has 68 tests and runs 2 more `nu` processes per pass] → About 3 % more time on a file that takes about 78 s.

## Migration Plan

Nothing to migrate. To roll back, revert the commit: the pipeline returns to the string, the guard test goes, and the hang returns at the rate measured above.
