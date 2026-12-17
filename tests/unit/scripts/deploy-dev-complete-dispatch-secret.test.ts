/**
 * Unit Test: the dispatch signing secret scripts/deploy-dev-complete.sh gives the dev cluster (GitHub issue #426).
 *
 * The script wrote `my-secret-token` as dispatch-token-secret whenever NLP_MS_DISPATCH_TOKEN_SECRET was unset. That is
 * the dev auth token, printed in the docs: a low-entropy constant anybody can guess, which is also easy to copy to a
 * real deployment. select_dispatch_token_secret now decides, in this order:
 *  1. NLP_MS_DISPATCH_TOKEN_SECRET set and not empty: it is used as it is (the person chose it);
 *  2. the nlp-ms-secrets Secret in the cluster already holds a dispatch-token-secret that is not one of the old
 *     constants: it is kept, so a redeploy does not invalidate the confirmation tokens and verdicts already issued;
 *  3. otherwise a new value from `openssl rand -hex 32` (64 hex characters, different on every run). That includes a
 *     cluster still holding an old constant: the first redeploy replaces it, once.
 * It stops (returns 1) when openssl cannot make the value, and never prints the value. It also stops, rather than
 * generate over a Secret it could not read, when `kubectl get secret` fails for a reason other than "not found"
 * (review CR-002 of PR #503). It sets DISPATCH_SECRET_ROTATED=1 when the value it chose differs from the one the
 * running server read at its start (review CR-003): the script then restarts the deployment, because a Secret
 * behind an env var only reaches the container when the pod starts.
 * validate_secret_entries refuses a value kubectl's --from-env-file cannot hold byte for byte (review CR-001).
 * The restart must survive a run that dies between the Secret write and the restart (review CR-005): the restart is
 * recorded in the cluster, as the annotation nlp-ms.dev/restart-pending on the Secret, written with the Secret itself.
 * select_dispatch_token_secret sets DISPATCH_RESTART_PENDING=1 when the value changed (DISPATCH_SECRET_ROTATED), when
 * the Secret already carries that annotation (an earlier run did not finish the restart), when the annotation cannot be
 * read, and when the deployment already exists but the Secret held no value for it (the running pod then has some other
 * value: a Secret that lost the key, or was deleted).
 *
 * The script's own text of the function runs in bash with stub `kubectl` and `openssl` first on PATH. No cluster is
 * reached and every value here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { dummyValue, Env, REPO_ROOT, Run, runScriptFunctions } from '../ci/_helpers/ai-key-provider-cases';

const SCRIPT_PATH = 'scripts/deploy-dev-complete.sh';
const OLD_CONSTANTS = ['my-secret-token', 'dev-dispatch-secret'];
const GENERATED = /^[0-9a-f]{64}$/;
const CHOSEN = dummyValue('chosen');
const IN_CLUSTER = dummyValue('in-cluster');

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'deploy-dev-dispatch-secret-tests'); // tmp/ is git-ignored
let suiteDir: string;
let stubsWithOpenssl: string;
let stubsWithBrokenOpenssl: string;

/**
 * The cluster's answer to `kubectl get secret nlp-ms-secrets --ignore-not-found -o jsonpath={.data.dispatch-token-secret}`,
 * as the real kubectl 1.36 gives it (checked against a local API server): a Secret that is absent, or has no such key,
 * gives exit 0 and no output with --ignore-not-found, and NotFound with exit 1 without it; any other failure (STUB_KUBECTL_FAIL)
 * gives exit 1.
 */
const KUBECTL_STUB = `#!/usr/bin/env bash
case "$*" in
  *"get secret nlp-ms-secrets"*"{.data.dispatch-token-secret}"*)
    if [ -n "\${STUB_KUBECTL_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    case "$*" in
      *--ignore-not-found*)
        if [ "\${STUB_EXISTING_B64+set}" = set ]; then printf %s "$STUB_EXISTING_B64"; fi
        exit 0
        ;;
    esac
    ;;
  *"get secret nlp-ms-secrets"*"nlp-ms\\.dev/restart-pending"*)
    if [ -n "\${STUB_KUBECTL_FAIL:-}" ] || [ -n "\${STUB_PENDING_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    case "$*" in
      *--ignore-not-found*) printf %s "\${STUB_PENDING:-}"; exit 0 ;;
    esac
    ;;
  *"get deployment nlp-ms"*)
    if [ -n "\${STUB_KUBECTL_FAIL:-}" ] || [ -n "\${STUB_DEPLOYMENT_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    case "$*" in
      *--ignore-not-found*) if [ -n "\${STUB_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms; fi; exit 0 ;;
    esac
    ;;
esac
echo 'Error from server (NotFound)' >&2
exit 1
`;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  stubsWithOpenssl = path.join(suiteDir, 'stubs-kubectl');
  stubsWithBrokenOpenssl = path.join(suiteDir, 'stubs-broken-openssl');
  fs.mkdirSync(stubsWithOpenssl);
  fs.mkdirSync(stubsWithBrokenOpenssl);
  writeExecutable(path.join(stubsWithOpenssl, 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(stubsWithBrokenOpenssl, 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(stubsWithBrokenOpenssl, 'openssl'), '#!/usr/bin/env bash\nexit 1\n');
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

/** Run select_dispatch_token_secret with only `env` set; the value it chose is the `value=` line of the output. */
function select(
  env: Env,
  stubs = stubsWithOpenssl
): Run & { value: string | undefined; rotated: string | undefined; pending: string | undefined } {
  const run = runScriptFunctions({
    scriptPath: SCRIPT_PATH,
    functions: ['select_dispatch_token_secret'],
    prelude: [
      'set -euo pipefail',
      'log_ok() { echo "[OK] $*"; }',
      'log_warn() { echo "[WARN] $*"; }',
      'log_error() { echo "[ERROR] $*"; }',
    ],
    call: [
      'select_dispatch_token_secret || exit 1',
      'echo "value=${DISPATCH_TOKEN_SECRET_VALUE:-}"',
      'echo "rotated=${DISPATCH_SECRET_ROTATED:-unset}"',
      'echo "pending=${DISPATCH_RESTART_PENDING:-unset}"',
    ],
    env: { PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}`, ...env },
  });
  const line = run.output.split('\n').find((l) => l.startsWith('value='));
  const rotated = run.output.split('\n').find((l) => l.startsWith('rotated='));
  const pending = run.output.split('\n').find((l) => l.startsWith('pending='));
  return {
    ...run,
    value: line?.slice('value='.length),
    rotated: rotated?.slice('rotated='.length),
    pending: pending?.slice('pending='.length),
  };
}

const b64 = (text: string): string => Buffer.from(text).toString('base64');

describe('deploy-dev-complete.sh select_dispatch_token_secret: the dev dispatch signing secret (GitHub issue #426)', () => {
  test('unset, and none in the cluster: a generated 64-hex value that is not an old constant, never printed outside the value line', () => {
    const run = select({});

    expect(run.status).toBe(0);
    expect(run.value).toMatch(GENERATED);
    expect(OLD_CONSTANTS).not.toContain(run.value);
    expect(run.output.split(run.value as string)).toHaveLength(2); // the value line only, not the logs
  });

  test('two runs generate two different values', () => {
    const first = select({});
    const second = select({});

    expect(first.value).toMatch(GENERATED);
    expect(second.value).toMatch(GENERATED);
    expect(second.value).not.toBe(first.value);
  });

  test.each([
    ['empty', ''],
    ['unset', undefined],
  ])('the cluster Secret exists without the key (%s answer): a generated value', (_name, existing) => {
    const run = select(existing === undefined ? {} : { STUB_EXISTING_B64: existing });

    expect(run.status).toBe(0);
    expect(run.value).toMatch(GENERATED);
  });

  test('NLP_MS_DISPATCH_TOKEN_SECRET set: used as it is, even when it is an old constant (the person chose it)', () => {
    expect(select({ NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN }).value).toBe(CHOSEN);
    expect(select({ NLP_MS_DISPATCH_TOKEN_SECRET: OLD_CONSTANTS[0] }).value).toBe(OLD_CONSTANTS[0]);
  });

  test('NLP_MS_DISPATCH_TOKEN_SECRET set wins over what the cluster holds', () => {
    const run = select({ NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(IN_CLUSTER) });

    expect(run.value).toBe(CHOSEN);
  });

  test('NLP_MS_DISPATCH_TOKEN_SECRET empty counts as unset', () => {
    const run = select({ NLP_MS_DISPATCH_TOKEN_SECRET: '' });

    expect(run.value).toMatch(GENERATED);
  });

  test('a value already in the cluster is kept, so a redeploy does not invalidate issued tokens and verdicts', () => {
    const run = select({ STUB_EXISTING_B64: b64(IN_CLUSTER) });

    expect(run.status).toBe(0);
    expect(run.value).toBe(IN_CLUSTER);
    expect(run.output).not.toContain('openssl');
  });

  test.each(OLD_CONSTANTS)('the cluster still holds the old constant %s: it is replaced by a generated value', (constant) => {
    const run = select({ STUB_EXISTING_B64: b64(constant) });

    expect(run.status).toBe(0);
    expect(run.value).toMatch(GENERATED);
    expect(run.output).toContain('[WARN]');
  });

  test('openssl cannot make a value: it stops with an error and no value', () => {
    const run = select({}, stubsWithBrokenOpenssl);

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('openssl rand -hex 32');
    expect(run.value).toBeUndefined();
  });

  test('the cluster Secret cannot be read (kubectl fails): it stops with an error, no value, and does not generate over a Secret that may hold a good one', () => {
    const run = select({ STUB_KUBECTL_FAIL: '1' });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain('NLP_MS_DISPATCH_TOKEN_SECRET');
    expect(run.output).not.toContain('generated');
    expect(run.value).toBeUndefined();
  });

  test('the cluster Secret holds a value that is not base64: it stops with an error and no value', () => {
    const run = select({ STUB_EXISTING_B64: '%%%not-base64%%%' });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.value).toBeUndefined();
  });

  test('a missing Secret is told apart from a failed read: only the failure stops (the stub answers NotFound without --ignore-not-found)', () => {
    expect(select({}).status).toBe(0);
    expect(select({ STUB_KUBECTL_FAIL: '1' }).status).toBe(1);
  });

  test('NLP_MS_DISPATCH_TOKEN_SECRET set and the cluster unreadable: the chosen value is still used (the read is only to know whether the server needs a restart)', () => {
    const run = select({ NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_KUBECTL_FAIL: '1' });

    expect(run.status).toBe(0);
    expect(run.value).toBe(CHOSEN);
    expect(run.rotated).toBe('1');
  });

  // DISPATCH_SECRET_ROTATED: the running server read the cluster's value when its pod started, so a different value
  // reaches it only after a restart (an env var from a Secret is resolved at container start; the chart has no
  // checksum annotation to roll the pod).
  test.each([
    ['generated, none in the cluster (a first deploy: no pod to restart)', {}, '0'],
    ['kept: the value does not change', { STUB_EXISTING_B64: b64(IN_CLUSTER) }, '0'],
    ['an old constant replaced by a generated value', { STUB_EXISTING_B64: b64('my-secret-token') }, '1'],
    ['the other old constant replaced by a generated value', { STUB_EXISTING_B64: b64('dev-dispatch-secret') }, '1'],
    ['chosen by NLP_MS_DISPATCH_TOKEN_SECRET and different from the cluster', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(IN_CLUSTER) }, '1'],
    ['chosen by NLP_MS_DISPATCH_TOKEN_SECRET and the same as the cluster', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(CHOSEN) }, '0'],
    ['chosen by NLP_MS_DISPATCH_TOKEN_SECRET, none in the cluster', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN }, '0'],
  ] as Array<[string, Env, string]>)('DISPATCH_SECRET_ROTATED is %s -> %s', (_name, env, rotated) => {
    expect(select(env).rotated).toBe(rotated);
  });

  // The restart must outlive the run that decided it (review CR-005): the Secret with the new value is written
  // well before the restart, and a run that dies in between (helm upgrade fails, Ctrl-C, the restart itself fails)
  // would leave the next run reading the new value as "kept", with no restart, and the pod on the old constant.
  // DISPATCH_RESTART_PENDING says the script must write the annotation with the Secret and restart after the upgrade.
  test.each([
    ['generated, none in the cluster, no deployment (a first deploy)', {}, '0', '0'],
    ['kept, nothing pending', { STUB_EXISTING_B64: b64(IN_CLUSTER) }, '0', '0'],
    ['kept, but an earlier run left the restart pending', { STUB_EXISTING_B64: b64(IN_CLUSTER), STUB_PENDING: 'true' }, '0', '1'],
    ['the annotation holds something else than true: not pending', { STUB_EXISTING_B64: b64(IN_CLUSTER), STUB_PENDING: 'false' }, '0', '0'],
    ['an old constant replaced', { STUB_EXISTING_B64: b64('my-secret-token') }, '1', '1'],
    ['chosen and different from the cluster', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(IN_CLUSTER) }, '1', '1'],
    ['chosen and the same as the cluster, nothing pending', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(CHOSEN) }, '0', '0'],
    ['chosen and the same as the cluster, an earlier restart pending', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_EXISTING_B64: b64(CHOSEN), STUB_PENDING: 'true' }, '0', '1'],
    ['kept, but the pending annotation cannot be read: restart, a restart does no harm', { STUB_EXISTING_B64: b64(IN_CLUSTER), STUB_PENDING_READ_FAIL: '1' }, '0', '1'],
    ['the Secret has no key but the deployment exists: its pod holds another value', { STUB_DEPLOYMENT: '1' }, '1', '1'],
    ['the Secret has an empty key and the deployment exists', { STUB_EXISTING_B64: '', STUB_DEPLOYMENT: '1' }, '1', '1'],
    ['chosen, none in the cluster, the deployment exists', { NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_DEPLOYMENT: '1' }, '1', '1'],
    ['kept, the deployment exists: the pod has the kept value', { STUB_EXISTING_B64: b64(IN_CLUSTER), STUB_DEPLOYMENT: '1' }, '0', '0'],
    ['none in the cluster and the deployment cannot be read: restart, a restart does no harm', { STUB_DEPLOYMENT_READ_FAIL: '1' }, '1', '1'],
  ] as Array<[string, Env, string, string]>)('restart pending, case %#: %s', (_name, env, rotated, pending) => {
    const run = select(env);

    expect(run.status).toBe(0);
    expect(run.rotated).toBe(rotated);
    expect(run.pending).toBe(pending);
  });

  test('the cluster cannot be read at all and NLP_MS_DISPATCH_TOKEN_SECRET is set: the restart is pending too', () => {
    expect(select({ NLP_MS_DISPATCH_TOKEN_SECRET: CHOSEN, STUB_KUBECTL_FAIL: '1' }).pending).toBe('1');
  });

  test('a restart left pending by an earlier run is announced, without printing a value', () => {
    const run = select({ STUB_EXISTING_B64: b64(IN_CLUSTER), STUB_PENDING: 'true' });

    expect(run.output).toContain('[WARN]');
    expect(run.output).toContain('restart');
    expect(run.output.split(IN_CLUSTER)).toHaveLength(2); // the value line only, not the logs
  });

  test('replacing an old constant says the new value reaches the server when it restarts, and never prints either value', () => {
    const run = select({ STUB_EXISTING_B64: b64('my-secret-token') });

    expect(run.output).toContain('[WARN]');
    expect(run.output).toContain('restart');
    expect((run.output.match(/my-secret-token/g) ?? []).length).toBe(0);
    expect(run.output.split(run.value as string)).toHaveLength(2);
  });

  test('the script calls it before it writes the Secret, and no longer falls back to a constant', () => {
    const script = fs.readFileSync(path.join(REPO_ROOT, SCRIPT_PATH), 'utf-8');
    const select = script.indexOf('\nselect_dispatch_token_secret || exit 1\n');
    const secret = script.indexOf('create secret generic nlp-ms-secrets');

    expect(select).toBeGreaterThan(-1);
    expect(secret).toBeGreaterThan(select);
    expect(script).not.toMatch(/NLP_MS_DISPATCH_TOKEN_SECRET:-[^}]/); // a `:-` default; `:-}` only reads it
  });
});

const ENTRY_KEYS = [
  'git-token',
  'auth-token',
  'anthropic-api-key',
  'ai-provider-key',
  'dispatch-token-secret',
  'ic-ms-bearer-token',
  'id-ms-bearer-token',
  'plugin-server-token',
  'plugin-worker-token',
];

/** The two plugin tokens select_plugin_tokens would have left in PLUGIN_SERVER_TOKEN_VALUE and PLUGIN_WORKER_TOKEN_VALUE (GitHub #640): a valid pair. */
const PLUGIN_FIXTURES = { PLUGIN_SERVER_TOKEN_VALUE: `${dummyValue('server')}-${'0123456789abcdef'.repeat(2)}`, PLUGIN_WORKER_TOKEN_VALUE: `${dummyValue('worker')}-${'0123456789abcdef'.repeat(2)}` };

/** Run validate_secret_entries with `env` set and `setup` (bash) first; `kubectl create --from-env-file` cannot hold what it refuses. */
function validate(env: Env, setup = ''): Run {
  return runScriptFunctions({
    scriptPath: SCRIPT_PATH,
    functions: ['plugin_token_acceptable', 'secret_entries', 'validate_secret_entries', 'print_secret_entries'],
    prelude: [
      'set -euo pipefail',
      'log_ok() { echo "[OK] $*"; }',
      'log_warn() { echo "[WARN] $*"; }',
      'log_error() { echo "[ERROR] $*"; }',
    ],
    call: [
      'DISPATCH_TOKEN_SECRET_VALUE=fixture-dispatch',
      'EMBEDDINGS_SECRET_ENTRIES=(openai-api-key=)',
      setup,
      'validate_secret_entries || exit 1',
      'echo VALID',
    ],
    env: { ...PLUGIN_FIXTURES, ...env },
  });
}

// kubectl create secret --from-env-file reads the file line by line: a newline in a value starts another entry
// (dropped when it is blank or starts with #, a key with an empty value, or a key whose value is copied from
// kubectl's own environment), a CR is stripped, a line of about 64 KiB or more empties the whole Secret, and invalid UTF-8
// is refused with an error that prints the line. --from-literal stored all of these as they were. So the script
// refuses them before kubectl runs, naming the key and never the value (review CR-001 of PR #503).
describe('deploy-dev-complete.sh validate_secret_entries: values --from-env-file cannot hold byte for byte (review CR-001)', () => {
  const PROVIDER = dummyValue('provider');

  test('single-line values, with =, quotes, #, $, spaces, a tab and UTF-8, and an empty one: valid', () => {
    const run = validate({
      AI_PROVIDER_KEY: `${PROVIDER}=a"b'c#d$e f\tg\u00e9`,
      NLP_MS_GIT_TOKEN: ' leading and trailing ',
      ANTHROPIC_API_KEY: '',
    });

    expect(run.status).toBe(0);
    expect(run.output).toContain('VALID');
  });

  test.each([
    ['a newline', 'AI_PROVIDER_KEY', '\nOTHER'],
    ['a newline then a comment', 'ANTHROPIC_API_KEY', '\n#comment'],
    ['a carriage return', 'NLP_MS_GIT_TOKEN', '\r'],
    ['a newline in the bearer token', 'NLP_MS_IC_MS_BEARER_TOKEN', '\nNEXT=1'],
    ['a newline in the auth token', 'NLP_MS_DEV_AUTH_TOKEN', '\nNEXT'],
  ])('%s in a value: it stops with an error that names the key and does not print the value', (_name, variable, tail) => {
    const run = validate({ [variable]: `${PROVIDER}${tail}` });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] ');
    expect(run.output).toContain(
      {
        AI_PROVIDER_KEY: 'ai-provider-key',
        ANTHROPIC_API_KEY: 'anthropic-api-key',
        NLP_MS_GIT_TOKEN: 'git-token',
        NLP_MS_IC_MS_BEARER_TOKEN: 'ic-ms-bearer-token',
        NLP_MS_DEV_AUTH_TOKEN: 'auth-token',
      }[variable] as string
    );
    expect(run.output).not.toContain('OTHER');
    expect(run.output).not.toContain('NEXT');
    expect(run.output).not.toContain('#comment');
    expect(run.output).not.toContain('VALID');
  });

  test('a newline in the dispatch secret (a hand-made one in the cluster) is refused too', () => {
    const run = validate({}, `DISPATCH_TOKEN_SECRET_VALUE=$'first\nsecond'`);

    expect(run.status).toBe(1);
    expect(run.output).toContain('dispatch-token-secret');
    expect(run.output).not.toContain('second');
  });

  test('a newline in the embeddings entry is refused', () => {
    const run = validate({}, `EMBEDDINGS_SECRET_ENTRIES=($'custom-embeddings-api-key=a\nb')`);

    expect(run.status).toBe(1);
    expect(run.output).toContain('custom-embeddings-api-key');
  });

  test('a value that is not valid UTF-8 is refused (kubectl would print its bytes)', () => {
    const run = validate({}, `AI_PROVIDER_KEY=$'abc\\xffdef'`);

    expect(run.status).toBe(1);
    expect(run.output).toContain('ai-provider-key');
  });

  test('a line of about 64 KiB or more is refused (kubectl would write a Secret with no data at all)', () => {
    const run = validate({}, `AI_PROVIDER_KEY=$(head -c 70000 /dev/zero | tr '\\0' a)`);

    expect(run.status).toBe(1);
    expect(run.output).toContain('ai-provider-key');
    expect(run.output).not.toContain('aaaaaaaaaa');
  });

  test('a value just under the limit is valid', () => {
    const run = validate({}, `AI_PROVIDER_KEY=$(head -c 64000 /dev/zero | tr '\\0' a)`);

    expect(run.status).toBe(0);
  });

  test('the script validates before it creates the Secret, and every key the Secret holds is checked', () => {
    const script = fs.readFileSync(path.join(REPO_ROOT, SCRIPT_PATH), 'utf-8');
    const validateCall = script.indexOf('\nvalidate_secret_entries || exit 1\n');

    expect(validateCall).toBeGreaterThan(script.indexOf('\nselect_dispatch_token_secret || exit 1\n'));
    expect(script.indexOf('create secret generic nlp-ms-secrets')).toBeGreaterThan(validateCall);
    const printed = validate({}, 'print_secret_entries | cut -d= -f1').output;
    for (const key of [...ENTRY_KEYS, 'openai-api-key']) expect(printed).toContain(key);
  });
});

// The agentic-tools plugin refuses to start with a token of fewer than 32 characters, one that is not all visible ASCII
// (0x21 to 0x7E) or two equal ones (GitHub #619, packages/agentic-tools/src/auth.ts). select_plugin_tokens chooses the two tokens
// (deploy-dev-complete-plugin-tokens.test.ts, GitHub #640) and secret_entries writes them as Secret entries. validate_secret_entries
// still refuses a value the plugin would refuse (only an override can be one now), before kubectl runs, naming the key and the
// variable and never the value.
describe('deploy-dev-complete.sh validate_secret_entries: the two plugin tokens (GitHub #619)', () => {
  const SERVER = 'NLP_MS_DEV_PLUGIN_SERVER_TOKEN';
  const WORKER = 'NLP_MS_DEV_PLUGIN_WORKER_TOKEN';
  const KEYS: Array<[string, string, 'server' | 'worker']> = [[SERVER, 'plugin-server-token', 'server'], [WORKER, 'plugin-worker-token', 'worker']];
  /** A made-up token of exactly `length` visible ASCII characters, from a label so that no token-looking literal is in this file. */
  const token = (label: string, length = 40): string => `${dummyValue(label)}-${'0123456789abcdef'.repeat(4)}`.slice(0, length).padEnd(length, 'z');
  const entries = (run: Run): Record<string, string> =>
    Object.fromEntries(run.output.split('\n').filter((line) => /^plugin-(server|worker)-token=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  /** validate_secret_entries with `value` as the token of `which`, the other being the valid fixture. */
  const withToken = (which: 'server' | 'worker', value: string, setup = ''): Run =>
    validate({ [which === 'server' ? 'PLUGIN_SERVER_TOKEN_VALUE' : 'PLUGIN_WORKER_TOKEN_VALUE']: value }, setup);

  test('the Secret holds the two chosen tokens as they are, under their own keys', () => {
    const server = token('server');
    const worker = token('worker');
    const run = validate({ PLUGIN_SERVER_TOKEN_VALUE: server, PLUGIN_WORKER_TOKEN_VALUE: worker }, 'print_secret_entries');

    expect(run.status).toBe(0);
    expect(run.output).toContain('VALID');
    expect(entries(run)).toEqual({ 'plugin-server-token': server, 'plugin-worker-token': worker });
  });

  test("32 characters are accepted, 31 are refused (the plugin's minimum)", () => {
    for (const [variable, key, which] of KEYS) {
      expect(withToken(which, token('edge', 32)).status).toBe(0);
      const run = withToken(which, token('edge', 31));
      expect(run.status).toBe(1);
      expect(run.output).toContain('[ERROR] ');
      expect(run.output).toContain(key);
      expect(run.output).toContain(variable);
      expect(run.output).not.toContain(token('edge', 31));
      expect(run.output).not.toContain('VALID');
    }
  });

  test.each([
    ['a space', (value: string) => `${value.slice(0, 20)} ${value.slice(20)}`],
    ['a tab', (value: string) => `${value.slice(0, 20)}\t${value.slice(20)}`],
    ['a non-ASCII character', (value: string) => `${value.slice(0, 20)}\u00e9${value.slice(20)}`],
    ['a leading space', (value: string) => ` ${value}`],
    ['a trailing space', (value: string) => `${value} `],
  ])('%s in a token of enough length: refused, naming the key and the variable and not the value', (_name, spoil) => {
    for (const [variable, key, which] of KEYS) {
      const value = spoil(token('spoiled'));
      const run = withToken(which, value);

      expect(run.status).toBe(1);
      expect(run.output).toContain(key);
      expect(run.output).toContain(variable);
      expect(run.output).not.toContain(value.trim());
      expect(run.output).not.toContain(token('spoiled').slice(0, 20));
      expect(run.output).not.toContain('VALID');
    }
  });

  test('two equal tokens are refused, naming both keys and not the value', () => {
    const same = token('same');
    const run = validate({ PLUGIN_SERVER_TOKEN_VALUE: same, PLUGIN_WORKER_TOKEN_VALUE: same });

    expect(run.status).toBe(1);
    expect(run.output).toContain('plugin-server-token and plugin-worker-token hold the same value');
    expect(run.output).not.toContain(same);
    expect(run.output).not.toContain('VALID');
  });
});
