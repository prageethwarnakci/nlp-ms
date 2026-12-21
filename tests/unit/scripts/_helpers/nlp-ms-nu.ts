/**
 * Runs the real nushell scripts under scripts/ in nushell with stub `kubectl` and `helm` first on PATH, for the tests
 * that check what they give the cluster: `applyNlpMs` runs scripts/nlp-ms.nu (`main apply nlp-ms`, what `./nlp.nu setup`
 * runs) for nlp-ms-nu-embeddings.test.ts (GitHub issue #329) and nlp-ms-nu-secrets.test.ts (GitHub issue #500); `runNu`
 * runs any script for the rest, such as crossplane-nu-aws-creds.test.ts (GitHub issue #501).
 *
 * The scripts are copied byte for byte into a sandbox project root next to an entry script that sources them (for
 * nlp-ms.nu, just it and scripts/common.nu, as nlp.nu does). The child process gets an explicit, minimal env, never this
 * process's: every key a test passes is a made-up fixture.
 *
 * A run is bounded: `runNu` is one synchronous call, which vitest's own per-test timeout cannot interrupt, so a `nu` that
 * never finished would block the worker, and with it the whole unit run, for ever (GitHub issue #591). After `timeoutMs` (by
 * default `NU_RUN_TIMEOUT_MS`) the `nu` and every process it started are killed, and the run comes back as a result that says so.
 * The kill is a signal to the process group of the `nu`, and it is sent only to a group that a sentinel process is shown to hold
 * (`sentinelProblem`, before every signal): without that proof nothing is signalled, a line on stderr says so, and the run still
 * returns the result of its `nu`. `umask` and `fileSizeLimit`, which end up in the shell program that starts the `nu`, are checked
 * before anything is written or started: a value that is not an octal mask or a positive integer is refused.
 *
 * nushell comes from devbox (devbox.json). `findNu` looks on PATH, then in this checkout's devbox profile.
 */

import { execFileSync, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { inspect } from 'util';
import { readStubCalls } from '../../ci/_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../../..');
/** The two `source` lines of nlp.nu that `main apply nlp-ms` needs, and its empty `main`. */
const ENTRY = 'source scripts/common.nu\nsource scripts/nlp-ms.nu\n\ndef main [] {}\n';

/**
 * How long one `runNu` run may take before it is killed, unless its project sets `timeoutMs`. Measured on macOS (15 CPUs,
 * nushell 0.112.2) over the 11 test files that reach `runNu`: 678 runs, at a load average of 7 to 8, took 0.8 s at the median
 * and 4.4 s at the most; 904 runs with two such passes at once, at a load average that reached 129, took 1.3 s at the median
 * and 14.3 s at the most. A minute is more than 13 times the first maximum and more than 4 times the second. vitest's own
 * `testTimeout` is 30 s (vitest.unit.config.ts) and none of those files raises it, so a run of more than 30 s fails its
 * test anyway: the default is twice that.
 */
export const NU_RUN_TIMEOUT_MS = 60_000;

/** The absolute path of an executable `nu`: the first on this process's PATH, else this checkout's devbox profile. */
export function findNu(): string | undefined {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), path.join(REPO_ROOT, '.devbox/nix/profile/default/bin')];
  for (const dir of dirs) {
    const candidate = path.join(dir, 'nu');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** What one `runNu` run did. */
export interface NuRun {
  /** The exit status; null when the nu was killed: by a signal, or at its timeout. */
  status: number | null;
  /**
   * Everything the script wrote, stdout then stderr. A run that timed out starts with one line that says so (see `runNu`),
   * followed by what it had written until it was killed.
   */
  output: string;
  /** Every stub kubectl and helm call, each as [tool, ...arguments]. */
  calls: string[][];
  /** The file `runNu` was asked to read back from the project root, or '' when there is none. */
  written: string;
}

/** What one run of `main apply nlp-ms` did. */
export interface Apply extends Omit<NuRun, 'written'> {
  /** The .env file the script's dotenv-set calls wrote in the project root, or '' when there is none. */
  dotenv: string;
}

/** What `runNu` runs: the scripts (names under scripts/) copied into the sandbox, the entry script, and its nu arguments. */
export interface NuProject {
  scripts: string[];
  /** Written as `<entryName>`; `nu` is run on it. */
  entryName: string;
  entry: string;
  nuArgs?: string[];
  /** The file in the project root to read back into `written`. */
  readBack?: string;
  /** Files (name in the project root to content) to write before the run, e.g. an existing .env. Each is world-readable (mode 0644), whatever this process's umask is. */
  files?: Record<string, string>;
  /**
   * The umask (such as '022') the script runs under, for a test of the mode of the files it creates: a string of one to four
   * octal digits. Anything else makes `runNu` throw a RangeError before it writes or starts anything (only `undefined` means
   * not set: `''`, `null`, a number such as 22 and a string such as '022 ' are refused). The value is written into the text of
   * the `/bin/sh` program that starts the nu, so a value that could hold a command (`'022; <command>'`) would run it.
   */
  umask?: string;
  /**
   * The `ulimit -f` value (the shell's block unit: 512 bytes under a POSIX sh, 1024 under macOS's) the script runs
   * under, so a write of more than that fails with "File too large" (SIGXFSZ is ignored, so nu gets the error rather than
   * being killed) deterministically: a test of what a failing write leaves behind. A positive safe integer: anything else
   * (0, a string such as '7', `null`, `NaN`, a fraction) makes `runNu` throw a RangeError before it writes or starts anything,
   * for the same reason as `umask` (only `undefined` means not set).
   */
  fileSizeLimit?: number;
  /**
   * How long the run may take, in milliseconds, before it is killed: a positive integer, `NU_RUN_TIMEOUT_MS` when not set.
   * Anything else makes `runNu` throw a RangeError before it writes anything: 0, since spawnSync reads it as no timeout at
   * all, the very thing this bounds, and a negative number, `NaN`, `Infinity`, a fraction or a value that is not a number
   * (`null`, a string: a JS caller can pass them), for which spawnSync throws an error that does not name the case.
   */
  timeoutMs?: number;
}

/** The sandbox project root `runNu` makes for case `caseName`. */
export function sandboxRoot(suiteDir: string, caseName: string): string {
  return path.join(suiteDir, `case-${caseName}`, 'project');
}

/** A file a script left in the sandbox project root of case `caseName`: its content and octal mode (such as '600'), or undefined when there is none. */
export function sandboxFile(suiteDir: string, caseName: string, file: string): { content: string; mode: string } | undefined {
  const full = path.join(sandboxRoot(suiteDir, caseName), file);
  return fs.existsSync(full) ? { content: fs.readFileSync(full, 'utf-8'), mode: (fs.statSync(full).mode & 0o777).toString(8) } : undefined;
}

/**
 * What `./nlp.nu <nuArgs>` runs: the repository's own nlp.nu, byte for byte, so the order in which it sources the scripts
 * is the real one, and every script under scripts/. `prelude` goes in front of it: a `def` there shadows a builtin (`sleep`,
 * `input`) for the scripts nlp.nu sources. Runs under umask 022, the usual default, under which a plain `save` makes a
 * world-readable file.
 */
export function nlpNuProject(nuArgs: string[], extra: Partial<NuProject> = {}, prelude = ''): NuProject {
  const scripts = fs.readdirSync(path.join(REPO_ROOT, 'scripts')).filter((name) => name.endsWith('.nu'));
  return { scripts, entryName: 'nlp.nu', entry: prelude + fs.readFileSync(path.join(REPO_ROOT, 'nlp.nu'), 'utf-8'), nuArgs, umask: '022', ...extra };
}

/**
 * A prelude (see `nlpNuProject`) that shadows nushell's `input`, which needs a terminal, with a command that answers each
 * prompt without one: the answer of the first entry of `answers` whose key is part of the prompt's text, else "". Keys are
 * matched in order, so name the more specific one first (`Secret` before `Access Key`). Neither a key nor an answer may
 * hold a single quote.
 */
export function answerPrompts(answers: Record<string, string>): string {
  const body = Object.entries(answers).reduceRight((rest, [part, answer]) => `if ($p | str contains '${part}') { '${answer}' } else { ${rest} }`, '""');
  return `def input [prompt?: string, --suppress-output] { let p = ($prompt | default ""); ${body} }\n`;
}

/**
 * How many seconds past the timeout of its run the sentinel of a run (see `runNu`) lives. It must not end before the signal to
 * the group, which follows the end of `spawnSync` by the check that the sentinel holds the group (one `ps` call: 6 ms at the
 * median of 100 calls on macOS) and the statements after it, even if this process is stalled for a while; and a run whose
 * process died before that signal leaves nothing running for long.
 */
const SENTINEL_MARGIN_S = 60;

/**
 * The directories, as a PATH, in which the wrapper of a run looks up the sentinel's `sleep`: the system's (`/usr/bin`, `/bin`)
 * first, then the absolute directories of `ownPath`, this process's own PATH unless given, so that a machine whose `sleep` is
 * elsewhere (such as NixOS) still gets a sentinel. Empty entries and relative ones are left out: a relative
 * one would be read against the project root the run starts in, not against this process's working directory. It is not the
 * PATH of the run, and the stub directory of the run is never in it: a stub called `sleep` is not a sentinel. Read when a run
 * starts, not when this file is loaded.
 */
export function sentinelSearchPath(ownPath = process.env.PATH): string {
  const own = (ownPath ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  return ['/usr/bin', '/bin', ...own].join(path.delimiter);
}

/**
 * The line of the wrapper script that starts the sentinel of a run killed after `timeoutMs`: a `sleep`, looked up in the
 * directories of the first argument of the wrapper (`$1`, see `sentinelSearchPath`; the PATH of a run holds the stubs first),
 * with /dev/null for stdin, stdout and stderr: `spawnSync` waits for every pipe it gave the run to close, so a sentinel that
 * held one would keep every run waiting until its timeout. `sleep` is called by its name, so that its command line is
 * `sleep <seconds>`. The next line of the script records the pid of the sentinel (`$!`) in the file of the second argument.
 */
function sentinelCommand(timeoutMs: number): string {
  return `(PATH="$1"; exec sleep ${Math.ceil(timeoutMs / 1000) + SENTINEL_MARGIN_S}) </dev/null >/dev/null 2>&1 &`;
}

/** `value` as JavaScript source, on one line: `inspect` splits a long string that holds a newline over several lines unless it is given an unlimited `breakLength`. */
function show(value: unknown): string {
  return inspect(value, { breakLength: Infinity });
}

/** The text of an error or of a message on one line (a run of whitespace, a newline included, becomes one space), for a message that must not break its line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** What `execFileSync` throws when the program it ran did not exit with 0, or could not be run: the error, with the fields of the result of `spawnSync`. */
interface PsFailure extends Error {
  status?: number | null;
  stdout?: string;
  stderr?: string;
}

/**
 * Why the process group of a run, whose leader had the pid `pgid`, may not be signalled; `undefined` when it may, in one line
 * otherwise. It may when the file of the wrapper (`pidFile`) names a sentinel, that is a live process (a zombie is not live:
 * it keeps its group id and holds nothing) that is in the group `pgid`, which `ps` says. Only then does something hold the id
 * of the group, so that no other group can have it (see `runNu`). Checked in this order:
 *
 * - the file holds the pid of the sentinel: a decimal integer greater than 1, then at most one newline (what `echo $!` writes);
 *   no file, an unreadable one or any other content is not a recorded pid (0 and 1 are the pids that kill(-0) and kill(-1) turn
 *   into this process's own group and every process it may signal);
 * - `ps` can say what the process is: it can be run (it is looked up through PATH, as the OS's own program, and asked for the
 *   one process), and its answer is a group and a state;
 * - that process exists (`ps` exits 1 and prints nothing, not even to stderr, for a pid that no process has: seen on macOS, not
 *   run on Linux), has not ended and is waiting to be reaped (state `Z`), and is in the group `pgid`.
 *
 * It sends no signal.
 */
export function sentinelProblem(pidFile: string, pgid: number): string | undefined {
  let recorded: string;
  try {
    recorded = fs.readFileSync(pidFile, 'utf-8');
  } catch (error) {
    return `the wrapper recorded no usable sentinel pid (${oneLine(error instanceof Error ? error.message : String(error))})`;
  }
  const pid = /^(\d+)\n?$/.test(recorded) ? Number(recorded) : Number.NaN;
  if (!Number.isSafeInteger(pid) || pid <= 1) return `the wrapper recorded no usable sentinel pid (${show(recorded.trim().slice(0, 40))})`;

  let listing: string;
  try {
    listing = execFileSync('ps', ['-o', 'pgid=,stat=', '-p', String(pid)], { // NOSONAR S4036: ps is found through PATH by contract (part of the OS); there is no shell and no untrusted input
      encoding: 'utf-8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'], // stderr is piped too, so that a complaint of ps is read here and not printed
    });
  } catch (error) {
    const failure = error as PsFailure;
    // No process with that pid: ps exits 1 and prints nothing (not even to stderr: a ps that complains is a ps that could not do it).
    if (failure.status === 1 && !failure.stdout?.trim() && !failure.stderr?.trim()) return `the sentinel (pid ${pid}) is not running`;
    return `ps could not be run (${oneLine(failure.message)})`;
  }
  const state = /^(\d+)\s+(\S+)$/.exec(listing.trim());
  if (!state) return `ps could not be run (it printed ${show(listing.trim().slice(0, 40))}, not a group and a state)`;
  const [, group, stat] = state;
  if (stat.startsWith('Z')) return `the sentinel (pid ${pid}) has exited and waits to be reaped`;
  if (Number(group) !== pgid) return `the sentinel (pid ${pid}) is in process group ${Number(group)}, not in ${pgid}`;
  return undefined;
}

/**
 * SIGKILL to every process of the process group that `pid` led. Call it only after `sentinelProblem` has shown that a live
 * process of the group, the sentinel of `runNu`, holds it: the id of a group that has no process left can be given to another
 * group, and the signal would hit that one (kill(-0) would signal this process's own group, kill(-1) every process it may
 * signal). A group that is already gone (ESRCH) is fine; any other error is rethrown.
 */
function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 1) return; // kill(-0) would signal this process's own group, kill(-1) every process it may signal
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/**
 * The one line a run that timed out starts its output with: the case and the time, and nothing of the environment of the run.
 * It says that everything was killed, or, when `warned` (a warning says the process group was not signalled, see
 * `unsignalledWarning`), that the group was not signalled and what the nu had started may still be running.
 */
function timeoutMessage(caseName: string, timeoutMs: number, warned: boolean): string {
  const ending = warned
    ? 'its process group was not signalled (see the warning), so what the nu had started may still be running.'
    : 'the nu and every process it had started were killed.';
  return `runNu: case "${caseName}" timed out after ${timeoutMs} ms: ${ending}`;
}

/** The one line on stderr for a run whose process group was not signalled, because `problem` (see `sentinelProblem`) says nothing holds its id. */
function unsignalledWarning(caseName: string, problem: string): string {
  return `runNu: case "${caseName}": its process group was not signalled: ${problem}. A process the nu started may still be running.`;
}

/**
 * Run a script in nushell in a fresh sandbox project under `suiteDir/case-<caseName>`, with the stub tools in
 * `suiteDir/stubs` first on PATH and exactly `env` (plus PATH, HOME, LC_ALL and STUB_CALLS) in its environment. Nothing
 * is on stdin, so a script that reads a missing value fails instead of hanging.
 *
 * A run that is not over after `project.timeoutMs` (`NU_RUN_TIMEOUT_MS` when not set) is killed, with every process it
 * started: the nu leads a process group of its own (`detached`), and after the timeout the whole group gets SIGKILL, since
 * killing only the nu would leave the stub tools it started running. Such a run returns a null `status` (also when the nu
 * itself had exited and a process it left behind held its output open) and an `output` that starts with one line that says
 * it timed out, names `caseName` and gives the time, then holds what the run had written. The same line goes to stderr,
 * where vitest shows it next to the failing test: a caller that only checks `status` never prints `output`. A `timeoutMs`,
 * `umask` or `fileSizeLimit` that `NuProject` does not allow throws a RangeError, before anything is written or started.
 *
 * The group is signalled after every run, not only after a timeout, and only when a process of it that holds its id is shown
 * to be alive. `spawnSync` has killed and reaped the nu, the leader, by the time it returns, so the group of a nu without
 * children is empty, and the id of an empty group can be handed out again (POSIX, "Process ID Reuse": a process ID is not
 * reused while a process group with that ID exists, so the ID of a group with no process left is free again): the signal
 * would hit another group. Measured on macOS (Darwin 27.2,
 * a loop of forks): after the leader of an otherwise empty group was killed and reaped, a fork was given its pid after
 * 96,367 forks, one wrap of the pid space; with a `sleep` left in the group, none of 250,000 forks, three wraps, was. So
 * the wrapper script starts such a `sleep`, the sentinel (`sentinelCommand`), in the group before it `exec`s the nu, which
 * keeps its pid and so the group id. While the sentinel lives the group exists and its id belongs to no other group, so a
 * signal sent while it lives reaches only this run's processes: the sentinel, what the nu left behind (also after a nu
 * that exited normally), and, after a timeout, what the nu had started. The sentinel lives the timeout plus
 * `SENTINEL_MARGIN_S`, so it ends by itself should this process die before the signal.
 *
 * That the sentinel is there is checked, not assumed: after the run and before the signal, `sentinelProblem` asks `ps`
 * whether the pid the wrapper recorded (the file `sentinel-pid` in the folder of the case, next to `calls`, not in the project
 * root where the nu runs) is a live process, not a zombie, of the group of the run. The wrapper gets the nu, the directories
 * in which it looks up the sentinel's `sleep` (`sentinelSearchPath`: the system's, then those of this process's own PATH, so a
 * machine whose `sleep` is elsewhere, such as NixOS, still gets a sentinel; never the directory of the stub tools), the file
 * for the pid and the arguments of the nu as arguments of its script: none of them is written into its text, only `timeoutMs`,
 * `umask` and `fileSizeLimit`, which are checked first. Without that proof (no `sleep` where it looked, or one that ends at
 * once, or a process of the run that killed the sentinel; the file then names a process that is gone, a zombie or in another
 * group, or holds no pid; or `ps` cannot be run) no signal is sent, as the id of a group with no process left may be another
 * group's. The run goes on all the same: it returns the result of its nu, one line on stderr says that its process group was
 * not signalled, why, and that what the nu started may still be running, and the first line of the `output` of a run that
 * timed out says that the group was not signalled instead of saying that everything was killed. On a machine with no `sleep`
 * at all every run warns, and every run still ends at its timeout: that bound does not depend on the sentinel.
 *
 * What the check cannot cover: it and the signal are two steps, so a sentinel that ends between the `ps` and the `kill` (a
 * process of the run that kills it at that moment, or a stall of this process for longer than the margin) would still leave
 * the group empty at the signal; the id of a group with no process left is then at risk again, as it was before, and only a
 * full wrap of the pid space makes that matter. The interval runs from the moment `ps` reads the process table to the
 * `kill`: it includes the return of the `ps` program and any scheduling delay of this process, and it was not measured. The
 * `sleep` of the sentinel outlives the run by `SENTINEL_MARGIN_S`.
 *
 * Every run goes through that wrapper (`/bin/sh`); before, only the runs with a `umask` or `fileSizeLimit` did, and the
 * others ran the nu directly. The nu is `exec`ed, so its pid, arguments, parent, working directory and pipes are the same; measured with
 * a real nu 0.112.2, `$env.PWD` (also for a working directory reached through a symlink) and the 6 `tput` calls below
 * were the same with and without the wrapper. Its environment gains the shell's own `PWD`, and, where bash is the `sh`
 * (macOS), `SHLVL=0`; dash adds nothing more. A process the nu left behind that holds neither of the output pipes is now
 * killed at the end of the run (when the sentinel holds the group), where it outlived the run. On macOS a real nu started
 * through `/bin/sh` took 0.33 s longer to start than one started directly (`print 1`, 30 interleaved pairs: 86 ms direct, 420
 * ms through `runNu`; an earlier measurement found as much through the wrapper without a sentinel, so it is the shell's; the
 * cause is not found; about 0.16 s through bash, dash or perl, about 10 ms through `env`). The check that the sentinel holds
 * the group adds one `ps` call to a run, 6 ms at the median of 100 calls. The 189 of the 226 runs of the 11 test files that use
 * `runNu` that have a `umask` or `fileSizeLimit` paid the shell's cost already; the other 37 pay it now. Not measured on Linux.
 *
 * Two side effects of `detached`, measured on macOS with Node 26.15 and nushell 0.112.2. The nu is the leader of a new
 * session, so it has no controlling terminal: a table piped to an external command made 6 `tput` calls without one and none
 * with one, so a run started from a terminal now takes the path of a run started without one (the path on which the nu of
 * GitHub issue #591 was waiting for the output of a `tput`). And a Ctrl-C at the terminal no longer reaches the nu: a
 * child started this way outlived a Ctrl-C sent through a pty, so a run interrupted while its nu is stuck leaves that nu
 * running (its sentinel ends by itself).
 */
export function runNu(nu: string, suiteDir: string, caseName: string, project: NuProject, env: Record<string, string>): NuRun {
  const { umask, fileSizeLimit } = project;
  const timeoutMs = project.timeoutMs === undefined ? NU_RUN_TIMEOUT_MS : project.timeoutMs; // `null` is a value, so it is refused, not read as "not set"
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    // Refused before anything is written, with a message that names the case: spawnSync reads a timeout of 0 as no timeout at
    // all, the very thing this bounds, and throws for what is not an integer only after the sandbox was written, naming nothing.
    throw new RangeError(`runNu: timeoutMs of case "${caseName}" (in milliseconds) must be a positive integer, got ${show(timeoutMs)}`);
  }
  // `umask` and `fileSizeLimit` are written into the text of the wrapper's script below, so a value that could hold a command is
  // refused here, before anything is written or started. Only `undefined` is "not set". The `typeof` comes first: the pattern
  // alone would read the number 22, or the array ['022'], as the string it converts to.
  if (umask !== undefined && !(typeof umask === 'string' && /^[0-7]{1,4}$/.test(umask))) {
    throw new RangeError(`runNu: umask of case "${caseName}" must be one to four octal digits, such as '022', got ${show(umask)}`);
  }
  if (fileSizeLimit !== undefined && !(Number.isSafeInteger(fileSizeLimit) && fileSizeLimit > 0)) {
    throw new RangeError(`runNu: fileSizeLimit of case "${caseName}" must be a positive integer, got ${show(fileSizeLimit)}`);
  }
  const root = sandboxRoot(suiteDir, caseName);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  for (const name of project.scripts) fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(root, 'scripts', name));
  fs.writeFileSync(path.join(root, project.entryName), project.entry);
  for (const [name, content] of Object.entries(project.files ?? {})) {
    fs.writeFileSync(path.join(root, name), content);
    fs.chmodSync(path.join(root, name), 0o644); // NOSONAR: a test fixture (fake values, in the git-ignored tmp/ sandbox) that must be world-readable whatever this process's umask is
  }
  const callsFile = path.join(root, '..', 'calls');
  const pidFile = path.join(path.dirname(root), 'sentinel-pid'); // next to `calls`, never in the project root, where the nu runs and the tests list what a script left

  const nuArgs = ['--no-config-file', project.entryName, ...(project.nuArgs ?? [])];
  const limits = [...(umask === undefined ? [] : [`umask ${umask}`]), ...(fileSizeLimit === undefined ? [] : [`trap '' XFSZ; ulimit -f ${fileSizeLimit}`])]; // the values checked above
  // The arguments of the script: $0 the nu, $1 the directories in which the sentinel's `sleep` is looked up, $2 the file that gets
  // its pid, then the arguments of the nu. The sentinel first, so that the limits do not apply to it, and its pid recorded before
  // the two arguments that are not the nu's are shifted away; the nu last, `exec`ed (so it keeps the pid, and with it the group id).
  const script = [sentinelCommand(timeoutMs), 'echo $! > "$2"', 'shift 2', ...limits, 'exec "$0" "$@"'].join('\n');
  // `detached` is not among @types/node's options of spawnSync, which nevertheless honours it: the child becomes the leader
  // of a new process group (its pid is the group's id, also through the `exec` of the sh wrapper) and of a new session.
  // Without it the child stays in this process's own group: the kill at the timeout reaches only the child, never what it
  // started, and no group kill is possible. The side effects of this are described at `runNu`.
  const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
    cwd: root,
    encoding: 'utf-8',
    input: '',
    timeout: timeoutMs,
    killSignal: 'SIGKILL', // not the default SIGTERM: a nu that ignores it would stall spawnSync after the timeout
    detached: true,
    env: {
      PATH: [path.join(suiteDir, 'stubs'), path.dirname(nu), '/usr/bin', '/bin'].join(path.delimiter),
      HOME: path.dirname(root),
      LC_ALL: 'C',
      STUB_CALLS: callsFile,
      ...env,
    },
  };
  const result = spawnSync('/bin/sh', ['-c', script, nu, sentinelSearchPath(), pidFile, ...nuArgs], options);
  // The nu is reaped; the sentinel is not, when it holds the group, and then the group still exists and is this run's, so the
  // signal reaches nothing else. When nothing is shown to hold it there is no signal. A spawn that gave no usable pid (0, 1 or
  // none) has no group: it is neither checked nor signalled (`killProcessGroup` ignores it), and there is nothing to warn about.
  const { pid } = result;
  const problem = pid > 1 ? sentinelProblem(pidFile, pid) : undefined;
  if (problem === undefined) killProcessGroup(pid);
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  let output = `${result.stdout}${result.stderr}`;
  if (timedOut) {
    const message = timeoutMessage(caseName, timeoutMs, problem !== undefined);
    console.error(message);
    output = `${message}\n${output}`;
  }
  if (problem !== undefined) console.error(unsignalledWarning(caseName, problem)); // after the line of a timeout, which refers to it
  const writtenFile = path.join(root, project.readBack ?? '');
  return {
    status: timedOut ? null : result.status,
    output,
    calls: readStubCalls(callsFile),
    written: project.readBack && fs.existsSync(writtenFile) ? fs.readFileSync(writtenFile, 'utf-8') : '',
  };
}

/**
 * Run `nu nlp.nu apply nlp-ms [...args]` (see `runNu`) with the project root of scripts/nlp-ms.nu and scripts/common.nu.
 */
export function applyNlpMs(nu: string, suiteDir: string, caseName: string, env: Record<string, string>, args: string[] = []): Apply {
  const { written, ...run } = runNu(nu, suiteDir, caseName, { scripts: ['nlp-ms.nu', 'common.nu'], entryName: 'nlp.nu', entry: ENTRY, nuArgs: ['apply', 'nlp-ms', ...args], readBack: '.env' }, env);
  // miette wraps an error's message, continuing it on lines that start with "  | ".
  return { ...run, output: run.output.replace(/\n {2}\| /g, ' '), dotenv: written };
}
