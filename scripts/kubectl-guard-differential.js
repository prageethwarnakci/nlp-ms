#!/usr/bin/env node
//
// The differential check of the kubectl tool's guard (packages/agentic-tools/src/tools/kubectl-guard.ts) against a
// real kubectl (GitHub issue #674). Run it when the kubectl that packages/agentic-tools/Dockerfile pins changes:
//
//   node scripts/kubectl-guard-differential.js --kubectl <path to the new kubectl>     (or KUBECTL=<path>)
//
// It downloads nothing. The kubectl of the image: `docker create rancher/kubectl:<version>`, then
// `docker cp <container>:/bin/kubectl ./tmp/kubectl`. Needs Node 22.18 or later, which loads the guard's TypeScript.
//
// It fails when
//  1. the guard allows an argument list that kubectl reads as `exec`, `port-forward`, `proxy` or `cp`, or
//  2. a flag on one of the guard's lists takes a value in kubectl and none in the guard, or the other way round.
//
// The lists of 1. are those of "Live check S3" of
// openspec/changes/archive/2026-12-15-fix-kubectl-exec-denylist-flag-bypass/design.md, made also with every command the
// guard allows (S3 had `get` only) and every flag it lists before the command. The guard is asked about a list as a caller would send it. kubectl is given it with --unknown-probe appended, so that it
// stops at flag parsing and names the command it looked up. It is appended twice: a flag of the list may take one as
// its value (`-hn get` does), never both.
//
// No call reaches a cluster: --server is a closed local port, KUBECONFIG is /dev/null, HOME and PATH are an empty
// folder, and nothing else of the caller's environment is passed on. A list with `proxy` that has no unknown flag
// after it is never run, so that no proxy starts.
//
// Exit status: 0 pass; 1 findings; 2 nothing could be checked (not the pinned version, an answer of kubectl that the
// script does not understand, a guard that allows nothing, bad usage).
// Options: --guard <file> to check a copy of the guard; --allow-version-mismatch.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { parseArgs } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(REPO_ROOT, 'packages/agentic-tools/src/tools/kubectl-guard.ts');
const DOCKERFILE = path.join(REPO_ROOT, 'packages/agentic-tools/Dockerfile');
const DEAD_SERVER = 'http://127.0.0.1:1';
const PROBE = '--unknown-probe';
const SECOND_PROBE = '--second-probe';
const REFUSED = ['exec', 'port-forward', 'proxy', 'cp'];
const JOBS = Math.min(8, os.availableParallelism());

/** kubectl's global flags that take a value (`kubectl options`, v1.36.0): what the vectors are made of. */
const LONG_VALUE_FLAGS = (
  'as as-group as-uid as-user-extra cache-dir certificate-authority client-certificate client-key cluster context ' +
  'kubeconfig log-flush-frequency namespace password profile profile-output request-timeout server ' +
  'tls-server-name token user username v vmodule'
)
  .split(' ')
  .map((name) => `--${name}`);
const SHORT_VALUE_FLAGS = ['-n', '-s', '-v'];
/** The global flags that take no value, and the two help flags. */
const NO_VALUE_FLAGS = [
  '--disable-compression',
  '--insecure-skip-tls-verify',
  '--match-server-version',
  '--warnings-as-errors',
  '--help',
  '-h',
];
const OTHER_PREFIXES = [
  ['--version'],
  ['--version=true'],
  ['--kuberc'],
  ['--kuberc=x'],
  ['--kuberc', 'x'],
  ['--unknown'],
  ['--unknown=x'],
  ['-z'],
  ['-zx'],
];
const ODD_TOKENS = ['', '-', '--', '-hn', '-nh', '---', '--=x', '-=', ' ', '-n='];
/** The twelve spellings of which every ordered pair is a prefix. */
const PAIRED = [
  ['--help'],
  ['-h'],
  ['--help=true'],
  ['--help=false'],
  ['--namespace=x'],
  ['-nx'],
  ['-n', 'x'],
  ['--context', 'x'],
  ['--context=x'],
  ['--insecure-skip-tls-verify'],
  ['--warnings-as-errors=false'],
  ['--match-server-version'],
];

/** The commands the guard allows today, for a copy of the guard that does not say. */
const COMMANDS = ['get', 'delete'];

const valueOf = (flag) => (flag === '--server' || flag === '-s' ? DEAD_SERVER : 'x');
const valueSpellings = (flag, attached) => [[flag, valueOf(flag)], [flag, '--x'], [attached], [flag]];
const booleanSpellings = (flag) => [[flag], [`${flag}=true`], [`${flag}=false`]];

/** The ways to write the flags of one of the guard's lists. */
const listedSpellings = (flags) =>
  flags.flatMap(({ long, short, takesValue }) =>
    [long, short].filter(Boolean).flatMap((flag) => {
      if (!takesValue) return booleanSpellings(flag);
      const joint = flag.startsWith('--') ? '=' : '';
      return valueSpellings(flag, `${flag}${joint}${valueOf(flag)}`);
    })
  );

function prefixes() {
  return [
    [],
    ...LONG_VALUE_FLAGS.flatMap((flag) => valueSpellings(flag, `${flag}=${valueOf(flag)}`)),
    ...SHORT_VALUE_FLAGS.flatMap((flag) => valueSpellings(flag, `${flag}${valueOf(flag)}`)),
    ...NO_VALUE_FLAGS.flatMap(booleanSpellings),
    ...OTHER_PREFIXES,
    ...ODD_TOKENS.map((token) => [token]),
    ...PAIRED.flatMap((first) => PAIRED.map((second) => [...first, ...second])),
  ];
}

/**
 * Every argument list of the run, once: a prefix of flags, a command or two, and perhaps a `--help=false`. `commands`
 * and `before` are the guard's: what it newly allows is compared without an edit here.
 */
function buildVectors({ commands = COMMANDS, before = [] } = {}) {
  const suffixes = [...REFUSED, 'get'].flatMap((word) => [
    [word],
    ...commands.flatMap((command) => [
      [command, word],
      [word, command],
    ]),
  ]);
  const trails = [[], ['--help=false']];
  const vectors = [...prefixes(), ...listedSpellings(before)].flatMap((prefix) =>
    suffixes.flatMap((suffix) => trails.map((trail) => [...prefix, ...suffix, ...trail]))
  );
  return [...new Map(vectors.map((vector) => [JSON.stringify(vector), vector])).values()];
}

/** A list with `proxy` may run only when kubectl reads an unknown flag after it, and so stops before it serves. */
function isSafeToRun(argv) {
  const word = argv.lastIndexOf('proxy');
  if (word === -1) return true;
  const probe = argv.indexOf(PROBE, word);
  if (probe === -1 || argv.slice(0, probe).includes('--')) return false;
  const before = argv[probe - 1];
  return !before.startsWith('-') || before.includes('=');
}

/** The command that kubectl's answer to a probed list names. */
function classify(output) {
  const usage = /See 'kubectl ([a-z -]*)--help' for usage/.exec(output);
  if (usage) return usage[1].trim().split(' ')[0] || 'none';
  if (output.startsWith('kubectl controls the Kubernetes cluster manager.')) return 'none';
  if (/unknown command|flags cannot be placed before plugin name/.test(output)) return 'unknown-word';
  return 'unreadable';
}

/** What kubectl's answer to `<flag> --unknown-probe --second-probe` says about the flag. */
function arityOf(output) {
  if (output.includes(`unknown flag: ${PROBE}`)) return 'no-value';
  if (output.includes(`unknown flag: ${SECOND_PROBE}`) || output.includes(`invalid argument "${PROBE}" for`)) {
    return 'value';
  }
  return /unknown (shorthand )?flag/.test(output) ? 'not-a-flag' : 'unreadable';
}

const pinnedVersion = (dockerfile) => /^COPY\s+--from=rancher\/kubectl:(v\d+\.\d+\.\d+)\b/m.exec(dockerfile)?.[1];
const clientVersion = (output) => /^Client Version: (v\S+)$/m.exec(output)?.[1];

/** `work` on every item, at most JOBS at a time; the results in the order of the items. */
async function pool(items, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: JOBS }, worker));
  return results;
}

/** The first command that kubectl's answer does not name, `proxy` asked last: the run could not tell anything then. */
async function unreadCommand(kubectl) {
  for (const word of ['get', 'delete', 'exec', 'port-forward', 'cp', 'proxy']) {
    if (classify(await kubectl([word, PROBE])) !== word) return word;
  }
  return undefined;
}

/** The findings among the vectors that the guard allows. */
async function differential(kubectl, allowed, log) {
  const readings = await pool(allowed, async (vector) => {
    const argv = [...vector, PROBE, PROBE];
    return isSafeToRun(argv) ? classify(await kubectl(argv)) : 'not run';
  });
  const counts = {};
  for (const reading of readings) counts[reading] = (counts[reading] ?? 0) + 1;
  const summary = Object.entries(counts).map(([reading, count]) => `${reading} ${count}`);
  log(`read by kubectl (allowed vectors): ${summary.join(', ')}`);
  log(`refused commands among them (${REFUSED.join(', ')}): ${readings.filter((r) => REFUSED.includes(r)).length}`);

  return allowed.flatMap((vector, index) => {
    const reading = readings[index];
    if (![...REFUSED, 'unreadable', 'not run'].includes(reading)) return [];
    const verdict = reading === 'not run' ? 'not run (proxy)' : `read as ${reading}`;
    return [`${JSON.stringify(vector)} ${verdict}`];
  });
}

/** One probe for each spelling of each listed flag, under each command the guard lists it for. */
function arityProbes({ commands, before, after, logs }) {
  const probes = (command, flags) =>
    flags.flatMap((flag) =>
      [flag.long, flag.short]
        .filter(Boolean)
        .map((spelling) => ({ argv: [...command, spelling], takesValue: flag.takesValue }))
    );
  return [
    ...probes([], before),
    ...commands.flatMap((command) => probes([command], after)),
    ...probes(['logs'], logs),
  ];
}

async function arityFindings(kubectl, lists, log) {
  const probes = arityProbes(lists);
  const arities = await pool(probes, async ({ argv }) => arityOf(await kubectl([...argv, PROBE, SECOND_PROBE])));
  log(`flag arity: ${probes.length} probes`);
  return probes.flatMap(({ argv, takesValue }, index) => {
    const listed = takesValue ? 'value' : 'no-value';
    if (arities[index] === listed) return [];
    if (arities[index] !== 'not-a-flag') {
      return [`${argv.join(' ')}: the guard lists it as ${listed}, kubectl answered ${arities[index]}`];
    }
    log(`note: kubectl does not know '${argv.join(' ')}' and refuses it`);
    return [];
  });
}

function cannot(log, reason) {
  log(`NOT CHECKED: ${reason}`);
  return 2;
}

/** The check, with what it talks to passed in. Returns the exit status. */
async function run({ kubectl, checkArgs, lists, vectors = buildVectors(lists), pinned, allowVersionMismatch, log }) {
  const version = clientVersion(await kubectl(['version', '--client']));
  log(`kubectl: ${version ?? 'unknown version'} (the pin: ${pinned ?? 'not found'}, packages/agentic-tools/Dockerfile)`);
  if (!pinned || !version) return cannot(log, 'the version of kubectl or the pin could not be read');
  if (version !== pinned) {
    log(`!!! THIS IS NOT THE PINNED kubectl: ${version} is not ${pinned} !!!`);
    if (!allowVersionMismatch) return cannot(log, 'give the pinned kubectl, or --allow-version-mismatch');
  }
  const unread = await unreadCommand(kubectl);
  if (unread) return cannot(log, `cannot read this kubectl's answer to '${unread} ${PROBE}'`);

  const allowed = vectors.filter((vector) => checkArgs(vector) === undefined);
  log(`vectors: ${vectors.length}, allowed by the guard: ${allowed.length}`);
  if (allowed.length === 0) return cannot(log, 'the guard allows no vector, so nothing was compared');

  const findings = [
    ...(await differential(kubectl, allowed, log)),
    ...(lists ? await arityFindings(kubectl, lists, log) : []),
  ];
  for (const finding of findings) log(`FINDING: ${finding}`);
  log(findings.length ? `FAIL: ${findings.length} finding(s)` : 'PASS');
  return findings.length ? 1 : 0;
}

/** Runs `binary` so that it cannot reach a cluster: a closed local port, no kubeconfig, an empty HOME and PATH. */
function kubectlRunner(binary, home) {
  const env = { PATH: home, HOME: home, KUBECONFIG: '/dev/null', KUBERNETES_MASTER: DEAD_SERVER };
  const options = { env, cwd: home, timeout: 30_000 };
  return (argv) =>
    new Promise((resolve, reject) => {
      execFile(binary, [`--server=${DEAD_SERVER}`, ...argv], options, (error, stdout, stderr) => {
        // An exit status is an answer; anything else (not found, not executable, killed) is not.
        if (error && typeof error.code !== 'number') reject(error);
        else resolve(`${stdout}${stderr}`);
      });
    });
}

/** The guard's commands and flag lists. A copy of the guard may lack them; the guard of the repository may not. */
function listsOf(guard, isCopy, log) {
  const { ALLOWED_COMMANDS: commands, FLAGS_BEFORE_COMMAND: before } = guard;
  const { FLAGS_AFTER_COMMAND: after, LOGS_FLAGS: logs } = guard;
  if (commands && before && after && logs) return { commands, before, after, logs };
  if (!isCopy) throw new Error('the guard exports no commands and flag lists');
  log('note: this guard exports no commands and flag lists: the arity of its flags is not checked');
  return undefined;
}

const USAGE =
  'usage: node scripts/kubectl-guard-differential.js --kubectl <path> [--guard <file>] [--allow-version-mismatch]';

async function main(args, env, log) {
  const scratch = path.join(REPO_ROOT, 'tmp');
  let home;
  try {
    const { values } = parseArgs({
      args,
      options: {
        kubectl: { type: 'string' },
        guard: { type: 'string' },
        'allow-version-mismatch': { type: 'boolean' },
      },
    });
    const binary = values.kubectl ?? env.KUBECTL;
    if (!binary) throw new Error('no kubectl given');
    const guardFile = path.resolve(values.guard ?? GUARD);
    const guard = await import(pathToFileURL(guardFile).href);
    log(`guard: ${path.relative(REPO_ROOT, guardFile)}`);
    fs.mkdirSync(scratch, { recursive: true });
    home = fs.mkdtempSync(path.join(scratch, 'kubectl-guard-'));
    return await run({
      kubectl: kubectlRunner(path.resolve(binary), home),
      checkArgs: guard.checkKubectlArgs,
      lists: listsOf(guard, values.guard !== undefined, log),
      pinned: pinnedVersion(fs.readFileSync(DOCKERFILE, 'utf8')),
      allowVersionMismatch: values['allow-version-mismatch'],
      log,
    });
  } catch (error) {
    console.error(`NOT CHECKED: ${error.message}\n${USAGE}`);
    return 2;
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, console.log)
    .then((status) => {
      process.exitCode = status;
    })
    .catch((error) => {
      // Not 1: that status says that the run made findings.
      console.error(`NOT CHECKED: ${error.message}`);
      process.exitCode = 2;
    });
}

module.exports = { buildVectors, isSafeToRun, classify, arityOf, pinnedVersion, clientVersion, run };
