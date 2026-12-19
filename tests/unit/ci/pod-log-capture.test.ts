/**
 * Unit Test: capture_nlp_ms_pod_log (tests/integration/infrastructure/run-integration-tests.sh)
 *
 * OpenSpec change capture-failing-request-server-log (spec ci-failure-diagnostics, design D2/D4/D5).
 * The runner calls capture_nlp_ms_pod_log once from Step 3b when a test run failed. It writes the
 * nlp-ms pod log the cluster still retains, a metadata record and the capture's own diagnostics into
 * a private staging directory, screens each file for CI credential values, then publishes only the
 * screened files under ./tmp/nlp-ms-pod-artifact/<staging name>/ (the directory CI uploads from).
 * It prints one fixed status line and always returns 0.
 *
 * The real function body is extracted from the runner at test time (never a copy) and run in bash,
 * with stub `kubectl`, `awk`, `mv`, `mktemp` and `wc` first on PATH. Each stub runs the real tool
 * unless the case makes it fail. No cluster is needed and every credential value used here is a
 * made-up fixture; the real environment is never passed to the child process.
 *
 * Contract this test fixes where the design leaves a detail open:
 *  - the function is named capture_nlp_ms_pod_log, defined at column 0 as `capture_nlp_ms_pod_log() {`
 *    with its closing brace alone at column 0; it takes no arguments, is self-contained (the harness
 *    defines no runner helper such as log_info), works relative to the current directory
 *    (./tmp/...), and reads AI_PROVIDER_KEY, OPENAI_API_KEY, NLP_MS_GIT_TOKEN, GHCR_TOKEN and
 *    EMBEDDINGS_API_KEY from its environment;
 *  - staging directory ./tmp/pod-log-staging.XXXXXX, published directory
 *    ./tmp/nlp-ms-pod-artifact/<staging name>/ holding nlp-ms-pod.log, nlp-ms-pod.meta, capture-stderr;
 *  - the stub answers `kubectl get pods` with one line per pod: the pod name, a tab, then the
 *    restart count of each container separated by single spaces (trailing space allowed). That is
 *    what `-o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{range .status.containerStatuses[*]}
 *    {.restartCount}{" "}{end}{"\n"}{end}'` prints, and the function's jsonpath must produce this
 *    shape. A stub cannot evaluate jsonpath, so the real template is proved live (task 4.1).
 *
 * Not testable here: the real elapsed-time bound of --request-timeout=60s (only that the flag is
 * passed to both calls), and kubectl's real output against a cluster.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { extractBashFunction as extractRunnerFunction, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh');
const FUNCTION_NAME = 'capture_nlp_ms_pod_log';
const BASH = process.env.POD_LOG_TEST_BASH ?? 'bash';

const DUMP_LINE = 'kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=500 --prefix=true 2>&1 || true';
const RERUN_SIGNATURES = /Error during investigation|API error:|sampling error/;
// nlp-ms-replaced-pods.log only exists when a test replaced the nlp-ms pod during the run (GitHub issue #305).
const REPLACED_FILE = 'nlp-ms-replaced-pods.log';
const ARTIFACT_FILES = ['nlp-ms-pod.log', REPLACED_FILE, 'nlp-ms-pod.meta', 'capture-stderr'];
const ARTIFACT_ROOT = path.join('tmp', 'nlp-ms-pod-artifact');

const CREDENTIALS = {
  AI_PROVIDER_KEY: 'fake-ai-key-0123456789',
  OPENAI_API_KEY: 'fake-openai-key-9876543210',
  NLP_MS_GIT_TOKEN: 'fake-git-token-abcdef0123',
  GHCR_TOKEN: 'fake-ghcr-token-fedcba3210',
  EMBEDDINGS_API_KEY: 'fake-embeddings-key-1122334455',
};
type CredentialName = keyof typeof CREDENTIALS;
const CREDENTIAL_NAMES = Object.keys(CREDENTIALS) as CredentialName[];
const FAKE_VALUES = Object.values(CREDENTIALS);

// The fixed one-line statuses of design D2.
const captured = (lines: number, pods: number) => `nlp-ms pod log captured: ${lines} lines, ${pods} pod(s)`;
const incomplete = (code: number, lines: number) =>
  `nlp-ms pod log captured, incomplete (kubectl exit ${code}): ${lines} lines`;
const notCaptured = (code: number) => `nlp-ms pod log not captured (kubectl exit ${code})`;
const withheldSuffix = (count: number) => ` ; ${count} file(s) withheld: credential value found`;
const NO_STAGING = 'nlp-ms pod log not captured: no staging directory';
const NO_POD = 'nlp-ms pod log not captured: no pod found';

// ── bash function extraction ────────────────────────────────────────────────

const extractBashFunction = (source: string, name: string) => extractRunnerFunction(source, name, RUNNER_PATH);

// ── stubs ───────────────────────────────────────────────────────────────────

function findOnPath(tool: string): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, tool);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not in this directory
    }
  }
  throw new Error(`real ${tool} not found on PATH`);
}

// STUB_PODS="name:restarts,name:restarts" drives both calls; STUB_PODS="" means no pod matches.
const KUBECTL_STUB = [
  '#!/usr/bin/env bash',
  'printf "CALL %s\\n" "$*" >> "$STUB_KUBECTL_CALLS"',
  'sub=""',
  'for a in "$@"; do',
  '  case "$a" in logs|get) sub="$a"; break ;; esac',
  'done',
  'pods=()',
  'IFS="," read -r -a pods <<< "${STUB_PODS-nlp-ms-pod-aaa:0}"',
  'if [ "$sub" = logs ]; then',
  '  tail_arg=""; prefix=false; prev=""',
  '  for a in "$@"; do',
  '    case "$a" in',
  '      --tail=*) tail_arg="${a#--tail=}" ;;',
  '      --prefix=true|--prefix) prefix=true ;;',
  '    esac',
  '    if [ "$prev" = "--tail" ]; then tail_arg="$a"; fi',
  '    prev="$a"',
  '  done',
  '  if [ -z "$tail_arg" ]; then tail_arg=10; fi',
  '  total="${STUB_LOG_LINES:-5}"',
  '  start=1',
  '  if [ "$tail_arg" -ge 0 ] 2>/dev/null && [ "$tail_arg" -lt "$total" ]; then start=$((total - tail_arg + 1)); fi',
  '  if [ -n "${STUB_LOGS_STDERR:-}" ]; then printf "%s\\n" "$STUB_LOGS_STDERR" >&2; fi',
  '  if [ "${#pods[@]}" -eq 0 ] && [ -z "${STUB_LOGS_STDERR:-}" ]; then echo "No resources found in nlp-ms namespace." >&2; fi',
  // STUB_LOG_RAW (when set) is the whole log, byte for byte: no generated lines, no pod prefix, no added newline.
  '  if [ -n "${STUB_LOG_RAW+x}" ]; then printf "%s" "$STUB_LOG_RAW"; exit "${STUB_LOGS_EXIT:-0}"; fi',
  '  emitted=0',
  '  for p in "${pods[@]}"; do',
  '    name="${p%%:*}"',
  '    i=$start',
  '    while [ "$i" -le "$total" ]; do',
  '      text="pod log line $i"',
  '      if [ "$i" -eq 1 ] && [ -n "${STUB_LOG_TEXT:-}" ]; then text="$STUB_LOG_TEXT"; fi',
  '      if [ "$prefix" = true ]; then printf "[pod/%s/nlp-ms] %s\\n" "$name" "$text"; else printf "%s\\n" "$text"; fi',
  '      emitted=$((emitted + 1))',
  '      if [ -n "${STUB_PAUSE_AFTER:-}" ] && [ "$emitted" -eq "$STUB_PAUSE_AFTER" ]; then',
  '        : > "$STUB_PAUSE_REACHED"',
  '        waited=0',
  '        while [ ! -e "$STUB_PAUSE_RELEASE" ] && [ "$waited" -lt 400 ]; do sleep 0.05; waited=$((waited + 1)); done',
  '      fi',
  '      i=$((i + 1))',
  '    done',
  '  done',
  '  exit "${STUB_LOGS_EXIT:-0}"',
  'fi',
  'if [ "$sub" = get ]; then',
  '  if [ -n "${STUB_GET_STDERR:-}" ]; then printf "%s\\n" "$STUB_GET_STDERR" >&2; fi',
  '  if [ -n "${STUB_GET_RAW+x}" ]; then',
  '    printf "%s" "$STUB_GET_RAW"',
  '  else',
  '    for p in "${pods[@]}"; do printf "%s\\t%s \\n" "${p%%:*}" "${p#*:}"; done',
  '  fi',
  '  exit "${STUB_GET_EXIT:-0}"',
  'fi',
  'echo "stub kubectl: unexpected invocation: $*" >&2',
  'exit 64',
  '',
].join('\n');

// Records its arguments (never its environment: the credential values live there) and runs the real awk.
const awkStub = (real: string) =>
  [
    '#!/usr/bin/env bash',
    '{ printf "AWK-CALL\\n"; for a in "$@"; do printf "ARG %s\\n" "$a"; done; } >> "$STUB_AWK_LOG"',
    'case "${STUB_AWK_MODE:-real}" in',
    '  fail) echo "API error: awk simulated failure" >&2; exit 2 ;;',
    '  kill) kill -KILL $$ ;;',
    'esac',
    `exec ${real} "$@"`,
    '',
  ].join('\n');

const mvStub = (real: string) =>
  [
    '#!/usr/bin/env bash',
    'case "${STUB_MV_FAIL:-}" in',
    '  all) echo "API error: mv simulated failure" >&2; exit 1 ;;',
    '  publish)',
    '    for a in "$@"; do',
    '      case "$a" in *nlp-ms-pod-artifact*) echo "API error: mv simulated failure" >&2; exit 1 ;; esac',
    '    done ;;',
    'esac',
    `exec ${real} "$@"`,
    '',
  ].join('\n');

const mktempStub = (real: string) =>
  [
    '#!/usr/bin/env bash',
    'case "${STUB_MKTEMP_FAIL:-}" in',
    '  silent) exit 1 ;;',
    '  noisy) echo "API error: x" >&2; exit 1 ;;',
    'esac',
    `exec ${real} "$@"`,
    '',
  ].join('\n');

const wcStub = (real: string) =>
  [
    '#!/usr/bin/env bash',
    'if [ -n "${STUB_WC_FAIL:-}" ]; then echo "wc: simulated failure API error: x" >&2; exit 1; fi',
    `exec ${real} "$@"`,
    '',
  ].join('\n');

const catStub = (real: string) =>
  [
    '#!/usr/bin/env bash',
    'if [ -n "${STUB_CAT_FAIL:-}" ]; then echo "cat: simulated failure API error: x" >&2; exit 1; fi',
    `exec ${real} "$@"`,
    '',
  ].join('\n');

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'pod-log-capture-tests'); // tmp/ is git-ignored
let suiteDir: string;
let stubDir: string;
let unstartableAwkDir: string;
let harnessPath: string | undefined;
let caseCounter = 0;

function writeStubs(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  writeExecutable(path.join(dir, 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(dir, 'awk'), awkStub(findOnPath('awk')));
  writeExecutable(path.join(dir, 'mv'), mvStub(findOnPath('mv')));
  writeExecutable(path.join(dir, 'mktemp'), mktempStub(findOnPath('mktemp')));
  writeExecutable(path.join(dir, 'wc'), wcStub(findOnPath('wc')));
  writeExecutable(path.join(dir, 'cat'), catStub(findOnPath('cat')));
}

beforeAll(() => {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  suiteDir = fs.mkdtempSync(path.join(BASE_DIR, 'run-'));
  stubDir = path.join(suiteDir, 'stubs');
  writeStubs(stubDir);
  // An awk that cannot even be started: the interpreter named in its first line does not exist.
  unstartableAwkDir = path.join(suiteDir, 'stubs-awk-unstartable');
  writeStubs(unstartableAwkDir);
  writeExecutable(path.join(unstartableAwkDir, 'awk'), '#!/nonexistent/interpreter\n');
});

afterAll(() => {
  fs.rmSync(suiteDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(BASE_DIR); // only succeeds when no other run is using it
  } catch {
    // another run's directory is still there
  }
});

// ── harness ─────────────────────────────────────────────────────────────────

// Resolved lazily so that, while the function does not exist yet, every case fails with that one reason.
function getHarness(): string {
  if (harnessPath) return harnessPath;
  const fn = extractBashFunction(fs.readFileSync(RUNNER_PATH, 'utf-8'), FUNCTION_NAME);
  const file = path.join(suiteDir, 'harness.sh');
  writeExecutable(
    file,
    [
      '#!/usr/bin/env bash',
      'set -e', // as the runner does
      fn,
      '',
      // The runner mirrors all its output into ./tmp/integration-full.log; here the same stream goes to one file.
      'exec >"$HARNESS_COMBINED" 2>&1',
      'EXIT_CODE="${CALLER_EXIT_CODE:-0}"',
      'remaining="${CAPTURE_CALLS:-1}"',
      'while [ "$remaining" -gt 0 ]; do',
      `  ${FUNCTION_NAME}`,
      '  remaining=$((remaining - 1))',
      'done',
      'echo "$EXIT_CODE" > "$HARNESS_MARKER"', // reached only when every call returned 0 under set -e
      '',
    ].join('\n')
  );
  harnessPath = file;
  return file;
}

type EnvOverrides = Record<string, string | undefined>; // undefined = variable unset

interface CaptureOptions {
  env?: EnvOverrides;
  calls?: number;
  callerExitCode?: number;
  prepare?: (workDir: string) => void;
  stubs?: string;
}

interface CaptureResult {
  work: string;
  calls: number;
  status: number | null;
  combined: string;
  marker: string | null;
  kubectlCalls: string[];
  awkLog: string;
}

function newWorkDir(): string {
  caseCounter += 1;
  const work = path.join(suiteDir, `case-${caseCounter}`);
  fs.mkdirSync(path.join(work, 'tmp'), { recursive: true });
  return work;
}

function buildEnv(work: string, stubs: string, overrides: EnvOverrides): Record<string, string> {
  const env: Record<string, string> = {
    PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: work,
    LC_ALL: 'C',
    HARNESS_COMBINED: path.join(work, 'combined.out'),
    HARNESS_MARKER: path.join(work, 'marker.out'),
    STUB_KUBECTL_CALLS: path.join(work, 'kubectl-calls.out'),
    STUB_AWK_LOG: path.join(work, 'awk-args.out'),
    STUB_PAUSE_REACHED: path.join(work, 'pause-reached'),
    STUB_PAUSE_RELEASE: path.join(work, 'pause-release'),
    ...CREDENTIALS,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function readIfExists(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
}

function collect(work: string, calls: number, status: number | null): CaptureResult {
  const callsText = readIfExists(path.join(work, 'kubectl-calls.out')) ?? '';
  return {
    work,
    calls,
    status,
    combined: readIfExists(path.join(work, 'combined.out')) ?? '',
    marker: readIfExists(path.join(work, 'marker.out')),
    kubectlCalls: callsText.split(/^CALL /m).filter((entry) => entry.trim() !== '').map((e) => e.replace(/\n$/, '')),
    awkLog: readIfExists(path.join(work, 'awk-args.out')) ?? '',
  };
}

function runCapture(options: CaptureOptions = {}): CaptureResult {
  const harness = getHarness();
  const work = newWorkDir();
  options.prepare?.(work);
  const calls = options.calls ?? 1;
  const env = buildEnv(work, options.stubs ?? stubDir, {
    CAPTURE_CALLS: String(calls),
    CALLER_EXIT_CODE: String(options.callerExitCode ?? 0),
    ...options.env,
  });
  const result = spawnSync(BASH, [harness], { cwd: work, env, encoding: 'utf-8', timeout: 60000 });
  return collect(work, calls, result.status);
}

// ── filesystem views of what CI would upload ────────────────────────────────

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const child of walk(path.join(dir, entry.name))) found.push(path.join(entry.name, child));
    } else {
      found.push(entry.name);
    }
  }
  return found.sort();
}

function artifactRoot(work: string): string {
  return path.join(work, ARTIFACT_ROOT);
}

function publishedDirs(work: string): string[] {
  const root = artifactRoot(work);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

// What the three upload `path:` patterns (./tmp/nlp-ms-pod-artifact/*/<name>) select.
function uploadSet(work: string): string[] {
  const selected: string[] = [];
  for (const dir of publishedDirs(work)) {
    for (const name of ARTIFACT_FILES) {
      const file = path.join(artifactRoot(work), dir, name);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) selected.push(path.join(dir, name));
    }
  }
  return selected;
}

function onlyPublishedDir(result: CaptureResult): string {
  const dirs = publishedDirs(result.work);
  expect(dirs, 'directories under ./tmp/nlp-ms-pod-artifact').toHaveLength(1);
  return path.join(artifactRoot(result.work), dirs[0]);
}

function publishedNames(result: CaptureResult): string[] {
  return fs.readdirSync(onlyPublishedDir(result)).sort();
}

function readPublished(result: CaptureResult, name: string): string {
  return fs.readFileSync(path.join(onlyPublishedDir(result), name), 'utf-8');
}

function expectedLog(pod: string, lines: number): string {
  let text = '';
  for (let i = 1; i <= lines; i += 1) text += `[pod/${pod}/nlp-ms] pod log line ${i}\n`;
  return text;
}

// ── shared assertions ───────────────────────────────────────────────────────

// Returns 0 under set -e, leaves the caller's EXIT_CODE alone.
function expectContained(result: CaptureResult, callerExitCode = 0): void {
  expect(result.status, 'bash exit status (a non-zero return under set -e aborts the harness)').toBe(0);
  expect(result.marker?.trim(), 'EXIT_CODE seen by the caller after the capture').toBe(String(callerExitCode));
}

function expectFixedOutput(result: CaptureResult, ...statusLines: string[]): void {
  expect(result.combined).toBe(`${statusLines.join('\n')}\n`);
  expect(result.combined).not.toMatch(RERUN_SIGNATURES);
  expect(result.combined).not.toContain('pod log line');
}

// No credential value in the output, in any command's arguments, or in any published file.
function expectNoCredentialValues(result: CaptureResult, values: string[] = FAKE_VALUES): void {
  const published = walk(artifactRoot(result.work)).map((rel) =>
    fs.readFileSync(path.join(artifactRoot(result.work), rel), 'utf-8')
  );
  const haystacks: Array<[string, string]> = [
    ['combined output', result.combined],
    ['awk arguments', result.awkLog],
    ['kubectl arguments', result.kubectlCalls.join('\n')],
    ['published files', published.join('\n')],
  ];
  for (const value of values) {
    for (const [label, text] of haystacks) {
      expect(text.includes(value), `${label} must not contain a credential value`).toBe(false);
    }
  }
}

function awkCallCount(result: CaptureResult): number {
  return (result.awkLog.match(/^AWK-CALL$/gm) ?? []).length;
}

function callWith(result: CaptureResult, subcommand: 'logs' | 'get'): string {
  const call = result.kubectlCalls.find((entry) => entry.split(' ').includes(subcommand));
  expect(call, `kubectl ${subcommand} was called`).toBeDefined();
  return call as string;
}

// ── harness self-checks (green on the unchanged runner: the red cases below are not a broken harness) ─

describe('test harness self-checks', () => {
  test('the extraction finds an existing runner function and refuses a missing one', () => {
    const source = fs.readFileSync(RUNNER_PATH, 'utf-8');
    const text = extractBashFunction(source, 'check_resource_headroom');
    expect(text.startsWith('check_resource_headroom() {')).toBe(true);
    expect(text.endsWith('\n}')).toBe(true);
    expect(() => extractBashFunction(source, 'no_such_runner_function')).toThrow(/not defined/);
  });

  test('the stub kubectl honours --tail the way a selector-based kubectl logs does', () => {
    const work = newWorkDir();
    const env = buildEnv(work, stubDir, { STUB_LOG_LINES: '30' });
    const lineCount = (args: string[]) =>
      spawnSync('kubectl', ['logs', '-n', 'nlp-ms', '-l', 'app=x', ...args], { env, cwd: work, encoding: 'utf-8' })
        .stdout.split('\n')
        .filter(Boolean).length;
    expect(lineCount([])).toBe(10); // a label selector defaults to --tail=10
    expect(lineCount(['--tail=3'])).toBe(3);
    expect(lineCount(['--tail=-1'])).toBe(30);
  });

  test('the stub awk records its arguments and still runs the real awk', () => {
    const work = newWorkDir();
    const env = buildEnv(work, stubDir, {});
    const out = spawnSync('awk', ['BEGIN { print 1 + 1 }'], { env, cwd: work, encoding: 'utf-8' });
    expect(out.stdout.trim()).toBe('2');
    expect(fs.readFileSync(path.join(work, 'awk-args.out'), 'utf-8')).toContain('ARG BEGIN { print 1 + 1 }');
  });
});

// ── (a) the whole retained log ──────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: the whole retained log (D4 a)', () => {
  test('publishes all 5000 lines, not the 10 a selector defaults to, and reports the count', () => {
    const result = runCapture({ env: { STUB_LOG_LINES: '5000' } });
    expectContained(result);
    expectFixedOutput(result, captured(5000, 1));
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(expectedLog('nlp-ms-pod-aaa', 5000));
    expect(callWith(result, 'logs')).toContain('--tail=-1');
  });

  test('the metadata record shows the captured line count', () => {
    const result = runCapture({ env: { STUB_LOG_LINES: '5000' } });
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(/(^|[^0-9])5000([^0-9]|$)/);
  });

  test('removes its staging directory once it has published', () => {
    const result = runCapture();
    expect(fs.readdirSync(path.join(result.work, 'tmp'))).toEqual(['nlp-ms-pod-artifact']);
  });
});

// ── kubectl invocation ──────────────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: the two kubectl calls', () => {
  test('both calls are bounded by --request-timeout=60s', () => {
    const result = runCapture();
    expect(callWith(result, 'logs')).toContain('--request-timeout=60s');
    expect(callWith(result, 'get')).toContain('--request-timeout=60s');
  });

  test('the log call uses the nlp-ms selector and namespace and the pod prefix of the existing dump', () => {
    const logs = callWith(runCapture(), 'logs');
    expect(logs).toMatch(/(-n|--namespace)[ =]nlp-ms( |$)/);
    expect(logs).toMatch(/(-l|--selector)[ =]app\.kubernetes\.io\/name=nlp-ms( |$)/);
    expect(logs).toContain('--prefix=true');
  });

  test('the pod listing asks for each pod name and container restart count through jsonpath', () => {
    const get = callWith(runCapture(), 'get');
    expect(get).toMatch(/(-l|--selector)[ =]app\.kubernetes\.io\/name=nlp-ms( |$)/);
    expect(get).toMatch(/jsonpath=[^\n]*metadata\.name/);
    expect(get).toMatch(/jsonpath=[^\n]*restartCount/);
  });
});

// ── (b), (c) private channels ───────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: private channel for kubectl output (D4 b, c)', () => {
  test('(b) kubectl logs output and diagnostics land in files, only the status line reaches the output', () => {
    const result = runCapture({
      env: { STUB_LOG_TEXT: 'Error during investigation: boom', STUB_LOGS_STDERR: 'API error: x' },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    expect(readPublished(result, 'nlp-ms-pod.log')).toContain('Error during investigation');
    expect(readPublished(result, 'capture-stderr')).toContain('API error: x');
  });

  test('(c) the pod listing diagnostics land in the diagnostics file, only the status line reaches the output', () => {
    const result = runCapture({ env: { STUB_GET_STDERR: 'API error: x\nsampling error' } });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    const diagnostics = readPublished(result, 'capture-stderr');
    expect(diagnostics).toContain('API error: x');
    expect(diagnostics).toContain('sampling error');
  });
});

// ── (d) a failing kubectl logs ──────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: kubectl logs fails (D4 d)', () => {
  test('with no output: says not captured with the exit code, returns 0, keeps metadata and diagnostics', () => {
    const result = runCapture({
      env: { STUB_LOG_LINES: '0', STUB_LOGS_EXIT: '7', STUB_LOGS_STDERR: 'error: simulated failure' },
      callerExitCode: 3,
    });
    expectContained(result, 3);
    expectFixedOutput(result, notCaptured(7));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(readPublished(result, 'capture-stderr')).toContain('error: simulated failure');
    expect(readPublished(result, 'nlp-ms-pod.meta')).toContain('nlp-ms-pod-aaa');
  });

  test('with lines printed before the failure: publishes them and flags the log incomplete with the exit status', () => {
    const result = runCapture({
      env: { STUB_LOG_LINES: '3', STUB_LOGS_EXIT: '7', STUB_LOGS_STDERR: 'error: stream closed' },
    });
    expectContained(result);
    expectFixedOutput(result, incomplete(7, 3));
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(expectedLog('nlp-ms-pod-aaa', 3));
    const meta = readPublished(result, 'nlp-ms-pod.meta');
    expect(meta).toMatch(/incomplete/i);
    expect(meta).toMatch(/(^|[^0-9])7([^0-9]|$)/);
    expect(readPublished(result, 'capture-stderr')).toContain('error: stream closed');
  });
});

// ── (e) pods and restart counts ─────────────────────────────────────────────

const EARLIER_NOT_INCLUDED =
  /(earlier containers?'?s? output (is )?not included)|(output of earlier containers? (is )?not included)/i;

describe('capture_nlp_ms_pod_log: pods and restart counts (D4 e)', () => {
  test('no pod found: says so in the metadata and in the status, and the run goes on', () => {
    const result = runCapture({ env: { STUB_PODS: '' } });
    expectContained(result);
    expectFixedOutput(result, NO_POD);
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(/no pod found/i);
  });

  test('one pod, restart count 0: lists the pod and its count and makes no earlier-output statement', () => {
    const result = runCapture({ env: { STUB_PODS: 'nlp-ms-pod-aaa:0' } });
    expectFixedOutput(result, captured(5, 1));
    const meta = readPublished(result, 'nlp-ms-pod.meta');
    expect(meta).toContain('nlp-ms-pod-aaa');
    expect(meta).toMatch(/(restart[^\n]*\b0\b)|(\b0\b[^\n]*restart)/i);
    expect(meta).not.toMatch(/not included/i);
  });

  test('one pod, restart count 2: shows the count and says earlier containers output is not included', () => {
    const result = runCapture({ env: { STUB_PODS: 'nlp-ms-pod-aaa:2' } });
    expectFixedOutput(result, captured(5, 1));
    const meta = readPublished(result, 'nlp-ms-pod.meta');
    expect(meta).toContain('nlp-ms-pod-aaa');
    expect(meta).toMatch(/(restart[^\n]*\b2\b)|(\b2\b[^\n]*restart)/i);
    expect(meta).toMatch(EARLIER_NOT_INCLUDED);
  });

  test('two pods: both are listed, the prefix separates their lines, the status counts both', () => {
    const result = runCapture({ env: { STUB_PODS: 'nlp-ms-pod-aaa:0,nlp-ms-pod-bbb:0', STUB_LOG_LINES: '4' } });
    expectContained(result);
    expectFixedOutput(result, captured(8, 2));
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(
      expectedLog('nlp-ms-pod-aaa', 4) + expectedLog('nlp-ms-pod-bbb', 4)
    );
    const meta = readPublished(result, 'nlp-ms-pod.meta');
    expect(meta).toContain('nlp-ms-pod-aaa');
    expect(meta).toContain('nlp-ms-pod-bbb');
  });
});

// ── (f) collision-safety and no half-written log ────────────────────────────

describe('capture_nlp_ms_pod_log: two captures and a log in progress (D4 f)', () => {
  test('two calls in the same second publish into two different directories, each complete', () => {
    const result = runCapture({ calls: 2, env: { STUB_LOG_LINES: '50' } });
    expectContained(result);
    expectFixedOutput(result, captured(50, 1), captured(50, 1));
    const dirs = publishedDirs(result.work);
    expect(dirs).toHaveLength(2);
    expect(new Set(dirs).size).toBe(2);
    for (const dir of dirs) {
      expect(fs.readFileSync(path.join(artifactRoot(result.work), dir, 'nlp-ms-pod.log'), 'utf-8')).toBe(
        expectedLog('nlp-ms-pod-aaa', 50)
      );
      expect(fs.existsSync(path.join(artifactRoot(result.work), dir, 'nlp-ms-pod.meta'))).toBe(true);
    }
  });

  test('nlp-ms-pod.log is not visible half-written while kubectl logs is still producing output', async () => {
    const work = newWorkDir();
    const env = buildEnv(work, stubDir, {
      CAPTURE_CALLS: '1',
      CALLER_EXIT_CODE: '0',
      STUB_LOG_LINES: '200',
      STUB_PAUSE_AFTER: '100',
    });
    const child = spawn(BASH, [getHarness()], { cwd: work, env, stdio: 'ignore' });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(env.STUB_PAUSE_REACHED) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(fs.existsSync(env.STUB_PAUSE_REACHED), 'kubectl stub reached its mid-output pause').toBe(true);
      // 100 of 200 lines are written; the capture has not finished.
      expect(walk(path.join(work, 'tmp')).filter((f) => path.basename(f) === 'nlp-ms-pod.log')).toEqual([]);
      expect(uploadSet(work)).toEqual([]);
    } finally {
      fs.writeFileSync(env.STUB_PAUSE_RELEASE, '');
      const code = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 15000))]);
      child.kill('SIGKILL');
      expect(code).toBe(0);
    }
    expect(uploadSet(work).sort()).toEqual(
      expect.arrayContaining([expect.stringMatching(/nlp-ms-pod\.log$/), expect.stringMatching(/nlp-ms-pod\.meta$/)])
    );
    const [dir] = publishedDirs(work);
    expect(fs.readFileSync(path.join(artifactRoot(work), dir, 'nlp-ms-pod.log'), 'utf-8')).toBe(
      expectedLog('nlp-ms-pod-aaa', 200)
    );
  });
});

// ── (g) the credential guard ────────────────────────────────────────────────

const HARMLESS_STDERR = 'note: stub kubectl diagnostic';

describe('capture_nlp_ms_pod_log: the credential guard over every file (D4 g, D5)', () => {
  test.each(CREDENTIAL_NAMES)('%s value in the pod log withholds the log and nothing else', (name) => {
    const result = runCapture({
      env: { STUB_LOG_TEXT: `Authorization: Bearer ${CREDENTIALS[name]}`, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(awkCallCount(result), 'the screen is an awk run').toBeGreaterThan(0);
    expectNoCredentialValues(result);
  });

  test('NLP_MS_GIT_TOKEN value in the diagnostics withholds the diagnostics, the log is still published', () => {
    const result = runCapture({
      env: { STUB_LOGS_STDERR: `error: fetch https://x:${CREDENTIALS.NLP_MS_GIT_TOKEN}@example.invalid failed` },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['nlp-ms-pod.log', 'nlp-ms-pod.meta']);
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(expectedLog('nlp-ms-pod-aaa', 5));
    expect(awkCallCount(result)).toBeGreaterThan(0);
    expectNoCredentialValues(result);
  });

  test('GHCR_TOKEN value in the metadata (through a pod name) withholds the metadata only', () => {
    const result = runCapture({
      env: { STUB_GET_RAW: `nlp-ms-${CREDENTIALS.GHCR_TOKEN}\t0 \n`, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log']);
    expect(awkCallCount(result)).toBeGreaterThan(0);
    expectNoCredentialValues(result);
  });

  test('a value in each of the three files withholds all three and counts them', () => {
    const result = runCapture({
      env: {
        STUB_LOG_TEXT: `key ${CREDENTIALS.AI_PROVIDER_KEY}`,
        STUB_LOGS_STDERR: `token ${CREDENTIALS.NLP_MS_GIT_TOKEN}`,
        STUB_GET_RAW: `nlp-ms-${CREDENTIALS.GHCR_TOKEN}\t0 \n`,
      },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(3));
    expect(uploadSet(result.work)).toEqual([]);
    expectNoCredentialValues(result);
  });

  test('the two token aliases sharing one value withhold the file once, with no value in any argument', () => {
    const shared = 'fake-shared-token-5566778899';
    const result = runCapture({
      env: {
        NLP_MS_GIT_TOKEN: shared,
        GHCR_TOKEN: shared,
        STUB_LOG_TEXT: `token ${shared}`,
        STUB_LOGS_STDERR: HARMLESS_STDERR,
      },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(awkCallCount(result)).toBeGreaterThan(0);
    expectNoCredentialValues(result, [...FAKE_VALUES, shared]);
  });

  test('the check runs with no credential variable set at all and publishes everything', () => {
    const none = Object.fromEntries(CREDENTIAL_NAMES.map((name) => [name, undefined]));
    const result = runCapture({ env: { ...none, STUB_LOGS_STDERR: HARMLESS_STDERR } });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
  });
});

// ── (h) unusable values ─────────────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: unusable credential values (D4 h)', () => {
  test('unset, empty and 7-character values withhold nothing', () => {
    const result = runCapture({
      env: {
        AI_PROVIDER_KEY: undefined,
        OPENAI_API_KEY: '',
        NLP_MS_GIT_TOKEN: '1234567',
        GHCR_TOKEN: undefined,
        STUB_LOG_TEXT: 'request 1234567 handled',
        STUB_LOGS_STDERR: HARMLESS_STDERR,
      },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
  });

  test('an 8-character value is the shortest that is checked', () => {
    const result = runCapture({
      env: { NLP_MS_GIT_TOKEN: '12345678', STUB_LOG_TEXT: 'request 12345678 handled', STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expectNoCredentialValues(result, [...FAKE_VALUES, '12345678']);
  });

  test('a value starting with a dash is still found and is never read as an option', () => {
    const dashed = '-fake-dash-credential-4455';
    const result = runCapture({
      env: { AI_PROVIDER_KEY: dashed, STUB_LOG_TEXT: `key ${dashed}`, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(awkCallCount(result)).toBeGreaterThan(0);
    expectNoCredentialValues(result, [...FAKE_VALUES, dashed]);
  });

  test('a value is matched literally: regular-expression characters in it are not special', () => {
    const literal = 'fake.key.value1234';
    const lookalike = runCapture({
      env: { AI_PROVIDER_KEY: literal, STUB_LOG_TEXT: 'fakeXkeyXvalue1234', STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectFixedOutput(lookalike, captured(5, 1));
    expect(publishedNames(lookalike)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);

    const exact = runCapture({
      env: { AI_PROVIDER_KEY: literal, STUB_LOG_TEXT: `x ${literal} y`, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
    expectFixedOutput(exact, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(exact)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
  });
});

// ── (h2) a credential value that contains a newline (review finding CR-001) ──
//
// awk reads a file one record (line) at a time, so a screen that only looks at `$0` never finds a value that
// spans two records. A real credential does not normally contain a newline, but the screen's promise is the
// literal value, so a value that does must be found across the line boundary, and only there.

const MULTI_A = 'fake-multi-line-A';
const MULTI_B = 'fake-multi-line-B';
const MULTI = `${MULTI_A}\n${MULTI_B}`;

// The value, its halves and the token's name must be in neither the output nor an awk argument.
function expectNoMultiLineValue(result: CaptureResult): void {
  expectNoCredentialValues(result, [...FAKE_VALUES, MULTI]);
  for (const half of [MULTI_A, MULTI_B]) {
    expect(result.awkLog.includes(half), 'awk arguments must not contain half of the value').toBe(false);
    expect(result.combined.includes(half), 'output must not contain half of the value').toBe(false);
  }
}

describe('capture_nlp_ms_pod_log: a credential value that contains a newline (CR-001)', () => {
  const run = (raw: string) =>
    runCapture({
      env: { NLP_MS_GIT_TOKEN: MULTI, GHCR_TOKEN: undefined, STUB_LOG_RAW: raw, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });

  test.each([
    ['two adjacent lines in the middle of the log', `first line\nkey ${MULTI} tail\nlast line\n`, 4],
    ['the first and the second line of the file', `${MULTI} tail\nsecond line\nthird line\n`, 4],
    ['the last two lines, with no trailing newline', `first line\nsecond line\nkey ${MULTI}`, 3],
    ['the whole file, with no trailing newline', MULTI, 1],
  ])('withholds the log when the value spans %s', (_label, raw, newlines) => {
    const result = run(raw);
    expectContained(result);
    expectFixedOutput(result, captured(newlines, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(awkCallCount(result), 'the screen is an awk run').toBeGreaterThan(0);
    expectNoMultiLineValue(result);
  });

  test('withholds the log when the value spans three adjacent lines, the middle one shorter than the value', () => {
    const three = 'fake-three-A\nB\nfake-three-C';
    const result = runCapture({
      env: {
        NLP_MS_GIT_TOKEN: three,
        GHCR_TOKEN: undefined,
        STUB_LOG_RAW: `head\nx fake-three-A\nB\nfake-three-C y\ntail\n`,
        STUB_LOGS_STDERR: HARMLESS_STDERR,
      },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expectNoCredentialValues(result, [...FAKE_VALUES, three]);
  });

  test('does not withhold the log when the two halves are present but another line lies between them', () => {
    const result = run(`key ${MULTI_A}\nanother line\n${MULTI_B} tail\n`);
    expectContained(result);
    expectFixedOutput(result, captured(3, 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
  });

  test('does not withhold the log when the halves are joined by a space or by two newlines, not one', () => {
    const result = run(`${MULTI_A} ${MULTI_B}\n${MULTI_A}\n\n${MULTI_B}\n${MULTI_B}\n${MULTI_A}\n`);
    expectContained(result);
    expectFixedOutput(result, captured(6, 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
  });
});

// ── (h3) a credential value that starts or ends with a newline (review finding CR-002) ──
//
// awk strips each record separator, so after the last record it cannot tell "text\n" from "text". A value
// whose last byte is a newline, sitting at the very end of a file that ends with that newline, must still
// be found. When the file has the text but no final newline the screen cannot tell, and it fails closed
// (withholds): that is the one deliberately conservative case, pinned below. The start of a file is exact.

const TRAILING_NL = 'fake-trailing-nl\n'; // 16 characters and the newline
const LEADING_NL = '\nfake-leading-nl'; // the newline and 15 characters
const EIGHT_NL = 'abcdefg\n'; // 7 characters and the newline: the shortest value that is checked
const MULTI_NL = `${MULTI}\n`; // a multi-line value that also ends with a newline

describe('capture_nlp_ms_pod_log: a credential value that starts or ends with a newline (CR-002)', () => {
  const runWith = (token: string, raw: string) =>
    runCapture({
      env: { NLP_MS_GIT_TOKEN: token, GHCR_TOKEN: undefined, STUB_LOG_RAW: raw, STUB_LOGS_STDERR: HARMLESS_STDERR },
    });
  const newlinesIn = (raw: string) => raw.split('\n').length - 1;

  // [label, token, exact bytes of the log, whether the screen must withhold the log]
  const withheld: Array<[string, string, string]> = [
    ['a trailing-newline value at the very end of a log that ends with that newline', TRAILING_NL, `first line\nkey fake-trailing-nl\n`],
    ['a log that is just a trailing-newline value and its newline', TRAILING_NL, TRAILING_NL],
    ['an 8-character value ending in a newline at the end of the log', EIGHT_NL, `first line\nkey abcdefg\n`],
    ['a multi-line value whose last line is the last line of the log, with the final newline', MULTI_NL, `first line\nkey ${MULTI}\n`],
    ['a trailing-newline value in the middle of the log', TRAILING_NL, `first line\nkey fake-trailing-nl\nlast line\n`],
    ['a value starting with a newline, at the very start of the log (an empty first line)', LEADING_NL, `\nfake-leading-nl and more\nsecond line\n`],
    ['a value starting with a newline, in the middle of the log', LEADING_NL, `first line\n\nfake-leading-nl and more\n`],
    // The one conservative case: the log ends with the value's text and no newline. awk cannot tell that from
    // "text\n", so the screen assumes the newline is there and withholds the log (it fails closed).
    ['the text of a trailing-newline value at the end of a log with no final newline (fails closed)', TRAILING_NL, `first line\nkey fake-trailing-nl`],
  ];

  test.each(withheld)('withholds the log: %s', (_label, token, raw) => {
    const result = runWith(token, raw);
    expectContained(result);
    expectFixedOutput(result, captured(newlinesIn(raw), 1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.meta']);
    expect(awkCallCount(result), 'the screen is an awk run').toBeGreaterThan(0);
    expectNoCredentialValues(result, [...FAKE_VALUES, token]);
    for (const stem of token.split('\n').filter((part) => part.length > 0)) {
      expect(result.awkLog.includes(stem), 'awk arguments must not contain the value').toBe(false);
      expect(result.combined.includes(stem), 'output must not contain the value').toBe(false);
    }
  });

  const published: Array<[string, string, string]> = [
    ['the credentials are not in the log at all', TRAILING_NL, `first line\nsecond line\n`],
    ['a multi-line credential is not in the log at all', MULTI_NL, `first line\nsecond line\n`],
    ['the value text is followed by another character where its newline would be, at the end', TRAILING_NL, `first line\nkey fake-trailing-nlx\n`],
    ['the value text is followed by another character where its newline would be, in the middle', TRAILING_NL, `key fake-trailing-nlx\nlast line\n`],
    ['a multi-line credential ends with another character where its last newline would be', MULTI_NL, `first line\nkey ${MULTI}x\n`],
    ['the log ends with the value text cut short before its last character', TRAILING_NL, `first line\n\nfake-trailing-n\n`],
    ['an empty log', TRAILING_NL, ''],
    ['a one-line log with no credential', TRAILING_NL, 'one line\n'],
    ['a log with only a newline', TRAILING_NL, '\n'],
    ['a value starting with a newline: the log starts with the text but has no newline before it', LEADING_NL, `fake-leading-nl and more\nsecond line\n`],
    ['a value starting with a newline: the newline is followed by other text', LEADING_NL, `\nfake-leading-xx and more\n`],
    ['a 7-character value ending in a newline is not checked (too short)', 'abcdef\n', `first line\nkey abcdef\n`],
  ];

  test.each(published)('publishes the log: %s', (_label, token, raw) => {
    const result = runWith(token, raw);
    expectContained(result);
    expectFixedOutput(result, captured(newlinesIn(raw), 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(raw);
  });
});

// ── (i) publish selection ───────────────────────────────────────────────────

describe('capture_nlp_ms_pod_log: what can reach the upload directory (D4 i)', () => {
  test('a leftover staging directory and a look-alike file are not under the upload root', () => {
    const result = runCapture({
      calls: 2,
      env: { STUB_LOGS_STDERR: HARMLESS_STDERR },
      prepare: (work) => {
        const leftover = path.join(work, 'tmp', 'pod-log-staging.LEFTOVER');
        fs.mkdirSync(leftover);
        fs.writeFileSync(path.join(leftover, 'nlp-ms-pod.log.partial'), 'half a log\n');
        fs.writeFileSync(path.join(work, 'tmp', 'nlp-ms-pod-x.log'), `leaked ${CREDENTIALS.AI_PROVIDER_KEY}\n`);
      },
    });
    expectContained(result);
    expectFixedOutput(result, captured(5, 1), captured(5, 1));

    // Everything under the upload root is a screened file of one of the two captures, nothing else.
    const underRoot = walk(artifactRoot(result.work));
    expect(underRoot).toHaveLength(6);
    for (const rel of underRoot) {
      const parts = rel.split(path.sep);
      expect(parts, rel).toHaveLength(2);
      expect(ARTIFACT_FILES).toContain(parts[1]);
    }
    expect(uploadSet(result.work)).toHaveLength(6);
    expectNoCredentialValues(result);

    // The leftovers are not published and not disturbed.
    expect(fs.existsSync(path.join(result.work, 'tmp', 'pod-log-staging.LEFTOVER', 'nlp-ms-pod.log.partial'))).toBe(true);
    expect(fs.existsSync(path.join(result.work, 'tmp', 'nlp-ms-pod-x.log'))).toBe(true);
  });

  test('two captures leave two separate subdirectories, both intact', () => {
    const result = runCapture({ calls: 2, env: { STUB_LOG_LINES: '30', STUB_LOGS_STDERR: HARMLESS_STDERR } });
    const dirs = publishedDirs(result.work);
    expect(dirs).toHaveLength(2);
    for (const dir of dirs) {
      expect(fs.readdirSync(path.join(artifactRoot(result.work), dir)).sort()).toEqual([
        'capture-stderr',
        'nlp-ms-pod.log',
        'nlp-ms-pod.meta',
      ]);
      expect(fs.readFileSync(path.join(artifactRoot(result.work), dir, 'nlp-ms-pod.log'), 'utf-8')).toBe(
        expectedLog('nlp-ms-pod-aaa', 30)
      );
    }
  });
});

// ── (j) failure injection on the helpers ────────────────────────────────────

describe('capture_nlp_ms_pod_log: a failing helper never changes the run (D4 j)', () => {
  const FAULTY_ENV = { STUB_LOG_TEXT: `key ${CREDENTIALS.AI_PROVIDER_KEY}`, STUB_LOGS_STDERR: HARMLESS_STDERR };

  test.each([
    ['awk exits non-zero', 'fail'],
    ['awk is killed', 'kill'],
  ])('the screen fails (%s) while the log holds a credential: every file is withheld and counted', (_label, mode) => {
    const result = runCapture({ env: { ...FAULTY_ENV, STUB_AWK_MODE: mode }, callerExitCode: 5 });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*; 3 file\(s\) withheld[^\n]*\n$/);
    expect(result.combined).not.toMatch(RERUN_SIGNATURES);
    expect(uploadSet(result.work)).toEqual([]);
    expect(walk(artifactRoot(result.work))).toEqual([]);
    expectNoCredentialValues(result);
  });

  test('the screen cannot even be started: nothing is published', () => {
    const result = runCapture({ env: FAULTY_ENV, stubs: unstartableAwkDir, callerExitCode: 5 });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*; 3 file\(s\) withheld[^\n]*\n$/);
    expect(result.combined).not.toMatch(/nonexistent|bad interpreter|No such file/);
    expect(walk(artifactRoot(result.work))).toEqual([]);
    expectNoCredentialValues(result);
  });

  test.each([
    ['silently', 'silent'],
    ['with an API error on stderr', 'noisy'],
  ])('mktemp fails %s: only the fixed no-staging status, nothing written', (_label, mode) => {
    const result = runCapture({ env: { STUB_MKTEMP_FAIL: mode }, callerExitCode: 5 });
    expectContained(result, 5);
    expectFixedOutput(result, NO_STAGING);
    expect(fs.readdirSync(path.join(result.work, 'tmp'))).toEqual([]);
  });

  test('mv fails when publishing: nothing published, one fixed status line, no diagnostic', () => {
    const result = runCapture({ env: { STUB_MV_FAIL: 'publish', STUB_LOGS_STDERR: HARMLESS_STDERR }, callerExitCode: 5 });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*(nothing published|\b0 files? published|\b0 file\(s\) published)[^\n]*\n$/);
    expect(result.combined).not.toMatch(RERUN_SIGNATURES);
    expect(result.combined).not.toContain('simulated');
    expect(uploadSet(result.work)).toEqual([]);
    expect(walk(artifactRoot(result.work))).toEqual([]);
  });

  test('every mv fails: still one fixed status line, return 0, no diagnostic, nothing uploadable', () => {
    const result = runCapture({ env: { STUB_MV_FAIL: 'all', STUB_LOGS_STDERR: HARMLESS_STDERR }, callerExitCode: 5 });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*\n$/);
    expect(result.combined).not.toMatch(RERUN_SIGNATURES);
    expect(result.combined).not.toContain('simulated');
    expect(uploadSet(result.work)).toEqual([]);
  });

  test('wc fails: one fixed status line, return 0, no helper diagnostic, caller EXIT_CODE untouched', () => {
    const result = runCapture({ env: { STUB_WC_FAIL: '1', STUB_LOGS_STDERR: HARMLESS_STDERR }, callerExitCode: 5 });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*\n$/);
    expect(result.combined).not.toMatch(RERUN_SIGNATURES);
    expect(result.combined).not.toMatch(/wc:|simulated/);
    expect(result.combined).not.toContain('pod log line');
  });

  test('the pod listing fails: one fixed status line, return 0, no diagnostic, caller EXIT_CODE untouched', () => {
    const result = runCapture({
      env: { STUB_GET_EXIT: '1', STUB_GET_STDERR: 'API error: listing failed' },
      callerExitCode: 5,
    });
    expectContained(result, 5);
    expect(result.combined).toMatch(/^nlp-ms pod log [^\n]*\n$/);
    expect(result.combined).not.toMatch(RERUN_SIGNATURES);
    expect(result.combined).not.toContain('pod log line');
  });
});

// ── the logs of nlp-ms pods a test replaced (GitHub issue #305, OpenSpec change
//    keep-kb-failure-evidence-across-ttl-and-redeploy, design D2/D3) ─────────────────────────────────────
//
// tests/integration/tools/helpers/outgoing-pod-log.ts saves each replaced pod's log as <ISO time>-<pod>.log in the
// directory the runner exports as NLP_MS_REPLACED_POD_LOG_DIR. The capture copies them, in name (save) order, into
// one more artifact file, screened like the others. Paths here are relative to the capture's working directory.

const SAVED_DIR = 'replaced-pod-logs';
const SAVED_FIRST = '2026-12-03T11-41-02-000Z-nlp-ms-old-1.log';
const SAVED_SECOND = '2026-12-03T11-42-10-000Z-nlp-ms-old-2.log';
const savedLog = (pod: string, text = 'served a request') =>
  `=== nlp-ms pod ${pod}: log followed from 2026-12-03T11:41:02.000Z because a test is about to replace it ===\n` +
  `[pod/${pod}/mcp-server] [2026-12-03T11:40:00.000Z] INFO [rest] ${text}\n` +
  `=== nlp-ms pod ${pod}: follow ended (kubectl exit 0) at 2026-12-03T11:41:30.000Z ===\n`;
const replacedSuffix = (files: number) => ` ; ${files} replaced-pod log file(s)`;
const REPLACED_META = /^logs of pods replaced during the run: .*$/m;

/** Writes the saved files (later name first, so the order the capture uses is the name, not the write). */
function withSavedLogs(files: Record<string, string>): (work: string) => void {
  return (work) => {
    fs.mkdirSync(path.join(work, SAVED_DIR));
    for (const name of Object.keys(files).sort().reverse()) fs.writeFileSync(path.join(work, SAVED_DIR, name), files[name]);
  };
}

describe('capture_nlp_ms_pod_log: logs of pods a test replaced during the run', () => {
  const twoSaved = { [SAVED_FIRST]: savedLog('nlp-ms-old-1'), [SAVED_SECOND]: savedLog('nlp-ms-old-2'), 'notes.txt': 'not a log\n' };

  test('copies every saved *.log, in save order, into nlp-ms-replaced-pods.log, counts them, and leaves the saved files as they were', () => {
    const result = runCapture({ env: { NLP_MS_REPLACED_POD_LOG_DIR: SAVED_DIR }, prepare: withSavedLogs(twoSaved) });

    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + replacedSuffix(2));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta', REPLACED_FILE]);
    expect(readPublished(result, REPLACED_FILE)).toBe(savedLog('nlp-ms-old-1') + savedLog('nlp-ms-old-2'));
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(
      /^logs of pods replaced during the run: 2 file\(s\), 6 lines, in nlp-ms-replaced-pods\.log$/m
    );
    expect(readPublished(result, 'nlp-ms-pod.log')).toBe(expectedLog('nlp-ms-pod-aaa', 5));
    for (const [name, text] of Object.entries(twoSaved)) {
      expect(fs.readFileSync(path.join(result.work, SAVED_DIR, name), 'utf-8'), `${name} unchanged`).toBe(text);
    }
    expect(uploadSet(result.work).map((file) => path.basename(file)).sort()).toEqual([...ARTIFACT_FILES].sort());
  });

  test.each(CREDENTIAL_NAMES)('a saved log that holds the %s value is withheld, and nothing else', (name) => {
    const result = runCapture({
      env: { NLP_MS_REPLACED_POD_LOG_DIR: SAVED_DIR },
      prepare: withSavedLogs({ [SAVED_FIRST]: savedLog('nlp-ms-old-1', `token=${CREDENTIALS[name]}`) }),
    });

    expectContained(result);
    expectFixedOutput(result, captured(5, 1) + replacedSuffix(1) + withheldSuffix(1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
    expectNoCredentialValues(result);
  });

  test("a saved log's transient-looking text stays in the artifact, never in the runner's output", () => {
    const result = runCapture({
      env: { NLP_MS_REPLACED_POD_LOG_DIR: SAVED_DIR },
      prepare: withSavedLogs({ [SAVED_FIRST]: savedLog('nlp-ms-old-1', 'copilot API error: Forbidden') }),
    });

    expectFixedOutput(result, captured(5, 1) + replacedSuffix(1));
    expect(readPublished(result, REPLACED_FILE)).toContain('copilot API error: Forbidden');
  });

  test('an empty directory: no pod was replaced, no file, and the status line is the one it was before', () => {
    const result = runCapture({ env: { NLP_MS_REPLACED_POD_LOG_DIR: SAVED_DIR }, prepare: withSavedLogs({}) });

    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    expect(publishedNames(result)).toEqual(['capture-stderr', 'nlp-ms-pod.log', 'nlp-ms-pod.meta']);
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(
      /^logs of pods replaced during the run: none saved \(no test replaced the nlp-ms pod\)$/m
    );
  });

  test.each([
    ['empty', ''],
    ['not a directory', 'no-such-directory'],
  ])('a variable that is set but %s: the metadata says the logs were not kept', (_label, value) => {
    const result = runCapture({ env: { NLP_MS_REPLACED_POD_LOG_DIR: value } });

    expectContained(result);
    expectFixedOutput(result, captured(5, 1));
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(
      /^logs of pods replaced during the run: not kept \(NLP_MS_REPLACED_POD_LOG_DIR is not a directory\)$/m
    );
  });

  test('an unset variable (a capture outside the runner) adds nothing at all', () => {
    const result = runCapture({ env: { NLP_MS_REPLACED_POD_LOG_DIR: undefined } });

    expectFixedOutput(result, captured(5, 1));
    expect(readPublished(result, 'nlp-ms-pod.meta')).not.toMatch(REPLACED_META);
  });

  test('the copy fails: no replaced-pod file, the metadata says so, no diagnostic in the output, returns 0', () => {
    const result = runCapture({
      env: { NLP_MS_REPLACED_POD_LOG_DIR: SAVED_DIR, STUB_CAT_FAIL: '1' },
      prepare: withSavedLogs(twoSaved),
    });

    expectContained(result, 0);
    expectFixedOutput(result, captured(5, 1));
    expect(publishedNames(result)).not.toContain(REPLACED_FILE);
    expect(readPublished(result, 'nlp-ms-pod.meta')).toMatch(
      /^logs of pods replaced during the run: 2 file\(s\) saved but not copied$/m
    );
    expect(fs.readdirSync(result.work, { recursive: true }).map(String).filter((f) => f.includes('.partial'))).toEqual([]);
  });
});

// ── the call site (an addition to the 2.1 case list: a function nobody calls satisfies every case above) ──

describe('run-integration-tests.sh Step 3b call site', () => {
  test('calls the capture once, inside the failure branch, after the unchanged 500-line dump', () => {
    const lines = fs.readFileSync(RUNNER_PATH, 'utf-8').split('\n');
    const indexesWhere = (test: (line: string, i: number) => boolean) =>
      lines.map((line, i) => (test(line, i) ? i : -1)).filter((i) => i >= 0);

    const [dump] = indexesWhere((line) => line.trim() === DUMP_LINE);
    expect(dump, 'the existing 500-line dump line').toBeDefined();
    const branchStart = indexesWhere((line, i) => i < dump && line === 'if [[ $EXIT_CODE -ne 0 ]]; then').pop();
    const [branchEnd] = indexesWhere((line, i) => i > dump && line === 'fi');
    expect(branchStart, 'the failure branch holding the dump').toBeDefined();

    const callSites = indexesWhere((line) => new RegExp(`^${FUNCTION_NAME}( \\|\\| true)?$`).test(line.trim()));
    expect(callSites, `calls of ${FUNCTION_NAME}`).toHaveLength(1);
    expect(callSites[0]).toBeGreaterThan(dump);
    expect(callSites[0]).toBeLessThan(branchEnd);
  });
});

// GitHub issue #305 (design D2): the runner owns the directory the redeploy helper saves into. It is created and
// exported before the tests, and removed after Step 3b whatever the result, because what it holds is unscreened.
describe('run-integration-tests.sh: the directory for replaced pods\' logs', () => {
  const CREATE = 'NLP_MS_REPLACED_POD_LOG_DIR=$(mktemp -d "$PWD/tmp/nlp-ms-replaced-pod-logs.XXXXXX" 2>/dev/null) || NLP_MS_REPLACED_POD_LOG_DIR=""';
  const EXPORT = 'export NLP_MS_REPLACED_POD_LOG_DIR';
  const REMOVE = 'if [[ -n "$NLP_MS_REPLACED_POD_LOG_DIR" ]]; then rm -rf "$NLP_MS_REPLACED_POD_LOG_DIR" 2>/dev/null || true; fi';
  const lines = fs.readFileSync(RUNNER_PATH, 'utf-8').split('\n');
  const only = (text: string) => {
    const found = lines.map((line, i) => (line === text ? i : -1)).filter((i) => i >= 0);
    expect(found, text).toHaveLength(1);
    return found[0];
  };

  test('is created and exported once, after the common test env exports and before the tests run', () => {
    const create = only(CREATE);
    expect(only(EXPORT)).toBe(create + 1);
    expect(create).toBeGreaterThan(only('export NLP_MS_AUTH_TOKEN="${TEST_AUTH_TOKEN}"'));
    expect(create).toBeLessThan(only('# ── Step 3: Run tests ──────────────────────────────────────────────────────'));
  });

  test('is removed once, after the failure branch has captured, outside it so a green run removes it too', () => {
    const branchStart = only('if [[ $EXIT_CODE -ne 0 ]]; then');
    const branchEnd = lines.findIndex((line, i) => i > branchStart && line === 'fi');
    expect(lines.slice(branchStart, branchEnd).map((line) => line.trim())).toContain('capture_kb_ingest_job_logs');
    expect(only(REMOVE)).toBeGreaterThan(branchEnd);
  });

  test.each([
    ['with ./tmp present, it is a new empty directory under ./tmp', true],
    ['without ./tmp, it is empty and the runner goes on under set -e', false],
  ])('%s', (_label, haveTmp) => {
    const work = newWorkDir();
    if (!haveTmp) fs.rmSync(path.join(work, 'tmp'), { recursive: true });
    const result = spawnSync(BASH, ['-c', ['set -e', CREATE, EXPORT, 'printf "%s" "$NLP_MS_REPLACED_POD_LOG_DIR"', ''].join('\n')], {
      cwd: work,
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '' },
    });
    expect(result.status).toBe(0);
    if (haveTmp) {
      expect(path.dirname(result.stdout)).toBe(fs.realpathSync(path.join(work, 'tmp')));
      expect(fs.readdirSync(result.stdout)).toEqual([]);
    } else {
      expect(result.stdout).toBe('');
    }
  });
});
