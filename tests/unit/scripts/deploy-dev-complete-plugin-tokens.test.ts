/**
 * Unit Test: the two agentic-tools plugin tokens scripts/deploy-dev-complete.sh gives the dev cluster (GitHub issue #640,
 * OpenSpec change generate-dev-plugin-tokens).
 *
 * The script wrote two fixed strings, published in the repository, as `plugin-server-token` and `plugin-worker-token` whenever
 * NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN were unset. The server token lets its holder run any
 * plugin tool as the plugin's ServiceAccount. select_plugin_tokens now chooses each token, like select_dispatch_token_secret
 * does for the dispatch secret (GitHub issue #426), in this order:
 *  1. its variable set and not empty: used as it is (the person chose it);
 *  2. the nlp-ms-secrets Secret in the cluster already holds a value that the plugin accepts (packages/agentic-tools/src/auth.ts:
 *     one line of 32 or more visible ASCII characters) and that is not one of the two old public strings: kept, so a redeploy
 *     changes nothing;
 *  3. otherwise a new `openssl rand -hex 32` (64 hex characters). That includes a cluster still holding an old string: the
 *     first redeploy replaces it, once.
 * The two tokens always differ and always pass the plugin's rule, whatever mix of override, kept and generated values comes out.
 * It stops (returns 1) when the cluster Secret cannot be read, unless both variables are set, and when openssl cannot make a
 * value that differs from the other token. It never prints a token. It restarts nothing (GitHub #639 is closed as not planned):
 * it sets PLUGIN_TOKENS_CHANGED=1 when it replaced a value the cluster held, and report_plugin_tokens_changed prints the two
 * commands that restart the plugin and then the server.
 *
 * The script's own text of the functions runs in bash with stub `kubectl` and `openssl` first on PATH. No cluster is reached and
 * every value here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, extractBashFunction, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { dummyValue, Env, REPO_ROOT, Run, runScriptFunctions } from '../ci/_helpers/ai-key-provider-cases';

const SCRIPT_PATH = 'scripts/deploy-dev-complete.sh';
const FUNCTIONS = ['plugin_token_acceptable', 'is_old_plugin_token', 'read_cluster_secret_key', 'generate_plugin_token', 'choose_plugin_token', 'select_plugin_tokens', 'report_plugin_tokens_changed'];
const SERVER = 'NLP_MS_DEV_PLUGIN_SERVER_TOKEN';
const WORKER = 'NLP_MS_DEV_PLUGIN_WORKER_TOKEN';
const GENERATED = /^[0-9a-f]{64}$/;
/** The two strings the script used to write (public in the repository): replaced on the first redeploy, never a default. */
const OLD_STRINGS = ['dev-only-plugin-server-token-0123456789abcdef', 'dev-only-plugin-worker-token-0123456789abcdef'];

/** A made-up token of exactly `length` visible ASCII characters, built from a label so that no token-looking literal is in this file. */
const token = (label: string, length = 40): string => `${dummyValue(label)}-${'0123456789abcdef'.repeat(4)}`.slice(0, length).padEnd(length, 'z');
const b64 = (text: string): string => Buffer.from(text).toString('base64');
const hex64 = (digit: string): string => digit.repeat(64);
const VALID_SERVER = token('cluster-server');
const VALID_WORKER = token('cluster-worker');

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'deploy-dev-plugin-tokens-tests'); // tmp/ is git-ignored
let suiteDir: string;
let stubs: string;

/**
 * The cluster's answers to `kubectl get secret nlp-ms-secrets --ignore-not-found -o jsonpath={.data.plugin-<kind>-token}`, as the
 * real kubectl gives them: a Secret or key that is not there gives exit 0 and no output with --ignore-not-found (NotFound with exit
 * 1 without it), and any other failure (STUB_KUBECTL_FAIL, or one key's STUB_<KIND>_READ_FAIL) exit 1. The same for the plugin's
 * Deployment (`get deployment nlp-ms-stack-agentic-tools`: named when STUB_PLUGIN_DEPLOYMENT is set, fails with
 * STUB_DEPLOYMENT_READ_FAIL). Every call is recorded.
 */
const KUBECTL_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${STUB_CALLS:-/dev/null}"
case "$*" in
  *"get deployment nlp-ms-stack-agentic-tools"*)
    if [ -n "\${STUB_KUBECTL_FAIL:-}" ] || [ -n "\${STUB_DEPLOYMENT_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    case "$*" in *--ignore-not-found*) ;; *) echo 'Error from server (NotFound)' >&2; exit 1 ;; esac
    if [ -n "\${STUB_PLUGIN_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms-stack-agentic-tools; fi
    exit 0 ;;
esac
case "$*" in
  *"get secret nlp-ms-secrets"*"{.data.plugin-server-token}"*) kind=SERVER ;;
  *"get secret nlp-ms-secrets"*"{.data.plugin-worker-token}"*) kind=WORKER ;;
  *) echo 'Error from server (NotFound)' >&2; exit 1 ;;
esac
fail="STUB_\${kind}_READ_FAIL"
if [ -n "\${STUB_KUBECTL_FAIL:-}" ] || [ -n "\${!fail:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
case "$*" in
  *--ignore-not-found*) ;;
  *) echo 'Error from server (NotFound)' >&2; exit 1 ;;
esac
value="STUB_\${kind}_B64"
if [ "\${!value+set}" = set ]; then printf %s "\${!value}"; fi
exit 0
`;

/**
 * \`openssl rand -hex 32\`, recorded. STUB_OPENSSL_FAIL makes it fail; STUB_OPENSSL_SEQUENCE (space-separated values) makes call
 * n print the nth value, the last one again after that, and exit with STUB_OPENSSL_EXIT (0 unless set: a failed run that still printed
 * a value, review CR-004), and print it padded with two spaces on each side when STUB_OPENSSL_PAD is set; without either it is the real
 * openssl.
 */
const OPENSSL_STUB = `#!/usr/bin/env bash
printf 'openssl %s\\n' "$*" >> "\${STUB_OPENSSL_CALLS:-/dev/null}"
if [ -n "\${STUB_OPENSSL_FAIL:-}" ]; then exit 1; fi
if [ -n "\${STUB_OPENSSL_SEQUENCE:-}" ]; then
  n=$(cat "$STUB_OPENSSL_COUNTER" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_OPENSSL_COUNTER"
  read -r -a values <<< "$STUB_OPENSSL_SEQUENCE"
  i=$((n - 1)); if [ "$i" -ge "\${#values[@]}" ]; then i=$((\${#values[@]} - 1)); fi
  if [ -n "\${STUB_OPENSSL_PAD:-}" ]; then echo "  \${values[$i]}  "; else echo "\${values[$i]}"; fi
  exit "\${STUB_OPENSSL_EXIT:-0}"
fi
PATH="$STUB_REAL_PATH" exec openssl "$@"
`;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  stubs = path.join(suiteDir, 'stubs');
  fs.mkdirSync(stubs);
  writeExecutable(path.join(stubs, 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(stubs, 'openssl'), OPENSSL_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

interface Selection extends Run {
  server: string | undefined;
  worker: string | undefined;
  changed: string | undefined;
  /** The kubectl calls, each as the one line of arguments the stub recorded. */
  kubectl: string[];
  /** How many times openssl was called. */
  openssl: number;
}

const PRELUDE = ['set -euo pipefail', 'log_ok() { echo "[OK] $*"; }', 'log_warn() { echo "[WARN] $*"; }', 'log_error() { echo "[ERROR] $*"; }'];

/** The lines a case's calls file holds, none when there is no file. */
const lines = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean) : []);

/** Run `call` (bash) after the functions under test, with only `env` set; each case has its own folder for what the stubs record. */
function runCase(call: string[], env: Env): { run: Run; kubectl: string[]; openssl: number } {
  const caseDir = fs.mkdtempSync(path.join(suiteDir, 'case-'));
  const kubectl = path.join(caseDir, 'kubectl-calls');
  const openssl = path.join(caseDir, 'openssl-calls');
  const run = runScriptFunctions({
    scriptPath: SCRIPT_PATH,
    functions: FUNCTIONS,
    prelude: PRELUDE,
    call,
    env: {
      PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}`,
      STUB_REAL_PATH: process.env.PATH ?? '',
      STUB_CALLS: kubectl,
      STUB_OPENSSL_CALLS: openssl,
      STUB_OPENSSL_COUNTER: path.join(caseDir, 'openssl-count'),
      ...env,
    },
  });
  return { run, kubectl: lines(kubectl), openssl: lines(openssl).length };
}

/** Run select_plugin_tokens; the tokens it chose are the `server=` and `worker=` lines of the output. */
function select(env: Env = {}): Selection {
  const { run, kubectl, openssl } = runCase(
    ['select_plugin_tokens || exit 1', 'echo "server=${PLUGIN_SERVER_TOKEN_VALUE:-}"', 'echo "worker=${PLUGIN_WORKER_TOKEN_VALUE:-}"', 'echo "changed=${PLUGIN_TOKENS_CHANGED:-unset}"'],
    env
  );
  const field = (name: string): string | undefined => run.output.split('\n').find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1);
  return { ...run, server: field('server'), worker: field('worker'), changed: field('changed'), kubectl, openssl };
}

/** The tokens the cluster's Secret holds, as the stub answers them (base64, as the API gives them). */
const cluster = (server?: string, worker?: string): Env => ({
  ...(server === undefined ? {} : { STUB_SERVER_B64: b64(server) }),
  ...(worker === undefined ? {} : { STUB_WORKER_B64: b64(worker) }),
});

/** A token is printed on its own value line and nowhere else: not in a log line, not in an error. */
function expectPrintedOnce(run: Selection, ...tokens: Array<string | undefined>): void {
  for (const value of tokens) expect(run.output.split(value as string)).toHaveLength(2);
}

describe('deploy-dev-complete.sh select_plugin_tokens: the dev plugin tokens (GitHub issue #640)', () => {
  test('unset, and none in the cluster: two generated 64-hex tokens that differ and are not old strings, printed only on their value lines, nothing restarted', () => {
    const run = select();

    expect(run.status).toBe(0);
    expect(run.server).toMatch(GENERATED);
    expect(run.worker).toMatch(GENERATED);
    expect(run.worker).not.toBe(run.server);
    expect(OLD_STRINGS).not.toContain(run.server);
    expect(OLD_STRINGS).not.toContain(run.worker);
    expectPrintedOnce(run, run.server, run.worker);
    expect(run.changed).toBe('0');
    expect(run.output).not.toContain('[WARN]');
    expect(run.kubectl.every((call) => call.startsWith('--namespace nlp-ms get '))).toBe(true); // reads, nothing else: no restart
  });

  test('two runs generate different tokens', () => {
    const first = select();
    const second = select();

    expect([first.status, second.status]).toEqual([0, 0]);
    expect(second.server).not.toBe(first.server);
    expect(second.worker).not.toBe(first.worker);
  });

  test.each([
    ['the server variable', { [SERVER]: token('chosen-server') }, 'server'],
    ['the worker variable', { [WORKER]: token('chosen-worker') }, 'worker'],
  ] as Array<[string, Env, 'server' | 'worker']>)('only %s set: it is used as it is, and the other token is generated and different', (_name, env, which) => {
    const run = select(env);
    const [chosen, other] = which === 'server' ? [run.server, run.worker] : [run.worker, run.server];

    expect(run.status).toBe(0);
    expect(chosen).toBe(Object.values(env)[0]);
    expect(other).toMatch(GENERATED);
    expect(other).not.toBe(chosen);
  });

  test('both variables set: used as they are, even when they are old strings (the person chose them) and when the cluster holds other valid values', () => {
    const chosen = select({ [SERVER]: token('chosen-server'), [WORKER]: token('chosen-worker'), ...cluster(VALID_SERVER, VALID_WORKER) });
    const old = select({ [SERVER]: OLD_STRINGS[0], [WORKER]: OLD_STRINGS[1] });

    expect([chosen.server, chosen.worker]).toEqual([token('chosen-server'), token('chosen-worker')]);
    expect([old.server, old.worker]).toEqual(OLD_STRINGS);
    expect(chosen.openssl).toBe(0);
  });

  test('an empty variable counts as unset', () => {
    const run = select({ [SERVER]: '', [WORKER]: '' });

    expect(run.server).toMatch(GENERATED);
    expect(run.worker).toMatch(GENERATED);
  });

  test('two valid tokens in the cluster are kept as they are: openssl is not called, nothing is announced, and a redeploy changes nothing', () => {
    const run = select(cluster(VALID_SERVER, VALID_WORKER));

    expect(run.status).toBe(0);
    expect([run.server, run.worker]).toEqual([VALID_SERVER, VALID_WORKER]);
    expect(run.openssl).toBe(0);
    expect(run.changed).toBe('0');
    expect(run.output).not.toContain('[WARN]');
    expect(run.output).toContain('kept the one in the cluster');
    expectPrintedOnce(run, VALID_SERVER, VALID_WORKER);
  });

  test('a trailing newline in the cluster value is dropped by the read, and the value is still kept: nothing changed', () => {
    const run = runCase(['select_plugin_tokens', 'echo "server=$PLUGIN_SERVER_TOKEN_VALUE changed=$PLUGIN_TOKENS_CHANGED"'], { STUB_SERVER_B64: b64(`${VALID_SERVER}\n`), STUB_WORKER_B64: b64(VALID_WORKER) }).run;

    expect(run.output).toContain(`server=${VALID_SERVER} changed=0`);
  });

  test.each([
    ['only the server token', cluster(VALID_SERVER), 'server'],
    ['only the worker token', cluster(undefined, VALID_WORKER), 'worker'],
  ] as Array<[string, Env, 'server' | 'worker']>)('the cluster holds %s: it is kept and the other is generated, different from it, and nothing counts as changed', (_name, env, which) => {
    const run = select(env);
    const [kept, made] = which === 'server' ? [run.server, run.worker] : [run.worker, run.server];

    expect(run.status).toBe(0);
    expect(kept).toBe(which === 'server' ? VALID_SERVER : VALID_WORKER);
    expect(made).toMatch(GENERATED);
    expect(made).not.toBe(kept);
    expect(run.changed).toBe('0');
    expect(run.openssl).toBe(1);
  });

  // A value the plugin refuses (packages/agentic-tools/src/auth.ts: after trimming, 32 or more visible ASCII characters) is not
  // kept: the plugin would crash-loop on it. Nor is one that is not a single line, or that has a space at an end (the plugin
  // trims it, but validate_secret_entries refuses it, and a value is kept only when that check passes). Each is replaced.
  test.each([
    ['31 characters', token('short', 31)],
    ['a space inside', `${token('spaced').slice(0, 20)} ${token('spaced').slice(20)}`],
    ['a tab inside', `${token('tabbed').slice(0, 20)}\t${token('tabbed').slice(20)}`],
    ['a non-ASCII character', `${token('accent').slice(0, 20)}é${token('accent').slice(20)}`],
    ['a line break between two valid lines', `${token('first')}\n${token('second')}`],
    ['a leading space', ` ${token('lead')}`],
  ])('the cluster holds a value that is not 32 or more visible ASCII characters on one line (%s), in either key: replaced by a generated one, announced, never printed', (_name, bad) => {
    for (const env of [cluster(bad, VALID_WORKER), cluster(VALID_SERVER, bad)]) {
      const run = select(env);
      const [replaced, kept] = env.STUB_SERVER_B64 === b64(bad) ? [run.server, run.worker] : [run.worker, run.server];

      expect(run.status).toBe(0);
      expect(replaced).toMatch(GENERATED);
      expect(kept).toBe(env.STUB_SERVER_B64 === b64(bad) ? VALID_WORKER : VALID_SERVER);
      expect(run.changed).toBe('1');
      expect(run.output).toContain('[WARN]');
      expect(run.output).toContain('replacing');
      expect(run.output).not.toContain(bad.slice(0, 20));
    }
  });

  // Review CR-002 and CR-003: bytes that decode from base64 but are not UTF-8 text are a value the plugin refuses (it reads its token as
  // text), not a failed read: they are replaced like any other refused value, and the script goes on, in both scripts. A NUL byte is
  // the one that a bash variable cannot hold: a command substitution drops it, so without a check the rest (32 or more visible
  // characters) would pass for a token and be written back as what the cluster holds.
  test.each([
    ['0xff between valid characters', Buffer.concat([Buffer.from(token('binary').slice(0, 20)), Buffer.from([0xff, 0xfe]), Buffer.from(token('binary').slice(20))])],
    ['a lone continuation byte at the end', Buffer.concat([Buffer.from(token('binary')), Buffer.from([0x80])])],
    ['a NUL between valid characters', Buffer.concat([Buffer.from(token('binary').slice(0, 20)), Buffer.from([0x00]), Buffer.from(token('binary').slice(20))])],
    ['a NUL at the end', Buffer.concat([Buffer.from(token('binary')), Buffer.from([0x00])])],
    ['a lone NUL', Buffer.from([0x00])],
  ])('the cluster holds bytes that are not text (not UTF-8, or a NUL) (%s), in either key: replaced by a generated one, announced, not a failed read', (_name, bytes) => {
    for (const env of [{ STUB_SERVER_B64: bytes.toString('base64'), STUB_WORKER_B64: b64(VALID_WORKER) }, { STUB_SERVER_B64: b64(VALID_SERVER), STUB_WORKER_B64: bytes.toString('base64') }]) {
      const run = select(env);
      const badIsServer = env.STUB_SERVER_B64 === bytes.toString('base64');

      expect(run.status).toBe(0);
      expect(badIsServer ? run.server : run.worker).toMatch(GENERATED);
      expect(badIsServer ? run.worker : run.server).toBe(badIsServer ? VALID_WORKER : VALID_SERVER);
      expect(run.changed).toBe('1');
      expect(run.output).toContain('replacing');
      expect(run.output).not.toContain(token('binary').slice(0, 20));
    }
  });

  test('an empty value in the cluster is not a value: generated, and nothing was replaced', () => {
    const run = select({ STUB_SERVER_B64: '', STUB_WORKER_B64: '' });

    expect(run.server).toMatch(GENERATED);
    expect(run.changed).toBe('0');
  });

  test.each([
    ['server string in the server key', OLD_STRINGS[0], VALID_WORKER],
    ['worker string in the worker key', VALID_SERVER, OLD_STRINGS[1]],
    ['worker string in the server key', OLD_STRINGS[1], VALID_WORKER],
    ['server string in the worker key', VALID_SERVER, OLD_STRINGS[0]],
    ['both, as the old script wrote them', OLD_STRINGS[0], OLD_STRINGS[1]],
  ])('the cluster still holds the old strings (%s): replaced by a generated value, announced, and the old string is never printed', (_name, server, worker) => {
    const run = select(cluster(server, worker));

    expect(run.status).toBe(0);
    const pairs: Array<[string, string | undefined]> = [[server, run.server], [worker, run.worker]];
    for (const [held, chosen] of pairs) {
      if (OLD_STRINGS.includes(held)) expect(chosen).toMatch(GENERATED);
      else expect(chosen).toBe(held); // the other one was valid: kept
    }
    expect(run.worker).not.toBe(run.server);
    expect(run.changed).toBe('1');
    expect(run.output).toContain('[WARN]');
    for (const old of OLD_STRINGS) expect(run.output).not.toContain(old);
  });

  test('the cluster holds the same valid value in both keys (a hand edit): the server token is kept, the worker token is generated, and they differ', () => {
    const run = select(cluster(VALID_SERVER, VALID_SERVER));

    expect(run.status).toBe(0);
    expect(run.server).toBe(VALID_SERVER);
    expect(run.worker).toMatch(GENERATED);
    expect(run.changed).toBe('1');
  });

  test.each([
    ['the worker variable equals the server token the cluster holds', { [WORKER]: VALID_SERVER, ...cluster(VALID_SERVER, VALID_WORKER) }, 'server'],
    ['the server variable equals the worker token the cluster holds', { [SERVER]: VALID_WORKER, ...cluster(VALID_SERVER, VALID_WORKER) }, 'worker'],
  ] as Array<[string, Env, 'server' | 'worker']>)('%s: the variable is used as it is and the cluster value is not reused for the other token (a generated one replaces it)', (_name, env, replaced) => {
    const run = select(env);

    expect(run.status).toBe(0);
    expect(run.server).not.toBe(run.worker);
    expect(replaced === 'server' ? run.server : run.worker).toMatch(GENERATED);
    expect(replaced === 'server' ? run.worker : run.server).toBe(Object.values(env)[0]);
  });

  // Two generated values can never be equal: a value equal to the other token is made again, and stopped on after three tries.
  test('openssl repeats the server token the cluster holds: the worker token is made again and differs from it', () => {
    const server = hex64('a');
    const run = select({ ...cluster(server), STUB_OPENSSL_SEQUENCE: `${server} ${hex64('b')}` });

    expect(run.status).toBe(0);
    expect(run.server).toBe(server);
    expect(run.worker).toBe(hex64('b'));
    expect(run.openssl).toBe(2);
  });

  // Review CR-005: the server token is made before the worker value the cluster holds is looked at. If openssl made it equal to that value
  // (a one in 2^256 chance, reached here with a stub), the worker value is no longer reusable and the worker token is made new too: the
  // pair stays two different valid tokens, and the cost is a worker rotation that was not needed, which counts as changed.
  test('openssl makes the server token equal to the worker value the cluster holds: that value is not reused, the worker token is made new, and the pair is two different valid tokens', () => {
    const worker = hex64('a');
    const run = select({ ...cluster(undefined, worker), STUB_OPENSSL_SEQUENCE: `${worker} ${hex64('b')}` });

    expect(run.status).toBe(0);
    expect([run.server, run.worker]).toEqual([worker, hex64('b')]);
    expect(run.changed).toBe('1');
    expect(run.openssl).toBe(2);
  });

  // Whitespace around what openssl prints is not a token: only trailing line feeds are dropped, in both scripts.
  test('openssl prints a valid token padded with spaces: it is not accepted, and the script stops with the error', () => {
    const run = select({ STUB_OPENSSL_SEQUENCE: `${hex64('a')} ${hex64('b')}`, STUB_OPENSSL_PAD: '1' });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('openssl rand -hex 32');
    expect(run.server).toBeUndefined();
  });

  test('openssl keeps repeating the other token: it stops with an error, before any value is printed, and says nothing of the value', () => {
    const server = hex64('a');
    const run = select({ ...cluster(server), STUB_OPENSSL_SEQUENCE: server });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('worker token');
    expect(run.output).not.toContain(server);
    expect(run.worker).toBeUndefined();
  });

  test('nothing in the cluster and an openssl that repeats one value: the two generated tokens are never equal, so it stops', () => {
    const run = select({ STUB_OPENSSL_SEQUENCE: hex64('c') });

    expect(run.status).toBe(1);
    expect(run.output).not.toContain(hex64('c'));
    expect(run.server).toBeUndefined();
  });

  test.each([
    ['fails', { STUB_OPENSSL_FAIL: '1' }],
    ['prints something that is not hex', { STUB_OPENSSL_SEQUENCE: 'oops nope' }],
    ['prints 63 hex characters', { STUB_OPENSSL_SEQUENCE: `${'a'.repeat(63)} ${'b'.repeat(63)}` }],
    ['prints 64 characters that are not all hex', { STUB_OPENSSL_SEQUENCE: `${'g'.repeat(64)} ${'h'.repeat(64)}` }],
  ])('openssl %s: it stops with an error that names openssl rand -hex 32 and both variables, and prints no token', (_name, env) => {
    const run = select(env);

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('openssl rand -hex 32');
    expect(run.output).toContain(SERVER);
    expect(run.output).toContain(WORKER);
    expect(run.server).toBeUndefined();
  });

  // Review CR-004: what a failed openssl printed is not randomness, even when it has the shape of a token.
  test('openssl prints a valid-looking token and exits non-zero: it is not accepted, the script stops with the error, and prints no token', () => {
    const run = select({ STUB_OPENSSL_SEQUENCE: `${hex64('d')} ${hex64('e')}`, STUB_OPENSSL_EXIT: '1' });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('openssl rand -hex 32');
    expect(run.output).not.toContain(hex64('d'));
    expect(run.server).toBeUndefined();
  });

  test('an openssl that cannot work is not needed when both tokens are kept or chosen', () => {
    expect(select({ STUB_OPENSSL_FAIL: '1', ...cluster(VALID_SERVER, VALID_WORKER) }).status).toBe(0);
    expect(select({ STUB_OPENSSL_FAIL: '1', [SERVER]: token('chosen-server'), [WORKER]: token('chosen-worker') }).status).toBe(0);
  });

  // Reading the cluster. A Secret or key that is not there is not a failure (--ignore-not-found, covered above); any other
  // failure stops the script, because generating a value over one that may be good would rotate a live credential.
  test.each([
    ['kubectl fails', { STUB_KUBECTL_FAIL: '1' }],
    ['kubectl fails for the worker key only', { STUB_WORKER_READ_FAIL: '1', ...cluster(VALID_SERVER) }],
    ['the server value is not base64', { STUB_SERVER_B64: '%%%not-base64%%%' }],
    ['the worker value is not base64', { STUB_WORKER_B64: '%%%not-base64%%%' }],
  ])('the cluster Secret cannot be read (%s): it stops with an error that names both variables, never generates a value, and prints no token', (_name, env) => {
    const run = select(env);

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain(SERVER);
    expect(run.output).toContain(WORKER);
    expect(run.output).not.toContain('generated');
    expect(run.openssl).toBe(0);
    expect(run.server).toBeUndefined();
  });

  test('the cluster Secret cannot be read and one variable is set: the other token still needs the cluster, so it stops', () => {
    const run = select({ STUB_KUBECTL_FAIL: '1', [SERVER]: token('chosen-server') });

    expect(run.status).toBe(1);
    expect(run.openssl).toBe(0);
  });

  test('the cluster Secret cannot be read and both variables are set: they are used, and the tokens count as changed (it is not known that they did not)', () => {
    const run = select({ STUB_KUBECTL_FAIL: '1', [SERVER]: token('chosen-server'), [WORKER]: token('chosen-worker') });

    expect(run.status).toBe(0);
    expect([run.server, run.worker]).toEqual([token('chosen-server'), token('chosen-worker')]);
    expect(run.changed).toBe('1');
  });

  // PLUGIN_TOKENS_CHANGED: the running plugin and server read their tokens when their pods started, so a value that differs from
  // the cluster's reaches them only after a restart. Kept and first-time values change nothing; replaced and chosen ones do.
  test.each([
    ['generated, none in the cluster (a first deploy: no pod to restart)', {}, '0'],
    ['both kept', cluster(VALID_SERVER, VALID_WORKER), '0'],
    ['one kept, one generated for a key the cluster had no value for', cluster(VALID_SERVER), '0'],
    ['an old string replaced', cluster(OLD_STRINGS[0], VALID_WORKER), '1'],
    ['a value the plugin refuses replaced', cluster(token('short', 31), VALID_WORKER), '1'],
    ['chosen by the server variable and different from the cluster', { [SERVER]: token('chosen-server'), ...cluster(VALID_SERVER, VALID_WORKER) }, '1'],
    ['chosen by the server variable and the same as the cluster', { [SERVER]: VALID_SERVER, ...cluster(VALID_SERVER, VALID_WORKER) }, '0'],
    ['chosen by both variables and the same as the cluster', { [SERVER]: VALID_SERVER, [WORKER]: VALID_WORKER, ...cluster(VALID_SERVER, VALID_WORKER) }, '0'],
    ['chosen by the worker variable, none in the cluster', { [WORKER]: token('chosen-worker') }, '0'],
    ['the server kept and the worker variable different from the cluster', { [WORKER]: token('chosen-worker'), ...cluster(VALID_SERVER, VALID_WORKER) }, '1'],
    ['the same valid value in both keys: the worker token is made new', cluster(VALID_SERVER, VALID_SERVER), '1'],
    ['the worker variable equals the server value of the cluster: the server token is made new', { [WORKER]: VALID_SERVER, ...cluster(VALID_SERVER, VALID_WORKER) }, '1'],
    ['the server variable equals the worker value of the cluster: the worker token is made new', { [SERVER]: VALID_WORKER, ...cluster(VALID_SERVER, VALID_WORKER) }, '1'],
    ['the cluster cannot be read and both variables are set (it is not known that nothing changed)', { STUB_KUBECTL_FAIL: '1', [SERVER]: token('chosen-server'), [WORKER]: token('chosen-worker') }, '1'],
  ] as Array<[string, Env, string]>)('PLUGIN_TOKENS_CHANGED is %s -> %s', (_name, env, changed) => {
    expect(select(env).changed).toBe(changed);
  });

  // The Secret held no value for a token: if the plugin's Deployment exists, its pod has another one (the Secret was deleted, or
  // lost the keys in a helm rollback), and the value chosen now is another again, so the tokens count as changed. A first deploy
  // has no Deployment. A failed read of it counts as "exists": a notice does no harm.
  test.each([
    ['none in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1' }, '1'],
    ['only the server token in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1', ...cluster(VALID_SERVER) }, '1'],
    ['only the worker token in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1', ...cluster(undefined, VALID_WORKER) }, '1'],
    ['an empty value in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1', STUB_SERVER_B64: '', STUB_WORKER_B64: b64(VALID_WORKER) }, '1'],
    ['both variables set, none in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1', [SERVER]: token('chosen-server'), [WORKER]: token('chosen-worker') }, '1'],
    ['none in the cluster, no plugin deployment (a first deploy)', {}, '0'],
    ['none in the cluster, the plugin deployment cannot be read', { STUB_DEPLOYMENT_READ_FAIL: '1' }, '1'],
    ['both valid in the cluster, the plugin deployment exists: kept', { STUB_PLUGIN_DEPLOYMENT: '1', ...cluster(VALID_SERVER, VALID_WORKER) }, '0'],
  ] as Array<[string, Env, string]>)('PLUGIN_TOKENS_CHANGED, the Secret held no token: %s -> %s', (_name, env, changed) => {
    const run = select(env);

    expect(run.status).toBe(0);
    expect(run.changed).toBe(changed);
    expect(run.output.includes('[WARN]')).toBe(changed === '1');
    expect(run.output.includes('nlp-ms-stack-agentic-tools deployment exists')).toBe(changed === '1');
  });

  test('the plugin deployment is read only when a key is empty and nothing else counted as changed', () => {
    const calls = (env: Env): string => select({ STUB_PLUGIN_DEPLOYMENT: '1', ...env }).kubectl.join('\n');

    expect(calls(cluster(VALID_SERVER, VALID_WORKER))).not.toContain('get deployment');
    expect(calls(cluster(OLD_STRINGS[0], VALID_WORKER))).not.toContain('get deployment');
    expect(calls({})).toContain('get deployment nlp-ms-stack-agentic-tools --ignore-not-found -o name');
  });

  test('the script reads each key from the cluster once, and nothing else of the cluster: it restarts nothing', () => {
    const run = select({ ...cluster(OLD_STRINGS[0], OLD_STRINGS[1]) });

    expect(run.kubectl).toHaveLength(2);
    expect(run.kubectl.join('\n')).toContain('{.data.plugin-server-token}');
    expect(run.kubectl.join('\n')).toContain('{.data.plugin-worker-token}');
    expect(run.kubectl.join('\n')).not.toMatch(/rollout|restart|annotate|apply|create|delete/);
  });
});

describe('deploy-dev-complete.sh report_plugin_tokens_changed: what to restart when a token changed (GitHub issue #640)', () => {
  const report = (): Run => runCase(['report_plugin_tokens_changed'], {}).run;

  test('it names the two commands, the plugin first and then the server, what fails until then, and prints no token', () => {
    const run = report();
    const plugin = 'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-stack-agentic-tools';
    const server = 'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms';

    expect(run.status).toBe(0);
    expect(run.output).toContain('[WARN]');
    expect(run.output).toContain(plugin);
    expect(run.output.indexOf(server, run.output.indexOf(plugin) + plugin.length)).toBeGreaterThan(run.output.indexOf(plugin));
    expect(run.output).toContain('401');
    expect(run.output).not.toContain('[ERROR]');
  });
});

describe('deploy-dev-complete.sh: the script uses select_plugin_tokens and keeps no plugin token constant', () => {
  const script = fs.readFileSync(path.join(REPO_ROOT, SCRIPT_PATH), 'utf-8');

  test('it chooses the tokens after the dispatch secret and before it validates and writes the Secret', () => {
    const dispatch = script.indexOf('\nselect_dispatch_token_secret || exit 1\n');
    const plugin = script.indexOf('\nselect_plugin_tokens || exit 1\n');

    expect(dispatch).toBeGreaterThan(-1);
    expect(plugin).toBeGreaterThan(dispatch);
    expect(script.indexOf('\nvalidate_secret_entries || exit 1\n')).toBeGreaterThan(plugin);
    expect(script.indexOf('create secret generic nlp-ms-secrets')).toBeGreaterThan(plugin);
  });

  test('no plugin token has a default: the variables are only read, and the old strings are only in the list of values to replace', () => {
    expect(script).not.toMatch(/NLP_MS_DEV_PLUGIN_(SERVER|WORKER)_TOKEN:-[^}]/); // a `:-` default; `:-}` only reads it
    const withoutList = script.replace(extractBashFunction(script, 'is_old_plugin_token', SCRIPT_PATH), '');
    expect(withoutList).not.toContain('dev-only-plugin');
    for (const old of OLD_STRINGS) expect(extractBashFunction(script, 'is_old_plugin_token', SCRIPT_PATH)).toContain(old);
  });

  test('the notice that a token changed is printed right after the Secret is written and again at the end of the run, and only when one changed', () => {
    const written = script.indexOf('log_ok "Secrets created"');
    const first = script.indexOf('report_plugin_tokens_changed', written);
    const last = script.lastIndexOf('report_plugin_tokens_changed');

    expect(written).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(written);
    expect(last).toBeGreaterThan(script.indexOf('Monitor the server\'s logs'));
    expect((script.match(/if \[\[ "\$\{PLUGIN_TOKENS_CHANGED:-0\}" == 1 \]\]; then\n {2}report_plugin_tokens_changed\n/g) ?? []).length).toBe(2); // both calls are the body of the condition
  });
});
