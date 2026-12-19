## Why

On `main` at `e32173b0`, `tests/unit/scripts/nlp-ms-nu-secrets.test.ts` now and then has a real `nu` that never finishes. `applyNlpMs` (`tests/unit/scripts/_helpers/nlp-ms-nu.ts:420-424`) runs `nu --no-config-file nlp.nu apply nlp-ms` 23 times per pass; a run that hangs sits at 0 % CPU until `runNu` ends it at its 60-second bound (`:40`, PR #684), and its test fails with the line `runNu: case "<n>" timed out after 60000 ms`. GitHub #675 recorded four hangs on one busy Mac (macOS 27.2 arm64, nushell 0.112.2), all in runs that write the restart-pending annotation, and found no cause: #684 only bounded the hang.

The cause, found on 2026-12-18 from a live hang and a reproducer (`design.md` has the evidence):

1. `main apply nlp-ms` pipes values into external commands as **strings** (`scripts/nlp-ms.nu:564-572`: the Secret entries into `kubectl create`, and, in `mark-restart-pending` at `:295-302`, the manifest into `kubectl annotate --local -f -`). nu writes a value that is not bytes into an external from a worker thread (`external stdin worker`), after drawing it with its `table` command. With no terminal, `table` asks for the terminal width, and nu's answer is to run `tput cols` and `tput lines`: **two processes started on that worker thread**, each with two pipes.
2. At the same time the main thread starts the next stage of the pipeline, `kubectl apply -f -` (`:571`). macOS has no atomic close-on-exec pipe creation (`pipe()`, then a second call marks it close-on-exec), so a process started in between by another thread inherits both ends of the new pipe. Here that process is `kubectl apply`, which lives as long as its stdin stays open.
3. The worker thread waits for the end of file of the `tput` pipe, and `kubectl apply` keeps it from coming. The worker also holds the write end of `kubectl annotate`'s stdin, so `annotate` never sees its end of file, never exits, and `apply` never sees the end of the annotate output: a circular wait, which is the one #675 captured (nu holding the write end of the annotate stdin and the read end of another pipe, the apply stub holding both ends of that other pipe).

Linux has `pipe2(O_CLOEXEC)`, so the hang has never been seen in CI there. The trigger is not in this repository, but this repository decides whether it is pulled: a value that is bytes never goes through `table` and never starts a process on that thread.

## What Changes

- `scripts/nlp-ms.nu`: the Secret entries piped into `kubectl create secret generic` and the manifest that `mark-restart-pending` hands on (to `kubectl annotate --local` or, when no restart is due, straight to `kubectl apply`) are bytes (`into binary`), with a comment that says why. The bytes `kubectl` reads are the same (`design.md`, D3).
- `tests/unit/scripts/nlp-ms-nu-secrets.test.ts`: a guard that runs `main apply nlp-ms` with a recording stub `tput` first on PATH, in a run that restarts and in one that does not, and asserts that nu ran no `tput` at all. It fails on `main` and holds wherever nu runs, Linux CI included.
- `changelog.d/675-nu-stdin-bytes.bugfix.md`.
- Not breaking: no MCP tool schema, REST shape or other published contract changes, and the arguments, the bytes and the exit statuses of the `kubectl` calls are the same.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This fixes a defect in how the script hands data to an external command: no requirement changes, so the change sets `skip_specs: true`.

## Impact

- `scripts/nlp-ms.nu` (the two pipe inputs and two comments), `tests/unit/scripts/nlp-ms-nu-secrets.test.ts` (one `describe`, two tests, 25 `nu` runs per pass instead of 23) and the new changelog fragment.
- A run of `./nlp.nu setup` / `main apply nlp-ms` starts no `tput` for these pipes any more: on a terminal it started none before, and without one it started six.
- Not covered: the same exposure in any other script (a value piped into an external with a second external after it in the same pipeline). The only other multi-stage pipeline that starts with a pipe into an external, `scripts/kubernetes.nu:282`, has one external stage, so nothing is started while its worker thread runs. Nothing is filed with nushell: that is the owner's decision (it is outward-facing).
