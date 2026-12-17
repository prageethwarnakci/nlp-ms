/**
 * Unit Test: `runNu`, the helper that runs the real nushell scripts in the unit tests, ends a run that does not finish
 * (GitHub issue #591)
 *
 * `runNu` (tests/unit/scripts/_helpers/nlp-ms-nu.ts) called `spawnSync` with no timeout. Once, under machine load, a `nu`
 * waited for ever on a `tput` it had started, with two stub children waiting on it, and the vitest worker, blocked in that
 * synchronous call, never reached its next test: vitest's own per-test timeout cannot interrupt a synchronous call, so the
 * whole unit run hung. This file pins what the helper does now, with shell scripts standing in for `nu` (so it needs no
 * nushell):
 *
 *  - a `nu` that never finishes is killed at the timeout of its run, together with every process it started (killing only
 *    `nu` leaves its children, the stubs, running), and the run comes back as a result: no status, and an output whose first
 *    line says it timed out and names the case and the time, followed by what the nu had written. The same line goes to
 *    stderr, where vitest shows it next to the failing test;
 *  - a `nu` that exits but leaves a process holding its output open is ended the same way, and its status does not pass for
 *    a success;
 *  - the kill of the process group is aimed only at a group that a live sentinel is shown to hold. `spawnSync` has reaped
 *    the `nu` by the time the helper signals its group, and a group id can be handed out again once no process is left in
 *    the group (the helper's own `runNu` comment has the measurement), so every run starts a sentinel in the group, which
 *    holds the id, and the wrapper records the sentinel's pid in a file in the folder of the case. The group is signalled
 *    once, after every run (not only a timeout), and at that moment the sentinel is alive and the `nu`, which `spawnSync`
 *    reaped, is not; afterwards nothing of the group is left, also what a `nu` that exited normally had left running. The
 *    check and the signal are two steps, and a sentinel that ends between them is not covered (the comment at `runNu` says
 *    so; no test pins that interval). A spawn that gave no usable pid (0, 1 or none) signals no group at all: kill(-0)
 *    would signal this process's own group, kill(-1) every process it may signal;
 *  - a group whose sentinel is not shown to hold it is not signalled at all (`sentinelProblem`: the recorded pid is a live
 *    process of that group, which `ps` says): a sentinel that a process of the run kills, that finds no `sleep` where it
 *    looks, or whose `sleep` ends at once. The run still returns the result of its nu, says on stderr that it did not signal
 *    the group, and a stuck run's first line says so instead of saying that everything was killed. The directories in which
 *    the sentinel's `sleep` is looked up are the system's, then those of this process's own PATH, never the stub tools';
 *  - `umask` and `fileSizeLimit` are pasted into the shell program of the wrapper, so a value that is not an octal mask or
 *    a positive integer, whatever command it holds, is refused with a RangeError before anything runs or is written;
 *  - a run that finishes is unaffected: its status, its output (stdout, then stderr), the stub calls, the file read back,
 *    and the arguments, working directory, stdin and environment the nu is given, and the umask and file size limit options;
 *  - the timeout is `timeoutMs` of the project, else a default that is generous for a loaded machine and still bounded; a
 *    `timeoutMs` that is not a positive integer (`spawnSync` reads 0 as no timeout, and throws for `NaN`, `Infinity`, a
 *    fraction or a non-number) is refused by the helper, with its own message, before anything is written.
 *
 * The stand-ins that never finish end by themselves after 24 to 27 s, not minutes: with the timeout logic removed, this
 * file fails within about 2 minutes (each stuck run lasts as long as its stand-in), and whatever the stand-ins left ends
 * by itself within 27 s. The sentinel of a run that was never signalled (a helper without the group kill) ends by itself
 * a minute past the timeout of its run.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspect } from 'node:util';
import { createSuiteDir, RECORDING_STUB, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { applyNlpMs, NU_RUN_TIMEOUT_MS, runNu, sandboxRoot, sentinelProblem, sentinelSearchPath, type NuProject, type NuRun } from './_helpers/nlp-ms-nu';

// spawnSync still does the work: the spy only lets a test read the options the helper gave it. `real.spawnSync` is the real one,
// for the tests that change an argument of the call (`withSentinelSearchPath`).
const { spawnSyncSpy, real } = vi.hoisted(() => ({ spawnSyncSpy: vi.fn(), real: { spawnSync: undefined as unknown as typeof import('node:child_process').spawnSync } }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  real.spawnSync = actual.spawnSync;
  spawnSyncSpy.mockImplementation(actual.spawnSync);
  return { ...actual, spawnSync: spawnSyncSpy };
});

const REPO_ROOT = path.join(__dirname, '../../..');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'nlp-ms-nu-helper-tests'); // tmp/ is git-ignored
let suiteDir = '';

/**
 * How long a stuck stand-in is given the first time: enough for `sh` to start and write its pids on a quiet machine, and
 * short for a quick test. On a busy one starting even a bare `sh` wrapper and script took more than 2 s in about 2 runs of
 * 100 (measured with a pass of the other nu tests running at the same time), and a run killed before its stand-in was up
 * proves nothing about the kill of what the stand-in started: `runStuck` repeats it with the longer timeouts.
 */
const FIRST_STUCK_TIMEOUT_MS = 2500;
const LONGER_STUCK_TIMEOUTS_MS = [5000, 8000];
/**
 * What a stuck run may take over its timeout: the kill, the kill of the group, the return, and a stall of the machine (one
 * run of the helper test once took 8 s over its timeout, with the helper's own `spawnSync` calls ending within 7 ms of theirs
 * in the 40 stuck runs measured: the cause is not known). The stand-ins end by themselves after 24 s or more, so a run
 * that waits for one is far over: the longest timeout, 8 s, and this are 20 s.
 */
const STUCK_MARGIN_MS = 12_000;
/** The time a hook or test that makes a stuck run gets (vitest's default is 10 s for a hook, 30 s for a test by vitest.unit.config.ts): a helper that does not end the run lasts as long as the stand-in, up to 27 s, and the assertions, not a timeout, should say so. */
const STUCK_TEST_TIMEOUT_MS = 60_000;
/** A value no script under test prints: it stands for the secrets a real run's environment can hold. */
const CANARY = 'fake-canary-env-value-591';
/** The timeout of a run that is meant to finish at once: far above what a loaded machine needs to start a stand-in, so it never ends the run. */
const FINISHING_TIMEOUT_MS = 20_000;
/** The most a sentinel may outlive the timeout of its run (the helper gives it a minute): a bound, so that what a dead helper leaves behind ends soon. */
const SENTINEL_MAX_MARGIN_MS = 5 * 60_000;
/** Where the wrapper of a run records the pid of the sentinel: in the folder of the case, next to `calls`, never in the project root the nu runs in. */
const SENTINEL_PID_FILE = 'sentinel-pid';
/**
 * Where, among the arguments of the helper's `spawnSync` call, the wrapper gets the directories in which it looks up the
 * sentinel's `sleep`: `['-c', script, nu, <search path>, <pid file>, ...arguments of the nu]`.
 */
const SEARCH_PATH_ARG = 3;
/** The pid file is the argument after it. */
const PID_FILE_ARG = 4;

/** The first line of the output of the stuck run `stuck`. */
const timeoutLine = ({ caseName, timeoutMs }: { caseName: string; timeoutMs: number }): string =>
  `runNu: case "${caseName}" timed out after ${timeoutMs} ms: the nu and every process it had started were killed.`;

/** A `nu` that finishes at once and says nothing. */
const SUCCEEDS = `#!/bin/sh
exit 0
`;

/**
 * A `nu` that finishes at once and reports what it was given: its arguments, working directory, stdin and some of its
 * environment (one variable of the caller, and one that is set only in the process that runs the test). It also writes to
 * stderr, makes one stub call and writes the file the helper reads back.
 */
const REPORTS = `#!/bin/sh
echo "args: $*"
echo "to stderr" >&2
echo "cwd: $(pwd -P)"
echo "stdin: [$(cat)]"
echo "PATH: $PATH"
echo "HOME: $HOME"
echo "LC_ALL: $LC_ALL"
echo "STUB_CALLS: $STUB_CALLS"
echo "FROM_CALLER: $FROM_CALLER"
echo "ONLY_IN_TEST_PROCESS_591: [\${ONLY_IN_TEST_PROCESS_591-not set}]"
kubectl apply -f -
printf 'written by the stand-in\\n' > result.txt
`;

/** A `nu` that fails. */
const FAILS = `#!/bin/sh
echo "no good" >&2
exit 3
`;

/** A `nu` that is killed by a signal long before any timeout. */
const KILLS_ITSELF = `#!/bin/sh
echo "about to die"
kill -9 $$
`;

/** A `nu` that reports the umask and file size limit it runs under. */
const REPORTS_LIMITS = `#!/bin/sh
echo "umask: $(umask)"
echo "ulimit: $(ulimit -f)"
`;

/** A `nu` for `applyNlpMs`: it writes the .env file, makes a stub call, and writes an error that miette wraps over two lines. */
const APPLIES = `#!/bin/sh
printf 'KEY=value\\n' > .env
printf 'Error: wrapped\\n  | continued here\\n' >&2
kubectl apply -f -
`;

/**
 * A `nu` that never finishes and has children of its own, as the real hang had two stub children: one `sleep`, and a
 * subshell with a `sleep` of its own. It records the pids of all four and ignores SIGTERM, as a stuck process may. Its
 * two lines of output come last, each after the pids it follows (the grandchild's is recorded by the subshell, which
 * writes the stderr line): a run that has both lines was killed when the stand-in was up (`runStuck`).
 */
const NEVER_FINISHES = `#!/bin/sh
trap '' TERM HUP INT
echo $$ > "$PID_DIR/stub"
sleep 24 &
echo $! > "$PID_DIR/child"
( sleep 25 & echo $! > "$PID_DIR/grandchild"; echo "and wrote this to stderr" >&2; wait ) &
echo $! > "$PID_DIR/subshell"
echo "the stand-in started its children"
wait
`;
const NEVER_FINISHES_OUTPUT = 'the stand-in started its children\nand wrote this to stderr\n';

/** A `nu` that never finishes and has no child: it becomes `sleep`, so when it is killed and reaped nothing of it is left in its group. */
const NEVER_FINISHES_ALONE = `#!/bin/sh
trap '' TERM
echo $$ > "$PID_DIR/stub"
echo "the stand-in is alone"
exec sleep 26
`;
const NEVER_FINISHES_ALONE_OUTPUT = 'the stand-in is alone\n';

/** A `nu` that exits 0 at once, but leaves a child running that holds its stdout and stderr open. */
const LEAVES_A_CHILD = `#!/bin/sh
echo $$ > "$PID_DIR/stub"
sleep 27 &
echo $! > "$PID_DIR/child"
echo "the stand-in is done, its child is not"
exit 0
`;
const LEAVES_A_CHILD_OUTPUT = 'the stand-in is done, its child is not\n';

/** A `nu` that exits 0 at once, leaving a process running that holds neither of its output pipes (so nothing waits for it). */
const LEAVES_A_DAEMON = `#!/bin/sh
echo $$ > "$PID_DIR/stub"
sleep 27 </dev/null >/dev/null 2>&1 &
echo $! > "$PID_DIR/daemon"
echo "the stand-in is done, its daemon is not"
exit 0
`;
const LEAVES_A_DAEMON_OUTPUT = 'the stand-in is done, its daemon is not\n';

/**
 * A `nu` that does what a run does: it writes to stdout and stderr, makes a stub call, writes a file, and exits with a status
 * of its own. It records its pid, which is the id of its group, and touches no process outside that group. When
 * `KILL_THE_SENTINEL` is set it first ends the sentinel on purpose: it kills every other process of its own process group (the
 * sentinel, when there is one). Without it, it leaves the group alone, so that a sentinel that did start (as one would, were
 * the helper to ignore the directories it is given for the sentinel's `sleep`) is alive when the helper checks the group.
 * Either way it then waits, for at most about 6 s, until the sentinel is gone or only waits to be reaped (a zombie), and only
 * then does the rest. A sentinel that "ends at once" or never starts has ended when `ps` no longer shows it as alive, and without
 * the wait that was not settled when the helper looked: on a loaded Mac the helper sometimes met such a sentinel still alive in
 * the group, as `(sh)` or `/bin/sh .../sleep 80`, and rightly signalled the group (the row failed in 14 of the 36 runs of this
 * file, in one series of mutation runs, that had nothing to do with it; the cause was not measured, starting a script as the
 * `sleep` being slower than the rest of this stand-in is the likely one). The helper's own gap, between its `ps` and its
 * `kill`, is not what these rows are about, so they must not depend on how fast an `exec` is.
 */
const KILLS_THE_SENTINEL = `#!/bin/sh
echo $$ > "$PID_DIR/stub"
if [ -n "$KILL_THE_SENTINEL" ]; then
  for pid in $(ps -A -o pid=,pgid= | awk -v group="$$" '$2 == group && $1 != group { print $1 }'); do
    kill -9 "$pid" 2>/dev/null
  done
fi
sentinel=$(cat "$(dirname "$STUB_CALLS")/sentinel-pid" 2>/dev/null)
tries=0
while [ "$tries" -lt 100 ]; do
  case "$(ps -o stat= -p "$sentinel" 2>/dev/null)" in '' | Z*) break ;; esac
  sleep 0.05
  tries=$((tries + 1))
done
echo "to stdout"
echo "to stderr" >&2
kubectl apply -f -
printf 'KEY=value\\n' > .env
exit 4
`;
/** What a run of that stand-in returns whatever happened to its sentinel (the file read back is `.env`). */
const KILLS_THE_SENTINEL_RESULT: NuRun = { status: 4, output: 'to stdout\nto stderr\n', calls: [['kubectl', 'apply', '-f', '-']], written: 'KEY=value\n' };

const STAND_INS: Record<string, string> = {
  succeeds: SUCCEEDS,
  reports: REPORTS,
  fails: FAILS,
  'kills-itself': KILLS_ITSELF,
  'reports-limits': REPORTS_LIMITS,
  applies: APPLIES,
  'kills-the-sentinel': KILLS_THE_SENTINEL,
  'never-finishes': NEVER_FINISHES,
  'never-finishes-alone': NEVER_FINISHES_ALONE,
  'leaves-a-child': LEAVES_A_CHILD,
  'leaves-a-daemon': LEAVES_A_DAEMON,
};

const standIn = (name: string): string => path.join(suiteDir, 'bin', name);

/** The project of a run: no script, an entry the stand-ins read or ignore. */
const project = (extra: Partial<NuProject> = {}): NuProject => ({ scripts: [], entryName: 'run.nu', entry: 'the entry script\n', ...extra });

/** A directory with no `sleep` in it, and one whose `sleep` ends at once: the two places a sentinel's `sleep` can be looked up in and not be a sentinel. */
const NO_SLEEP_DIR = (): string => path.join(suiteDir, 'no-sleep-bin');
const EXITING_SLEEP_DIR = (): string => path.join(suiteDir, 'exiting-sleep-bin');

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'stubs'));
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  fs.mkdirSync(NO_SLEEP_DIR());
  fs.mkdirSync(EXITING_SLEEP_DIR());
  writeExecutable(path.join(suiteDir, 'stubs', 'kubectl'), RECORDING_STUB);
  writeExecutable(path.join(EXITING_SLEEP_DIR(), 'sleep'), SUCCEEDS);
  for (const [name, script] of Object.entries(STAND_INS)) writeExecutable(standIn(name), script);
});

afterAll(() => {
  // No process is killed here: a pid recorded earlier may have been given to another process since, and a stand-in or a
  // sentinel that a broken helper left running ends by itself (see its sleep).
  removeSuiteDir(suiteDir, BASE_DIR);
});

/** The pids a stand-in recorded in `dir`, by file name; none for a file that is empty because the stand-in was killed while writing it. */
function pidsOf(dir: string): Record<string, number> {
  const pids: Record<string, number> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const pid = Number.parseInt(fs.readFileSync(path.join(dir, name), 'utf-8'), 10);
    if (Number.isInteger(pid) && pid > 1) pids[name] = pid; // never 0 or 1: kill(0) signals this process's own group
  }
  return pids;
}

/** Whether `pid` is a running process: one that was killed and is waiting to be reaped (a zombie) is not. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8', timeout: 10_000 }).trim().startsWith('Z');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'; // no ps to ask: assume it still runs; ps exits 1 when the process is gone
  }
}

/** The stand-in recorded `expected` (file names) and every pid in them is gone: the kill is a signal, so the processes may take a moment to go. */
async function expectAllGone(dir: string, expected: string[]): Promise<void> {
  const pids = pidsOf(dir);
  expect(Object.keys(pids), 'the stand-in recorded its pids before it was killed (a machine too busy to start it in 8 s?)').toEqual(expected);
  await vi.waitFor(
    () => {
      expect(Object.entries(pids).filter(([, pid]) => isRunning(pid)).map(([name]) => name)).toEqual([]);
    },
    { timeout: 5000, interval: 50 }
  );
}

/** A process of a group, as `ps` lists it: its pid and the command line. */
interface Member {
  pid: number;
  command: string;
}

/** The live processes of the process group `pgid`: a zombie, which only waits to be reaped, is not one. (`args` is the POSIX name of the keyword that macOS and Linux also call `command`.) */
function groupMembers(pgid: number): Member[] {
  const listing = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,args='], { encoding: 'utf-8', timeout: 10_000 });
  return listing.split('\n').flatMap((line) => {
    const [, pid, group, stat, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    return Number(group) === pgid && !stat.startsWith('Z') ? [{ pid: Number(pid), command }] : [];
  });
}

/** One signal the helper sent to a process group (a `process.kill` with a negative pid): which group, which signal, and who was alive in the group when it was sent. */
interface GroupSignal {
  pgid: number;
  signal: string | number | undefined;
  members: Member[];
}

/** Runs `body` and records each signal it sends to a process group, with the live members of the group at that moment; the signal is still delivered. */
function recordGroupSignals<T>(body: () => T): { result: T; signals: GroupSignal[] } {
  const signals: GroupSignal[] = [];
  const realKill = process.kill;
  const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid < 0) signals.push({ pgid: -pid, signal, members: groupMembers(-pid) });
    return realKill.call(process, pid, signal);
  });
  try {
    return { result: body(), signals };
  } finally {
    spy.mockRestore();
  }
}

/** What `body` did besides returning: each signal it sent to a process group (see `recordGroupSignals`), and each `console.error` call (its arguments). */
function observe<T>(body: () => T): { result: T; signals: GroupSignal[]; logged: unknown[][] } {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const { result, signals } = recordGroupSignals(body);
    return { result, signals, logged: [...consoleError.mock.calls] }; // copied: mockRestore clears the calls
  } finally {
    consoleError.mockRestore();
  }
}

/**
 * Runs `body` with the `spawnSync` of the helper given `searchPath` as the directories in which the wrapper looks up the
 * sentinel's `sleep`, instead of the helper's own: the way to make the sentinel fail to start as it would on a machine that
 * has no `sleep` there (an empty directory), or whose `sleep` is no sleep (a directory with one that ends at once). The
 * wrapper script, the nu and the rest of the call are the real ones.
 */
function withSentinelSearchPath<T>(searchPath: string, body: () => T): T {
  spawnSyncSpy.mockImplementation((file, args: string[], options) => real.spawnSync(file, args.map((arg, index) => (index === SEARCH_PATH_ARG ? searchPath : arg)), options));
  try {
    return body();
  } finally {
    spawnSyncSpy.mockImplementation(real.spawnSync);
  }
}

/** The `ps` state of `pid` (such as "Ss", or "Z" for a zombie), or undefined when there is no such process. */
function stateOf(pid: number): string | undefined {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8', timeout: 10_000 }).trim() || undefined;
  } catch {
    return undefined; // ps exits 1 when the process is gone
  }
}

/**
 * The helper signalled the group of a `nu` that `spawnSync` had already reaped (it ended, or was killed at its timeout), and
 * the only live process the group held was the sentinel: a `sleep` that outlives the timeout of its run, for a bounded time.
 * A group that had no process left would have been free to be given to another group, and the signal would have hit it.
 */
function expectTheSentinelHeldTheGroup({ signal, members }: GroupSignal, timeoutMs: number): void {
  expect(signal).toBe('SIGKILL');
  expect(members.map(({ command }) => command)).toEqual([expect.stringMatching(/^sleep \d+$/)]);
  const lifetimeMs = Number.parseInt(members[0].command.split(' ')[1], 10) * 1000;
  expect(lifetimeMs).toBeGreaterThan(timeoutMs);
  expect(lifetimeMs).toBeLessThanOrEqual(timeoutMs + SENTINEL_MAX_MARGIN_MS);
}

/** Nothing is left of the process group `pgid`: the kill is a signal, so the processes may take a moment to go. */
async function expectGroupGone(pgid: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(groupMembers(pgid).map(({ command }) => command)).toEqual([]);
    },
    { timeout: 5000, interval: 50 }
  );
}

/** One run of a stuck stand-in: its result, how long the call took, the case and timeout it ran with, the folder its pids are in, and what the helper wrote with console.error (each call's arguments). */
interface Stuck {
  run: NuRun;
  elapsedMs: number;
  caseName: string;
  timeoutMs: number;
  pidDir: string;
  logged: unknown[][];
}

function runStuckOnce(name: string, caseName: string, timeoutMs: number, extra: Partial<NuProject>): Stuck {
  const pidDir = path.join(suiteDir, `pids-${caseName}`);
  fs.mkdirSync(pidDir);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const started = Date.now();
    const run = runNu(standIn(name), suiteDir, caseName, project({ timeoutMs, ...extra }), { PID_DIR: pidDir, CANARY_591: CANARY });
    return { run, elapsedMs: Date.now() - started, caseName, timeoutMs, pidDir, logged: [...consoleError.mock.calls] }; // copied: mockRestore clears the calls
  } finally {
    consoleError.mockRestore();
  }
}

/**
 * A run of the stuck stand-in `name`, with a case name that starts with `caseName` and ends with its timeout. A run that
 * was killed before the stand-in was up (its output does not end with `upOutput`, which the stand-in writes once it has
 * started everything it starts) says nothing about the kill, so it is repeated with the next, longer timeout; the result
 * is the first run that was up, or the last run.
 */
function runStuck(name: string, caseName: string, upOutput: string, extra: Partial<NuProject> = {}): Stuck {
  let stuck = runStuckOnce(name, `${caseName}-${FIRST_STUCK_TIMEOUT_MS}`, FIRST_STUCK_TIMEOUT_MS, extra);
  for (const timeoutMs of LONGER_STUCK_TIMEOUTS_MS) {
    if (stuck.run.output.endsWith(upOutput)) break;
    stuck = runStuckOnce(name, `${caseName}-${timeoutMs}`, timeoutMs, extra);
  }
  return stuck;
}

/** Runs the project (a stand-in `nu`) as the helper starts every run, and with the umask option, which adds a `umask` line to the script of that same `/bin/sh -c` wrapper. */
const WAYS = [
  { way: 'with no umask or file size limit', slug: 'plain', extra: {} },
  { way: 'under the umask option', slug: 'umask', extra: { umask: '022' } },
];

describe.each(WAYS)('a nu that never finishes, run $way', ({ slug, extra }) => {
  let stuck: Stuck;

  beforeAll(() => {
    stuck = runStuck('never-finishes', `never-finishes-${slug}`, NEVER_FINISHES_OUTPUT, extra);
  }, STUCK_TEST_TIMEOUT_MS);

  test('the call comes back at its timeout, not when the nu ends', () => {
    expect(stuck.elapsedMs).toBeLessThan(stuck.timeoutMs + STUCK_MARGIN_MS); // the stand-in runs for 24 s or more
  });

  test('its result has no status, and an output of the timeout line, then what the nu had written (stdout, then stderr)', () => {
    expect(stuck.run).toStrictEqual({ status: null, output: `${timeoutLine(stuck)}\n${NEVER_FINISHES_OUTPUT}`, calls: [], written: '' });
  });

  test('its timeout line holds nothing of the environment of the run: not a value it was given, not a path it was run in', () => {
    const [line] = stuck.run.output.split('\n');

    expect(line).toContain('timed out');
    for (const secret of [CANARY, stuck.pidDir, suiteDir]) expect(line).not.toContain(secret);
  });

  test('the same line goes to stderr, as the one argument of one console.error call', () => {
    expect(stuck.logged).toEqual([[timeoutLine(stuck)]]);
  });

  test('nothing it started is left running: not the nu, not its children, not the child of its child', async () => {
    await expectAllGone(stuck.pidDir, ['child', 'grandchild', 'stub', 'subshell']);
  });
});

// The next two cases run in the test, not in a hook: the helper throwing is a failure of the test that names it, not of a hook.
describe('a nu that never finishes and has no child of its own', () => {
  test('its group is held by the sentinel when the kill for it is sent, though spawnSync reaped the nu: the group still exists then, so no other group has its id; still a result, and nothing is left running', async () => {
    const { result: stuck, signals } = recordGroupSignals(() => runStuck('never-finishes-alone', 'never-finishes-alone', NEVER_FINISHES_ALONE_OUTPUT));
    const [signal] = signals.slice(-1); // the last run is the one that was up (`runStuck` stops at the first)

    expect(stuck.elapsedMs).toBeLessThan(stuck.timeoutMs + STUCK_MARGIN_MS);
    expect(stuck.run).toStrictEqual({ status: null, output: `${timeoutLine(stuck)}\n${NEVER_FINISHES_ALONE_OUTPUT}`, calls: [], written: '' });
    expect(signal, 'the helper signalled the process group of the run').toBeDefined();
    expect(signal.pgid).toBe(pidsOf(stuck.pidDir).stub); // the nu led its own group
    expectTheSentinelHeldTheGroup(signal, stuck.timeoutMs);
    await expectAllGone(stuck.pidDir, ['stub']);
    await expectGroupGone(signal.pgid);
  }, STUCK_TEST_TIMEOUT_MS);
});

describe('a nu that exits but leaves a child holding its output open', () => {
  test('is a timeout too, not the success its status says (the stand-in itself exited 0): the run has no status, and its child is killed', async () => {
    const stuck = runStuck('leaves-a-child', 'leaves-a-child', LEAVES_A_CHILD_OUTPUT);

    expect(stuck.elapsedMs).toBeLessThan(stuck.timeoutMs + STUCK_MARGIN_MS);
    expect(stuck.run).toStrictEqual({ status: null, output: `${timeoutLine(stuck)}\n${LEAVES_A_CHILD_OUTPUT}`, calls: [], written: '' });
    await expectAllGone(stuck.pidDir, ['child', 'stub']);
  }, STUCK_TEST_TIMEOUT_MS);
});

describe('the process group of a nu that exits normally', () => {
  test('is signalled once, after the run, while only its sentinel is left in it (the nu was reaped): then nothing of it is left, and nothing was said on stderr', async () => {
    const { result: run, signals, logged } = observe(() => runNu(standIn('succeeds'), suiteDir, 'group-finishes', project({ timeoutMs: FINISHING_TIMEOUT_MS }), {}));

    expect(run).toStrictEqual({ status: 0, output: '', calls: [], written: '' });
    expect(signals).toHaveLength(1);
    expectTheSentinelHeldTheGroup(signals[0], FINISHING_TIMEOUT_MS);
    expect(logged, 'a sentinel that holds its group is nothing to warn about').toEqual([]);
    await expectGroupGone(signals[0].pgid);
  });

  test('has its sentinel recorded by the wrapper, in the folder of the case: the pid file holds the pid of the process that held the group', () => {
    const { signals } = observe(() => runNu(standIn('succeeds'), suiteDir, 'group-records-sentinel', project({ timeoutMs: FINISHING_TIMEOUT_MS }), {}));
    const pidFile = path.join(path.dirname(sandboxRoot(suiteDir, 'group-records-sentinel')), SENTINEL_PID_FILE);

    expect(signals).toHaveLength(1);
    expect(fs.readFileSync(pidFile, 'utf-8')).toBe(`${signals[0].members[0].pid}\n`);
    expect(fs.readdirSync(sandboxRoot(suiteDir, 'group-records-sentinel')).sort()).toEqual(['run.nu', 'scripts']); // not in the project root, where the nu runs and the tests list what a script left
  });

  test('holds a process the nu left running, which holds neither output pipe: the run is not a timeout, and that process is killed with the group', async () => {
    const pidDir = path.join(suiteDir, 'pids-leaves-a-daemon');
    fs.mkdirSync(pidDir);

    const run = runNu(standIn('leaves-a-daemon'), suiteDir, 'leaves-a-daemon', project({ timeoutMs: FINISHING_TIMEOUT_MS }), { PID_DIR: pidDir });

    expect(run).toStrictEqual({ status: 0, output: LEAVES_A_DAEMON_OUTPUT, calls: [], written: '' });
    await expectAllGone(pidDir, ['daemon', 'stub']);
  });
});

/**
 * The ways the sentinel of a run can fail to hold the group of its nu. The group may be signalled only while a process of it is
 * alive (otherwise its id may be another group's), so each of these must end in no signal at all: a process of the run kills
 * the sentinel (`searchPath` undefined: the real wrapper and the real `sleep`; `kill` set: the stand-in ends the sentinel), the
 * wrapper finds no `sleep` where it looks (an empty directory), or finds one that ends at once. The last two give the wrapper
 * another `searchPath` than the helper's, and the stand-in leaves its group alone in them (no `kill`): a helper that ignored
 * that search path would start a real sentinel, which would be alive and hold the group, so it would signal the group, and the
 * row would fail. (With the stand-in killing every other process of its group in all three rows, a sentinel that did start
 * would have been ended by it, and these two rows would have passed whatever the helper did with the search path.)
 */
const FAILING_SENTINELS: { slug: string; how: string; searchPath?: () => string; kill?: boolean }[] = [
  { slug: 'killed-by-the-run', how: 'is killed by a process of the run', kill: true },
  { slug: 'no-sleep', how: 'finds no sleep', searchPath: NO_SLEEP_DIR },
  { slug: 'sleep-ends-at-once', how: 'has a sleep that ends at once', searchPath: EXITING_SLEEP_DIR },
];

describe.each(FAILING_SENTINELS)('a run whose sentinel $how', ({ slug, searchPath, kill }) => {
  test('does not signal its process group, whose id nothing holds any more: it says so on stderr, in one line that names the case, and the run returns the result of its nu', async () => {
    const caseName = `failing-sentinel-${slug}`;
    const pidDir = path.join(suiteDir, `pids-${caseName}`);
    fs.mkdirSync(pidDir);
    const run = (): NuRun =>
      runNu(standIn('kills-the-sentinel'), suiteDir, caseName, project({ readBack: '.env', timeoutMs: FINISHING_TIMEOUT_MS }), { PID_DIR: pidDir, ...(kill ? { KILL_THE_SENTINEL: '1' } : {}) });

    const { result, signals, logged } = observe(() => (searchPath ? withSentinelSearchPath(searchPath(), run) : run()));

    expect(result).toStrictEqual(KILLS_THE_SENTINEL_RESULT);
    expect(signals, 'a group that no sentinel is shown to hold was signalled').toEqual([]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toEqual([expect.stringContaining(`case "${caseName}": its process group was not signalled`)]);
    expect(logged[0][0]).not.toContain('\n');
    await expectGroupGone(pidsOf(pidDir).stub); // nothing is left of the run
  });
});

/** The first line of the output of a stuck run whose group the helper did not signal. */
const unsignalledTimeoutLine = ({ caseName, timeoutMs }: { caseName: string; timeoutMs: number }): string =>
  `runNu: case "${caseName}" timed out after ${timeoutMs} ms: its process group was not signalled (see the warning), so what the nu had started may still be running.`;

describe('a nu that never finishes, whose sentinel is not there', () => {
  test('is ended at its timeout all the same, without a signal to its group; the first line of its output says that the group was not signalled instead of saying that everything was killed', async () => {
    const { result: stuck, signals } = recordGroupSignals(() => withSentinelSearchPath(NO_SLEEP_DIR(), () => runStuck('never-finishes-alone', 'never-finishes-alone-no-sentinel', NEVER_FINISHES_ALONE_OUTPUT)));

    expect(stuck.elapsedMs).toBeLessThan(stuck.timeoutMs + STUCK_MARGIN_MS);
    expect(stuck.run).toStrictEqual({ status: null, output: `${unsignalledTimeoutLine(stuck)}\n${NEVER_FINISHES_ALONE_OUTPUT}`, calls: [], written: '' });
    expect(signals, 'a group that no sentinel is shown to hold was signalled').toEqual([]);
    expect(stuck.logged).toEqual([[unsignalledTimeoutLine(stuck)], [expect.stringContaining(`case "${stuck.caseName}": its process group was not signalled`)]]);
    await expectAllGone(stuck.pidDir, ['stub']); // spawnSync killed the nu itself, which had no child
  }, STUCK_TEST_TIMEOUT_MS);
});

describe('a spawn that gave no usable pid', () => {
  test.each([0, 1, undefined])('has no process group to signal when the pid is %s: kill(-0) would signal this process\'s own group, kill(-1) every process it may signal; there is no group, so nothing is said either', (pid) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true); // never passed on: a helper that signalled these would hurt
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      spawnSyncSpy.mockImplementationOnce(() => ({ pid, status: 0, signal: null, stdout: '', stderr: '', output: [null, '', ''], error: undefined }));

      runNu(standIn('succeeds'), suiteDir, `no-pid-${pid}`, project(), {});

      expect(kill).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      consoleError.mockRestore();
    }
  });
});

describe('a signal to the process group that fails', () => {
  /**
   * A `process.kill` that delivers the signal, so that no sentinel is left behind, and then fails with `code`. What the real
   * signal did (a group that is already gone is ESRCH) is not the failure under test: it is swallowed here.
   */
  const failingKill = (code: string) => {
    const realKill = process.kill;
    return vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      try {
        realKill.call(process, pid, signal);
      } catch {
        // see above
      }
      throw Object.assign(new Error(`kill ${code}`), { code });
    });
  };
  const runSucceeding = (caseName: string): NuRun => runNu(standIn('succeeds'), suiteDir, caseName, project({ timeoutMs: FINISHING_TIMEOUT_MS }), {});

  test('with ESRCH (the group is already gone) is fine: the run still returns its result', () => {
    const kill = failingKill('ESRCH');
    try {
      expect(runSucceeding('group-signal-esrch')).toStrictEqual({ status: 0, output: '', calls: [], written: '' });
    } finally {
      kill.mockRestore();
    }
  });

  test('with EPERM (the group is not this process\'s to signal, as a group id given to someone else would be) is not swallowed', () => {
    const kill = failingKill('EPERM');
    try {
      expect(() => runSucceeding('group-signal-eperm')).toThrow('kill EPERM');
    } finally {
      kill.mockRestore();
    }
  });
});

describe('a run that finishes', () => {
  test('is unaffected: the nu gets its arguments, working directory, stdin and environment, and nothing of this process; the result is the status, stdout then stderr, the stub calls and the file read back', () => {
    const root = sandboxRoot(suiteDir, 'reports');
    const stubPath = [path.join(suiteDir, 'stubs'), path.join(suiteDir, 'bin'), '/usr/bin', '/bin'].join(path.delimiter);
    process.env.ONLY_IN_TEST_PROCESS_591 = 'leaked'; // set in this process only: the nu must not see it
    try {
      const run = runNu(standIn('reports'), suiteDir, 'reports', project({ nuArgs: ['x', 'y'], readBack: 'result.txt' }), { FROM_CALLER: 'a value the caller passed' });

      expect(run).toStrictEqual({
        status: 0,
        output: [
          'args: --no-config-file run.nu x y',
          `cwd: ${fs.realpathSync(root)}`,
          'stdin: []',
          `PATH: ${stubPath}`,
          `HOME: ${path.dirname(root)}`,
          'LC_ALL: C',
          `STUB_CALLS: ${path.join(path.dirname(root), 'calls')}`,
          'FROM_CALLER: a value the caller passed',
          'ONLY_IN_TEST_PROCESS_591: [not set]',
          'to stderr',
          '',
        ].join('\n'),
        calls: [['kubectl', 'apply', '-f', '-']],
        written: 'written by the stand-in\n',
      });
      expect(fs.readdirSync(root).sort()).toEqual(['result.txt', 'run.nu', 'scripts']); // the helper adds nothing to the project root
    } finally {
      delete process.env.ONLY_IN_TEST_PROCESS_591;
    }
  });

  test('a failing nu keeps its own status', () => {
    const run = runNu(standIn('fails'), suiteDir, 'fails', project(), {});

    expect(run).toStrictEqual({ status: 3, output: 'no good\n', calls: [], written: '' });
  });

  test('a nu that is killed by a signal long before any timeout has no status either, and is not reported as timed out', () => {
    const run = runNu(standIn('kills-itself'), suiteDir, 'kills-itself', project(), {});

    expect(run).toStrictEqual({ status: null, output: 'about to die\n', calls: [], written: '' });
  });

  test('the umask and the file size limit still reach the nu, through the sh wrapper', () => {
    const run = runNu(standIn('reports-limits'), suiteDir, 'reports-limits', project({ umask: '027', fileSizeLimit: 7 }), {});

    expect(run).toStrictEqual({ status: 0, output: 'umask: 0027\nulimit: 7\n', calls: [], written: '' });
  });

  test('applyNlpMs still returns the status, the output (a wrapped miette error on one line), the stub calls and the .env it read back', () => {
    const run = applyNlpMs(standIn('applies'), suiteDir, 'applies', {});

    expect(run).toStrictEqual({ status: 0, output: 'Error: wrapped continued here\n', calls: [['kubectl', 'apply', '-f', '-']], dotenv: 'KEY=value\n' });
  });
});

/** The first executable file called `name` in the directories of this process's own PATH, or undefined. */
function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter((entry) => path.isAbsolute(entry))) {
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return path.join(dir, name);
    } catch {
      // not here
    }
  }
  return undefined;
}

describe('the wrapper of a run', () => {
  beforeEach(() => {
    spawnSyncSpy.mockClear();
  });

  test('gets the nu, the directories of the sentinel\'s sleep, the pid file and the arguments of the nu as arguments, and none of them is pasted into its script', () => {
    const caseName = 'wrapper-arguments';
    const nuArgs = ['x y', '$(touch injected-by-an-argument)', "it's"];

    runNu(standIn('succeeds'), suiteDir, caseName, project({ nuArgs, umask: '027', fileSizeLimit: 7, timeoutMs: FINISHING_TIMEOUT_MS }), {});

    const [file, args] = spawnSyncSpy.mock.calls[0] as [string, string[]];
    const pidFile = path.join(path.dirname(sandboxRoot(suiteDir, caseName)), SENTINEL_PID_FILE);
    expect(file).toBe('/bin/sh');
    expect(args.slice(0, 2)).toEqual(['-c', expect.any(String)]);
    expect(args.slice(2)).toEqual([standIn('succeeds'), sentinelSearchPath(), pidFile, '--no-config-file', 'run.nu', ...nuArgs]);
    expect(args[SEARCH_PATH_ARG]).toBe(sentinelSearchPath());
    expect(args[PID_FILE_ARG]).toBe(pidFile);
    for (const value of [standIn('succeeds'), suiteDir, pidFile, 'run.nu', ...nuArgs]) expect(args[1]).not.toContain(value);
    expect(args[1]).toContain('umask 027'); // what is pasted in is the options that were checked: see `umask and fileSizeLimit`
    expect(args[1]).toContain('ulimit -f 7');
    expect(fs.existsSync(path.join(sandboxRoot(suiteDir, caseName), 'injected-by-an-argument'))).toBe(false);
  });
});

describe('the directories in which the wrapper looks up the sentinel\'s sleep', () => {
  test('are the system\'s first, then the absolute directories of this process\'s own PATH (a machine whose sleep is elsewhere, such as NixOS, still gets a sentinel); empty and relative entries are left out', () => {
    expect(sentinelSearchPath('/opt/own/bin:relative/bin::/another:.')).toBe('/usr/bin:/bin:/opt/own/bin:/another');
    expect(sentinelSearchPath('')).toBe('/usr/bin:/bin');
    expect(sentinelSearchPath()).toBe(sentinelSearchPath(process.env.PATH));
  });

  test('do not depend on the PATH of this process: with none that holds a sleep, the sentinel still holds the group', () => {
    const onlyPs = path.join(suiteDir, 'only-ps-bin');
    fs.mkdirSync(onlyPs);
    fs.symlinkSync(findOnPath('ps') as string, path.join(onlyPs, 'ps')); // this test's own ps calls and the helper's need it
    const ownPath = process.env.PATH;
    process.env.PATH = onlyPs;
    try {
      const { result: run, signals, logged } = observe(() => runNu(standIn('succeeds'), suiteDir, 'path-without-sleep', project({ timeoutMs: FINISHING_TIMEOUT_MS }), {}));

      expect(run).toStrictEqual({ status: 0, output: '', calls: [], written: '' });
      expect(signals).toHaveLength(1);
      expectTheSentinelHeldTheGroup(signals[0], FINISHING_TIMEOUT_MS);
      expect(logged).toEqual([]);
    } finally {
      process.env.PATH = ownPath;
    }
  });

  test('never include the directory of the stub tools of the run: a stub called sleep is not the sentinel', () => {
    const otherSuite = createSuiteDir(path.join(BASE_DIR, 'stub-sleep'));
    try {
      fs.mkdirSync(path.join(otherSuite, 'stubs'));
      writeExecutable(path.join(otherSuite, 'stubs', 'sleep'), RECORDING_STUB); // a sentinel that was this stub would end at once, and record a call
      const { result: run, signals } = observe(() => runNu(standIn('succeeds'), otherSuite, 'stub-called-sleep', project({ timeoutMs: FINISHING_TIMEOUT_MS }), {}));

      expect(run).toStrictEqual({ status: 0, output: '', calls: [], written: '' });
      expect(signals).toHaveLength(1);
      expectTheSentinelHeldTheGroup(signals[0], FINISHING_TIMEOUT_MS);
    } finally {
      removeSuiteDir(otherSuite, path.join(BASE_DIR, 'stub-sleep'));
    }
  });
});

describe('sentinelProblem, which decides whether the process group of a run may be signalled', () => {
  let leader: ChildProcess; // a live sleep that leads a process group of its own: the sentinel of a group that is held
  let zombieParent: ChildProcess;
  let zombie = 0; // a process that ended and is not reaped, because its parent does not wait for it
  const pidFile = (name: string, content?: string): string => {
    const file = path.join(suiteDir, `sentinel-pid-${name}`);
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
  };

  beforeAll(async () => {
    leader = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    // The child ends after a second, when its parent is `sleep 25` (which never waits for a child): a zombie that stays.
    zombieParent = spawn('/bin/sh', ['-c', 'sleep 1 & echo $!; exec sleep 25'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    zombie = await new Promise<number>((resolve) => zombieParent.stdout?.once('data', (chunk) => resolve(Number.parseInt(String(chunk), 10))));
    await vi.waitFor(() => expect(stateOf(zombie)).toMatch(/^Z/), { timeout: 20_000, interval: 100 });
  }, STUCK_TEST_TIMEOUT_MS);

  afterAll(() => {
    // Our own children, by handle: not a pid taken from a file.
    leader.kill('SIGKILL');
    zombieParent.kill('SIGKILL');
  });

  test('has nothing to object to when the recorded process is alive and in the group', () => {
    expect(sentinelProblem(pidFile('held', `${leader.pid}\n`), leader.pid as number)).toBeUndefined();
  });

  test.each([
    { slug: 'no file', content: undefined },
    { slug: 'an empty file', content: '' },
    { slug: 'text', content: 'sleep\n' },
    { slug: '0', content: '0\n' },
    { slug: '1', content: '1\n' },
    { slug: 'a negative number', content: '-5\n' },
    { slug: 'a fraction', content: '1.5\n' },
    { slug: 'a pid followed by text', content: '123abc\n' },
    { slug: 'two lines', content: '123\n456\n' },
  ])('objects when the pid file holds $slug: a pid that was not recorded is not a sentinel', ({ slug, content }) => {
    expect(sentinelProblem(pidFile(`unusable-${slug}`, content), leader.pid as number)).toMatch(/^the wrapper recorded no usable sentinel pid \(/);
  });

  test('objects when the recorded process is not running', () => {
    const ended = execFileSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf-8' }).trim(); // a pid that was a process a moment ago

    expect(sentinelProblem(pidFile('ended', `${ended}\n`), leader.pid as number)).toBe(`the sentinel (pid ${ended}) is not running`);
  });

  test('objects when the recorded process has ended and only waits to be reaped (a zombie still has its group, and not a sleep to hold it)', () => {
    expect(sentinelProblem(pidFile('zombie', `${zombie}\n`), zombieParent.pid as number)).toBe(`the sentinel (pid ${zombie}) has exited and waits to be reaped`);
  });

  test('objects when the recorded process is alive but in another group: it holds nothing of this one', () => {
    const other = (leader.pid as number) + 1;

    expect(sentinelProblem(pidFile('elsewhere', `${leader.pid}\n`), other)).toBe(`the sentinel (pid ${leader.pid}) is in process group ${leader.pid}, not in ${other}`);
  });

  test('objects when ps cannot be run, or runs and prints no group and state: ownership that cannot be asked about is not established', () => {
    const garbled = path.join(suiteDir, 'garbled-ps-bin');
    fs.mkdirSync(garbled, { recursive: true });
    writeExecutable(path.join(garbled, 'ps'), '#!/bin/sh\necho "no listing here"\n'); // exits 0, and what it prints is not `<group> <state>`
    const ownPath = process.env.PATH;
    try {
      process.env.PATH = NO_SLEEP_DIR(); // no ps in it either
      expect(sentinelProblem(pidFile('no-ps', `${leader.pid}\n`), leader.pid as number)).toMatch(/^ps could not be run \(/);
      process.env.PATH = garbled;
      expect(sentinelProblem(pidFile('garbled-ps', `${leader.pid}\n`), leader.pid as number)).toBe("ps could not be run (it printed 'no listing here', not a group and a state)");
    } finally {
      process.env.PATH = ownPath;
    }
  });
});

/** What a caller can pass as `umask` or `fileSizeLimit` that is not an octal mask or a positive integer. Each is made from the path of a marker file that the command in it, if it ran, would create. */
type HostileValue = { slug: string; value: (marker: string) => unknown };
const HOSTILE_UMASKS: HostileValue[] = [
  { slug: 'a-command-after-a-semicolon', value: (marker) => `022; touch ${marker}` },
  { slug: 'a-space', value: () => '0 22' },
  { slug: 'a-trailing-space', value: () => '022 ' },
  { slug: 'a-newline-and-a-command', value: (marker) => `022\ntouch ${marker}` },
  { slug: 'a-backtick-command', value: (marker) => `\`touch ${marker}\`` },
  { slug: 'a-command-substitution', value: (marker) => `$(touch ${marker})` },
  { slug: 'a-negative-string', value: () => '-022' },
  { slug: 'a-negative-number', value: () => -22 },
  { slug: 'not-a-number', value: () => Number.NaN },
  { slug: 'a-number', value: () => 22 },
  { slug: 'a-digit-that-is-not-octal', value: () => '028' },
  { slug: 'more-than-four-digits', value: () => '00022' },
  { slug: 'an-empty-string', value: () => '' },
  { slug: 'null', value: () => null },
  { slug: 'an-object', value: () => ({}) },
];
const HOSTILE_FILE_SIZE_LIMITS: HostileValue[] = [
  { slug: 'a-command-after-a-semicolon', value: (marker) => `1; touch ${marker}` },
  { slug: 'a-command-after-and', value: (marker) => `1 && touch ${marker}` },
  { slug: 'a-newline-and-a-command', value: (marker) => `1\ntouch ${marker}` },
  { slug: 'a-backtick-command', value: (marker) => `\`touch ${marker}\`` },
  { slug: 'a-command-substitution', value: (marker) => `$(touch ${marker})` },
  { slug: 'a-numeric-string', value: () => '7' },
  { slug: 'zero', value: () => 0 },
  { slug: 'a-negative-number', value: () => -1 },
  { slug: 'not-a-number', value: () => Number.NaN },
  { slug: 'infinite', value: () => Number.POSITIVE_INFINITY },
  { slug: 'a-fraction', value: () => 1.5 },
  { slug: 'beyond-the-safe-integers', value: () => 2 ** 53 },
  { slug: 'null', value: () => null },
  { slug: 'an-object', value: () => ({}) },
];

/** `runNu` throws a RangeError that names the case and the option and shows the value, before any shell is started or anything is written, and no command in the value ran. */
function expectRefused(option: 'umask' | 'fileSizeLimit', { slug, value }: HostileValue): void {
  const caseName = `bad-${option}-${slug}`;
  const marker = path.join(suiteDir, `marker-${caseName}`);
  const given = value(marker);
  spawnSyncSpy.mockClear();

  let error: unknown;
  try {
    runNu(standIn('succeeds'), suiteDir, caseName, project({ [option]: given } as Partial<NuProject>), {});
  } catch (caught) {
    error = caught;
  }

  expect(error, 'the helper refused the value').toBeInstanceOf(RangeError);
  const { message } = error as RangeError;
  expect(message).toContain(`${option} of case "${caseName}"`);
  expect(message).toContain(`got ${inspect(given, { breakLength: Infinity })}`); // shown as JavaScript source on one line, as the helper's `show` does: by default `inspect` splits a long string that holds a newline over several lines
  expect(message).not.toContain('\n');
  expect(spawnSyncSpy, 'no shell was started').not.toHaveBeenCalled();
  expect(fs.existsSync(marker), 'a command in the value ran in the test runner').toBe(false);
  expect(fs.existsSync(path.join(suiteDir, `case-${caseName}`)), 'something was written before the refusal').toBe(false);
}

describe('umask and fileSizeLimit, which are pasted into the program of the wrapper', () => {
  test.each(HOSTILE_UMASKS)('a umask that is $slug is refused, and nothing it holds runs', (hostile) => {
    expectRefused('umask', hostile);
  });

  test.each(HOSTILE_FILE_SIZE_LIMITS)('a fileSizeLimit that is $slug is refused, and nothing it holds runs', (hostile) => {
    expectRefused('fileSizeLimit', hostile);
  });

  // 022, 000 and 002 and a limit of 1 are the values of the 11 test files that use the helper; the rest are other octal masks and limits.
  test.each(['022', '000', '002', '027', '0027', '0', '7'])('the umask %s is accepted and is the umask the nu runs under', (umask) => {
    const run = runNu(standIn('reports-limits'), suiteDir, `umask-${umask}`, project({ umask }), {});

    expect(run.output.split('\n')[0]).toBe(`umask: ${umask.padStart(4, '0')}`);
  });

  test.each([1, 7, 1024])('the fileSizeLimit %s is accepted and is the limit the nu runs under', (fileSizeLimit) => {
    const run = runNu(standIn('reports-limits'), suiteDir, `limit-${fileSizeLimit}`, project({ fileSizeLimit }), {});

    expect(run.output.split('\n')[1]).toBe(`ulimit: ${fileSizeLimit}`);
  });

  test('when they are not set the nu runs under the umask and file size limit of this process', () => {
    const here = execFileSync('/bin/sh', ['-c', 'echo "umask: $(umask)"; echo "ulimit: $(ulimit -f)"'], { encoding: 'utf-8' });

    expect(runNu(standIn('reports-limits'), suiteDir, 'limits-not-set', project(), {}).output).toBe(here);
  });
});

/**
 * What a caller can pass as `timeoutMs` that is not a positive integer, and how the message of the helper shows it. spawnSync
 * reads 0 as no timeout at all, and throws for the rest (a negative number, `NaN`, `Infinity`, a fraction, a string, `null`, an
 * object) only after the sandbox was written, with an error that does not name the case.
 */
const INVALID_TIMEOUTS = [
  { slug: 'zero', timeoutMs: 0, shown: '0' },
  { slug: 'negative', timeoutMs: -1, shown: '-1' },
  { slug: 'not-a-number', timeoutMs: Number.NaN, shown: 'NaN' },
  { slug: 'infinite', timeoutMs: Number.POSITIVE_INFINITY, shown: 'Infinity' },
  { slug: 'a-fraction', timeoutMs: 1.5, shown: '1.5' },
  { slug: 'a-numeric-string', timeoutMs: '5000', shown: "'5000'" },
  { slug: 'null', timeoutMs: null, shown: 'null' },
  { slug: 'an-object', timeoutMs: {}, shown: '{}' },
];

describe('the timeout of a run', () => {
  beforeEach(() => {
    spawnSyncSpy.mockClear();
  });

  test('is NU_RUN_TIMEOUT_MS unless the project sets timeoutMs; its kill is SIGKILL (a nu that ignores SIGTERM is still ended) and the nu leads a process group of its own; the rest of the call is as before', () => {
    runNu(standIn('succeeds'), suiteDir, 'default-timeout', project(), {});
    runNu(standIn('succeeds'), suiteDir, 'own-timeout', project({ timeoutMs: 4321 }), {});

    const options = spawnSyncSpy.mock.calls.map(([, , given]) => given);
    expect(options.map((given) => [given.timeout, given.killSignal, given.detached])).toEqual([
      [NU_RUN_TIMEOUT_MS, 'SIGKILL', true],
      [4321, 'SIGKILL', true],
    ]);
    expect(options[0]).toMatchObject({ cwd: sandboxRoot(suiteDir, 'default-timeout'), encoding: 'utf-8', input: '' });
  });

  test('the default is at least the 30 s test timeout of vitest.unit.config.ts (a shorter one could end a run its test would have passed; the slowest of 904 runs on a very busy machine took 14.3 s) and still bounded', () => {
    expect(NU_RUN_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(NU_RUN_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
  });

  test.each(INVALID_TIMEOUTS)('a timeoutMs that is $slug is refused with the helper\'s own RangeError, which names the case and shows the value, before anything is written', ({ slug, timeoutMs, shown }) => {
    const caseName = `bad-timeout-${slug}`;
    const refused = (): NuRun => runNu(standIn('succeeds'), suiteDir, caseName, project({ timeoutMs: timeoutMs as number }), {}); // a JS caller, or an `any`, can pass what the type forbids

    expect(refused).toThrow(RangeError);
    expect(refused).toThrow(`case "${caseName}"`); // not the ERR_OUT_OF_RANGE of spawnSync, which is a RangeError too
    expect(refused).toThrow(`timeoutMs`);
    expect(refused).toThrow(`positive integer, got ${shown}`);
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(suiteDir, `case-${caseName}`))).toBe(false);
  });
});
