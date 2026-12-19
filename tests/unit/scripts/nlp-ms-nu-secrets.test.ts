/**
 * Unit Test: how scripts/nlp-ms.nu (`main apply nlp-ms`, what `./nlp.nu setup` runs) writes the nlp-ms-secrets Secret
 * (GitHub issue #500, found while fixing #426 for scripts/deploy-dev-complete.sh).
 *
 * It used to (1) pass every value as a `kubectl create secret generic --from-literal=key=value` argument, readable with
 * `ps` or /proc/<pid>/cmdline by other users on the machine while kubectl runs, and (2) default `--dispatch-token-secret`
 * to the constant `dev-dispatch-secret`, which a re-run wrote back over the random value `npm run dev:deploy` generated.
 * Now, like deploy-dev-complete.sh (select_dispatch_token_secret):
 *  - the entries reach kubectl as `--from-env-file=/dev/stdin`, through a pipe, never as arguments;
 *  - the dispatch secret is, in order: `--dispatch-token-secret`, NLP_MS_DISPATCH_TOKEN_SECRET, the value the cluster's
 *    Secret already holds (unless it is an old constant), else a new `openssl rand -hex 32`;
 *  - a changed value restarts the nlp-ms deployment after the Helm upgrade (the server reads it when its pod starts),
 *    recorded as the annotation nlp-ms.dev/restart-pending on the Secret until the restart succeeds;
 *  - a value `--from-env-file` would not store as it is (a line break, 64 KiB or more) stops the script before the
 *    Secret is written, with an error that names the key and never the value.
 * No path prints a secret value.
 *
 * The real scripts run in nushell (tests/unit/scripts/_helpers/nlp-ms-nu.ts) with stub `kubectl` and `helm` that record
 * every call and answer the three reads the script makes. Without nushell the suite is skipped locally and fails in CI.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, RECORDING_STUB, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { applyNlpMs, findNu, type Apply } from './_helpers/nlp-ms-nu';
import { helmUpgradeArgs, kubectlArguments, NON_EMBEDDINGS_SECRET_KEYS, secretLiterals } from './_helpers/deploy-calls';

const REPO_ROOT = path.join(__dirname, '../../..');
const NU = findNu();
const SCRIPT = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'nlp-ms.nu'), 'utf-8');

const GIT_TOKEN = 'fake-git-token-500-aaaa1111';
const ANTHROPIC_API_KEY = 'fake-anthropic-key-500-bbbb2222';
const OPENAI_API_KEY = 'fake-openai-key-500-cccc3333';
const AUTH_TOKEN = 'fake-auth-token-500-dddd4444';
const IC_BEARER = 'fake-ic-bearer-500-eeee5555';
const ID_BEARER = 'fake-id-bearer-500-ffff6666';
const ENV_DISPATCH = 'fake-env-dispatch-500-1111aaaa';
const FLAG_DISPATCH = 'fake-flag-dispatch-500-2222bbbb';
const CLUSTER_DISPATCH = 'fake-cluster-dispatch-500-3333cccc';
const OLD_CONSTANTS = ['dev-dispatch-secret', 'my-secret-token'];
const ALL_VALUES = [GIT_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY, AUTH_TOKEN, IC_BEARER, ID_BEARER, ENV_DISPATCH, FLAG_DISPATCH, CLUSTER_DISPATCH];

const RESTART_PENDING = 'nlp-ms.dev/restart-pending';
const SECRET_FLAGS = ['--auth-token', AUTH_TOKEN, '--ic-ms-bearer-token', IC_BEARER, '--id-ms-bearer-token', ID_BEARER];
const SECRET_ENV = { NLP_MS_GIT_TOKEN: GIT_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY };

/**
 * The cluster's answers to the reads the script makes, as the real kubectl 1.36 gives them with --ignore-not-found: a
 * Secret (or key, or annotation) that is not there gives exit 0 and no output, any other failure exit 1. Everything else
 * is recorded and succeeds. Spliced in before the RECORDING_STUB's final `exit 0`.
 */
const ANSWERS = `case "$*" in
  *"get secret nlp-ms-secrets"*"{.data.dispatch-token-secret}"*)
    if [ -n "\${STUB_KUBECTL_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    printf %s "\${STUB_EXISTING_B64:-}"; exit 0 ;;
  *"get secret nlp-ms-secrets"*"{.data.plugin-server-token}"*)
    case "$*" in *--ignore-not-found*) ;; *) echo 'Error from server (NotFound)' >&2; exit 1 ;; esac
    if [ -n "\${STUB_PLUGIN_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    printf %s "\${STUB_PLUGIN_SERVER_B64:-}"; exit 0 ;;
  *"get secret nlp-ms-secrets"*"{.data.plugin-worker-token}"*)
    case "$*" in *--ignore-not-found*) ;; *) echo 'Error from server (NotFound)' >&2; exit 1 ;; esac
    if [ -n "\${STUB_PLUGIN_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    printf %s "\${STUB_PLUGIN_WORKER_B64:-}"; exit 0 ;;
  *"get secret nlp-ms-secrets"*"restart-pending"*)
    if [ -n "\${STUB_PENDING_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    printf %s "\${STUB_PENDING:-}"; exit 0 ;;
  *"get deployment nlp-ms-stack-agentic-tools"*)
    case "$*" in *--ignore-not-found*) ;; *) echo 'Error from server (NotFound)' >&2; exit 1 ;; esac
    if [ -n "\${STUB_PLUGIN_DEPLOYMENT_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    if [ -n "\${STUB_PLUGIN_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms-stack-agentic-tools; fi; exit 0 ;;
  *"get deployment nlp-ms"*)
    if [ -n "\${STUB_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms; fi; exit 0 ;;
  *"rollout restart"*)
    if [ -n "\${STUB_RESTART_FAIL:-}" ]; then echo 'error: restart failed' >&2; exit 1; fi ;;
  *"apply -f -"*)
    echo 'STUB: a manifest was applied' ;;
esac
`;
const KUBECTL_STUB = RECORDING_STUB.slice(0, RECORDING_STUB.lastIndexOf('exit 0\n')) + ANSWERS + 'exit 0\n';
/**
 * `openssl rand -hex 32` that can repeat itself (GitHub #640): STUB_OPENSSL_SEQUENCE (space-separated values) makes call n print the
 * nth value, the last one again after that, padded with two spaces on each side when STUB_OPENSSL_PAD is set; without it, the real
 * openssl (found through STUB_REAL_PATH).
 */
const OPENSSL_STUB = `#!/usr/bin/env bash
if [ -n "\${STUB_OPENSSL_SEQUENCE:-}" ]; then
  n=$(cat "$STUB_OPENSSL_COUNTER" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_OPENSSL_COUNTER"
  read -r -a values <<< "$STUB_OPENSSL_SEQUENCE"
  i=$((n - 1)); if [ "$i" -ge "\${#values[@]}" ]; then i=$((\${#values[@]} - 1)); fi
  if [ -n "\${STUB_OPENSSL_PAD:-}" ]; then echo "  \${values[$i]}  "; else echo "\${values[$i]}"; fi
  exit "\${STUB_OPENSSL_EXIT:-0}"
fi
PATH="$STUB_REAL_PATH" exec openssl "$@"
`;

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'nlp-ms-nu-secrets-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

/** Run `main apply nlp-ms` with the secret fixtures above (unless `env` overrides them) and the AI provider key. */
function apply(env: Record<string, string> = {}, args: string[] = SECRET_FLAGS): Apply {
  caseCounter += 1;
  const openssl = { STUB_REAL_PATH: process.env.PATH ?? '', STUB_OPENSSL_COUNTER: path.join(suiteDir, `openssl-count-${caseCounter}`) };
  return applyNlpMs(NU as string, suiteDir, String(caseCounter), { AI_PROVIDER: 'deepseek', AI_PROVIDER_KEY: 'fake-provider-key-500', ...SECRET_ENV, ...openssl, ...env }, args);
}

const b64 = (value: string): string => Buffer.from(value).toString('base64');
const secretData = (run: Apply): Record<string, string> => secretLiterals(run.calls);
const dispatchOf = (run: Apply): string => secretData(run)['dispatch-token-secret'];
const kubectlCalls = (run: Apply): string[][] => run.calls.filter(([tool]) => tool === 'kubectl').map(([, ...args]) => args);
const callIndex = (run: Apply, tool: string, ...needles: string[]): number =>
  run.calls.findIndex(([t, ...args]) => t === tool && needles.every((n) => args.includes(n)));
const restartIndex = (run: Apply): number => callIndex(run, 'kubectl', 'rollout', 'restart');
const annotateWritesPending = (run: Apply): boolean => kubectlCalls(run).some((args) => args.includes('annotate') && args.includes('--local') && args.includes(`${RESTART_PENDING}=true`));
const annotateClears = (run: Apply): boolean => kubectlCalls(run).some((args) => args.includes('annotate') && args.includes('secret') && args.includes(`${RESTART_PENDING}-`));

/** No secret value in the script's output, nor in any argument of any kubectl or helm call. */
function expectNoValueLeaked(run: Apply, extra: string[] = []): void {
  const argv = run.calls.flatMap(([tool, ...args]) => (tool === 'kubectl' ? kubectlArguments([[tool, ...args]]) : args)).join('\n');
  for (const value of [...ALL_VALUES, ...extra]) {
    expect(run.output).not.toContain(value);
    expect(argv).not.toContain(value);
  }
}

test('nushell is available to run scripts/nlp-ms.nu (required in CI)', () => {
  if (!NU && !process.env.CI) return; // locally, the suite below is skipped instead
  expect(NU, 'nu not found on PATH or in .devbox/nix/profile/default/bin (devbox install)').toBeDefined();
});

describe.skipIf(!NU)('scripts/nlp-ms.nu: the nlp-ms-secrets Secret `main apply nlp-ms` writes (GitHub issue #500)', () => {
  beforeAll(() => {
    suiteDir = createSuiteDir(BASE_DIR);
    const stubs = path.join(suiteDir, 'stubs');
    fs.mkdirSync(stubs);
    writeExecutable(path.join(stubs, 'kubectl'), KUBECTL_STUB);
    writeExecutable(path.join(stubs, 'helm'), RECORDING_STUB);
    writeExecutable(path.join(stubs, 'openssl'), OPENSSL_STUB);
  });

  afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

  describe('the values stay out of kubectl arguments', () => {
    test('the Secret comes from --from-env-file=/dev/stdin: no --from-literal argument anywhere, no value in any argument or in the output, every value in the Secret', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      expect(run.status).toBe(0);
      const args = kubectlArguments(run.calls);
      expect(args.filter((a) => a.startsWith('--from-literal'))).toEqual([]);
      expect(args).toContain('--from-env-file=/dev/stdin');
      const data = secretData(run);
      expect(Object.keys(data).sort()).toEqual([...NON_EMBEDDINGS_SECRET_KEYS, 'openai-api-key'].sort());
      expect(data).toMatchObject({
        'git-token': GIT_TOKEN,
        'auth-token': AUTH_TOKEN,
        'anthropic-api-key': ANTHROPIC_API_KEY,
        'openai-api-key': OPENAI_API_KEY,
        'ic-ms-bearer-token': IC_BEARER,
        'id-ms-bearer-token': ID_BEARER,
        'dispatch-token-secret': ENV_DISPATCH,
      });
      expectNoValueLeaked(run);
    });

    test('the embeddings fallback key and the AI provider key reach the Secret the same way', () => {
      const run = apply({ OPENAI_API_KEY: '', EMBEDDINGS_API_KEY: 'fake-emb-key-500-9999', EMBEDDINGS_BASE_URL: 'https://embeddings.example.test', ANTHROPIC_API_KEY: '' });

      expect(run.status).toBe(0);
      expect(secretData(run)).toMatchObject({ 'custom-embeddings-api-key': 'fake-emb-key-500-9999', 'ai-provider-key': 'fake-provider-key-500' });
      expect(kubectlArguments(run.calls).join('\n')).not.toContain('fake-emb-key-500-9999');
      expect(kubectlArguments(run.calls).join('\n')).not.toContain('fake-provider-key-500');
      expect(run.output).not.toContain('fake-emb-key-500-9999');
    });

    test('the script holds no --from-literal argument at all (comments aside)', () => {
      const code = SCRIPT.split('\n').filter((line) => !line.trim().startsWith('#'));
      expect(code.filter((line) => line.includes('--from-literal'))).toEqual([]);
    });
  });

  describe('which dispatch secret the Secret gets', () => {
    test('nothing set, nothing in the cluster: a generated 64-hex value, never an old constant, different on every fresh cluster, not printed, and no restart', () => {
      const first = apply();
      const second = apply();

      expect(first.status).toBe(0);
      expect(dispatchOf(first)).toMatch(/^[0-9a-f]{64}$/);
      expect(dispatchOf(second)).toMatch(/^[0-9a-f]{64}$/);
      expect(dispatchOf(first)).not.toBe(dispatchOf(second));
      expect(OLD_CONSTANTS).not.toContain(dispatchOf(first));
      expectNoValueLeaked(first, [dispatchOf(first)]);
      expect(restartIndex(first)).toBe(-1);
      expect(annotateWritesPending(first)).toBe(false);
      expect(first.output).toContain('Dispatch secret: generated');
    });

    test('NLP_MS_DISPATCH_TOKEN_SECRET set: used as it is', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toBe(ENV_DISPATCH);
      expect(restartIndex(run)).toBe(-1);
      expectNoValueLeaked(run);
    });

    test('--dispatch-token-secret wins over NLP_MS_DISPATCH_TOKEN_SECRET', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH }, [...SECRET_FLAGS, '--dispatch-token-secret', FLAG_DISPATCH]);

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toBe(FLAG_DISPATCH);
      expectNoValueLeaked(run);
    });

    test('the cluster Secret already holds a value: kept (a redeploy must not invalidate issued tokens), no restart, not printed', () => {
      const run = apply({ STUB_EXISTING_B64: b64(CLUSTER_DISPATCH), STUB_DEPLOYMENT: '1' });

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toBe(CLUSTER_DISPATCH);
      expect(restartIndex(run)).toBe(-1);
      expect(annotateWritesPending(run)).toBe(false);
      expect(run.output).toContain('kept the one in the cluster');
      expectNoValueLeaked(run);
    });

    test.each(OLD_CONSTANTS)('the cluster Secret holds the old constant %s: replaced by a generated value, and the deployment restarts after the Helm upgrade', (constant) => {
      const run = apply({ STUB_EXISTING_B64: b64(constant), STUB_DEPLOYMENT: '1' });

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toMatch(/^[0-9a-f]{64}$/);
      expect(run.output).toContain('old constant anyone can guess');
      expect(annotateWritesPending(run)).toBe(true);
      const helm = callIndex(run, 'helm', 'upgrade');
      const restart = restartIndex(run);
      expect(helm).toBeGreaterThan(-1);
      expect(restart).toBeGreaterThan(helm);
      expect(callIndex(run, 'kubectl', `${RESTART_PENDING}-`)).toBeGreaterThan(restart);
      expect(annotateClears(run)).toBe(true);
      expect(run.output).not.toContain(dispatchOf(run));
    });

    test('an explicit value that differs from the cluster restarts the deployment; the same value does not', () => {
      const differs = apply({ STUB_EXISTING_B64: b64(CLUSTER_DISPATCH), STUB_DEPLOYMENT: '1', NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });
      const same = apply({ STUB_EXISTING_B64: b64(ENV_DISPATCH), STUB_DEPLOYMENT: '1', NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      expect(dispatchOf(differs)).toBe(ENV_DISPATCH);
      expect(restartIndex(differs)).toBeGreaterThan(callIndex(differs, 'helm', 'upgrade'));
      expect(annotateWritesPending(differs)).toBe(true);
      expect(dispatchOf(same)).toBe(ENV_DISPATCH);
      expect(restartIndex(same)).toBe(-1);
    });

    test('the Secret holds no dispatch secret but the nlp-ms deployment exists: its pod has another value, so it restarts', () => {
      const run = apply({ STUB_DEPLOYMENT: '1' });

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toMatch(/^[0-9a-f]{64}$/);
      expect(run.output).toContain('the Secret held no dispatch secret');
      expect(restartIndex(run)).toBeGreaterThan(callIndex(run, 'helm', 'upgrade'));
      expect(annotateWritesPending(run)).toBe(true);
    });

    test('an earlier run left the restart-pending annotation: the kept value still restarts the deployment', () => {
      const run = apply({ STUB_EXISTING_B64: b64(CLUSTER_DISPATCH), STUB_DEPLOYMENT: '1', STUB_PENDING: 'true' });

      expect(dispatchOf(run)).toBe(CLUSTER_DISPATCH);
      expect(run.output).toContain('did not finish restarting');
      expect(annotateWritesPending(run)).toBe(true);
      expect(restartIndex(run)).toBeGreaterThan(callIndex(run, 'helm', 'upgrade'));
      expect(annotateClears(run)).toBe(true);
    });

    test('a restart that fails stops the script non-zero, says how to restart by hand, and leaves the annotation in place', () => {
      const run = apply({ STUB_EXISTING_B64: b64('dev-dispatch-secret'), STUB_DEPLOYMENT: '1', STUB_RESTART_FAIL: '1' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('kubectl --namespace nlp-ms rollout restart deployment/nlp-ms');
      expect(annotateClears(run)).toBe(false);
      expectNoValueLeaked(run, [dispatchOf(run)]);
    });
  });

  describe('failures stop before the Secret is written', () => {
    // GitHub #806: the server refuses every request without a token, so a blank one is a setup that cannot be used.
    test.each(['', '   '])('--auth-token %j stops the script before any kubectl or helm call', (token) => {
      const run = apply({}, ['--auth-token', token, '--ic-ms-bearer-token', IC_BEARER, '--id-ms-bearer-token', ID_BEARER]);

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('--auth-token is empty');
      expect(run.calls).toEqual([]);
    });

    const wroteSecret = (run: Apply): boolean => run.calls.some(([tool, ...args]) => tool === 'kubectl' && args.includes('create') && args.includes('nlp-ms-secrets'));

    test('the cluster Secret cannot be read and nothing was set: stops, never generates a value over one that may be good, no Helm call', () => {
      const run = apply({ STUB_KUBECTL_FAIL: '1' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot read the dispatch secret');
      expect(wroteSecret(run)).toBe(false);
      expect(callIndex(run, 'helm', 'upgrade')).toBe(-1);
    });

    test('the cluster Secret cannot be read but a value was set: that value is used, and the deployment restarts', () => {
      const run = apply({ STUB_KUBECTL_FAIL: '1', NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH, STUB_DEPLOYMENT: '1' });

      expect(run.status).toBe(0);
      expect(dispatchOf(run)).toBe(ENV_DISPATCH);
      expect(restartIndex(run)).toBeGreaterThan(callIndex(run, 'helm', 'upgrade'));
    });

    test('the cluster value is not base64: stops like an unreadable Secret', () => {
      const run = apply({ STUB_EXISTING_B64: '%%% not base64 %%%' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot read the dispatch secret');
      expect(wroteSecret(run)).toBe(false);
    });

    test.each([
      ['a line break', 'fake-value\nsecond-line-500'],
      ['a carriage return', 'fake-value\rsecond-500'],
    ])('a value with %s stops the script with an error that names the key and never the value, before the Secret is written', (_name, value) => {
      const run = apply({ NLP_MS_GIT_TOKEN: value });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('git-token');
      expect(run.output).toContain('line break');
      expect(run.output).not.toContain('second-line-500');
      expect(run.output).not.toContain('second-500');
      expect(wroteSecret(run)).toBe(false);
      expect(callIndex(run, 'helm', 'upgrade')).toBe(-1);
    });

    test('a value of 64 KiB or more stops the script with an error that names the key, before the Secret is written', () => {
      const run = apply({ ANTHROPIC_API_KEY: 'k'.repeat(65000) });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('anthropic-api-key');
      expect(run.output).not.toContain('kkkkkkkkkkkkkkkk');
      expect(wroteSecret(run)).toBe(false);
    });

    test('a value of 60 KB is still fine', () => {
      const run = apply({ ANTHROPIC_API_KEY: 'k'.repeat(60000) });

      expect(run.status).toBe(0);
      expect(secretData(run)['anthropic-api-key']).toHaveLength(60000);
    });
  });

  describe('the rest of the apply is unchanged', () => {
    test('Helm still pins every nlp-ms.secrets.* value empty, so Helm never owns the Secret', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      const args = helmUpgradeArgs(run.calls, 'nlp-ms-stack').join('\n');
      expect(args).toContain('nlp-ms.secrets.dispatchToken.token=');
      expect(args).not.toContain(ENV_DISPATCH);
    });

    test('the pins include the embeddings key (it was missing, review CR-010) and the two plugin tokens (GitHub #619), each as an empty value', () => {
      const args = helmUpgradeArgs(apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH }).calls, 'nlp-ms-stack');

      for (const value of ['customEmbeddings.apiKey', 'pluginServerToken.token', 'pluginWorkerToken.token']) {
        const at = args.indexOf(`nlp-ms.secrets.${value}=`);
        expect(at, `no empty nlp-ms.secrets.${value} in the helm upgrade`).toBeGreaterThan(0);
        expect(args[at - 1]).toBe('--set');
      }
    });

    test('the dispatch secret is not written to .env (the other tokens are not read back from there)', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      expect(run.dotenv).not.toContain(ENV_DISPATCH);
      expect(run.dotenv).not.toContain('DISPATCH');
    });
  });

  // The agentic-tools plugin refuses to start with a token of fewer than 32 characters, one that is not all visible ASCII
  // (0x21 to 0x7E) or two equal ones (GitHub #619, packages/agentic-tools/src/auth.ts). The two tokens are Secret entries (never
  // chart values). Since GitHub #640 select-plugin-tokens chooses them like select-dispatch-token-secret does the dispatch secret
  // (the same rules as select_plugin_tokens in scripts/deploy-dev-complete.sh, covered function by function in
  // deploy-dev-complete-plugin-tokens.test.ts): the variable, else the value the cluster already holds if the plugin accepts it
  // and it is not an old public string, else openssl rand -hex 32; the two always differ. The script still refuses a value the
  // plugin would refuse, before it writes the Secret, naming the key and the variable and never the value. A token that changed
  // is announced with the two restart commands; nothing is restarted (GitHub #639 is closed as not planned).
  describe('the two agentic-tools plugin tokens (GitHub #619, #640)', () => {
    const SERVER = 'NLP_MS_DEV_PLUGIN_SERVER_TOKEN';
    const WORKER = 'NLP_MS_DEV_PLUGIN_WORKER_TOKEN';
    const GENERATED = /^[0-9a-f]{64}$/;
    /** The two strings the script used to write (public in the repository): replaced on the first redeploy, never a default. */
    const OLD_STRINGS = ['dev-only-plugin-server-token-0123456789abcdef', 'dev-only-plugin-worker-token-0123456789abcdef'];
    const KEPT_SERVER = 'fake-kept-server-plugin-token-640-0123456789abcdef';
    const KEPT_WORKER = 'fake-kept-worker-plugin-token-640-0123456789abcdef';
    const PLUGIN_RESTART = 'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-stack-agentic-tools';
    const SERVER_RESTART = 'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms\n';
    /** A made-up token of exactly `length` visible ASCII characters. */
    const token = (label: string, length = 40): string => `fake-${label}-plugin-token-619-${'0123456789abcdef'.repeat(4)}`.slice(0, length);
    const inCluster = (server?: string, worker?: string): Record<string, string> => ({
      ...(server === undefined ? {} : { STUB_PLUGIN_SERVER_B64: b64(server) }),
      ...(worker === undefined ? {} : { STUB_PLUGIN_WORKER_B64: b64(worker) }),
    });
    const wroteSecret = (run: Apply): boolean => run.calls.some(([tool, ...args]) => tool === 'kubectl' && args.includes('create') && args.includes('nlp-ms-secrets'));
    const ranHelm = (run: Apply): boolean => run.calls.some(([tool]) => tool === 'helm');
    const restarts = (run: Apply): string[][] => kubectlCalls(run).filter((args) => args.includes('rollout') && args.includes('restart'));
    const occurrences = (text: string, part: string): number => text.split(part).length - 1;
    const tokensOf = (run: Apply): { server: string; worker: string } => ({ server: secretData(run)['plugin-server-token'], worker: secretData(run)['plugin-worker-token'] });
    /** No value in the output and none in any argument of any kubectl or helm call. */
    const expectOffArgv = (run: Apply, values: string[]): void => {
      const argv = run.calls.flatMap(([tool, ...args]) => (tool === 'kubectl' ? kubectlArguments([[tool, ...args]]) : args)).join('\n');
      for (const value of values) {
        expect(run.output).not.toContain(value);
        expect(argv).not.toContain(value);
      }
    };
    const dispatch = { NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH };

    test('nothing set, nothing in the cluster: two generated 64-hex tokens that differ and are not the old strings, written through the pipe, off every argument and out of the output, with no restart and no notice', () => {
      const run = apply(dispatch);

      expect(run.status).toBe(0);
      const { server, worker } = tokensOf(run);
      expect(server).toMatch(GENERATED);
      expect(worker).toMatch(GENERATED);
      expect(worker).not.toBe(server);
      expect(OLD_STRINGS).not.toContain(server);
      expect(OLD_STRINGS).not.toContain(worker);
      expectOffArgv(run, [server, worker]);
      expect(restarts(run)).toEqual([]);
      expect(run.output).not.toContain(PLUGIN_RESTART);
      expect(run.output).toContain('Plugin server token: generated');
      expect(tokensOf(apply(dispatch)).server).not.toBe(server);
    });

    test('an override is the value of its entry, each independently of the other, and stays out of arguments and output', () => {
      const server = token('server');
      const worker = token('worker');

      const both = apply({ ...dispatch, [SERVER]: server, [WORKER]: worker });
      expect(both.status).toBe(0);
      expect(secretData(both)).toMatchObject({ 'plugin-server-token': server, 'plugin-worker-token': worker });
      expectOffArgv(both, [server, worker]);

      const only = apply({ ...dispatch, [WORKER]: worker });
      expect(only.status).toBe(0);
      expect(tokensOf(only).worker).toBe(worker);
      expect(tokensOf(only).server).toMatch(GENERATED);
    });

    test('an empty override counts as unset', () => {
      const run = apply({ ...dispatch, [SERVER]: '', [WORKER]: '' });

      expect(run.status).toBe(0);
      expect(tokensOf(run).server).toMatch(GENERATED);
      expect(tokensOf(run).worker).toMatch(GENERATED);
    });

    test('the cluster already holds valid tokens: they are written back as they are, nothing is restarted and the notice is not printed', () => {
      const run = apply({ ...dispatch, ...inCluster(KEPT_SERVER, KEPT_WORKER) });

      expect(run.status).toBe(0);
      expect(secretData(run)).toMatchObject({ 'plugin-server-token': KEPT_SERVER, 'plugin-worker-token': KEPT_WORKER });
      expect(restarts(run)).toEqual([]);
      expect(run.output).not.toContain(PLUGIN_RESTART);
      expect(run.output).toContain('Plugin server token: kept the one in the cluster');
      expectOffArgv(run, [KEPT_SERVER, KEPT_WORKER]);
    });

    test.each([
      ['only the server token', inCluster(KEPT_SERVER), 'server'],
      ['only the worker token', inCluster(undefined, KEPT_WORKER), 'worker'],
    ] as Array<[string, Record<string, string>, 'server' | 'worker']>)('the cluster holds %s: it is kept, the other is generated and different, and nothing is announced', (_name, env, which) => {
      const run = apply({ ...dispatch, ...env });
      const { server, worker } = tokensOf(run);

      expect(run.status).toBe(0);
      expect(which === 'server' ? server : worker).toBe(which === 'server' ? KEPT_SERVER : KEPT_WORKER);
      expect(which === 'server' ? worker : server).toMatch(GENERATED);
      expect(worker).not.toBe(server);
      expect(run.output).not.toContain(PLUGIN_RESTART);
    });

    test('the cluster still holds the old strings, in their own keys or swapped: replaced by generated tokens, and the notice with the two restart commands is printed after the Secret is written and again at the end, but nothing is restarted', () => {
      for (const [server, worker] of [[OLD_STRINGS[0], OLD_STRINGS[1]], [OLD_STRINGS[1], OLD_STRINGS[0]]]) {
        const run = apply({ ...dispatch, ...inCluster(server, worker) });

        expect(run.status).toBe(0);
        const tokens = tokensOf(run);
        expect(tokens.server).toMatch(GENERATED);
        expect(tokens.worker).toMatch(GENERATED);
        expect(tokens.worker).not.toBe(tokens.server);
        expect(restarts(run)).toEqual([]);
        expect(occurrences(run.output, PLUGIN_RESTART)).toBe(2);
        expect(occurrences(run.output, SERVER_RESTART)).toBe(2);
        expect(run.output).toContain('replacing it with a generated one');
        // the stub says when a manifest is applied: the first is the namespace, the second the Secret, and the notice follows that one
        const applied = run.output.split('STUB: a manifest was applied');
        expect(applied.length - 1).toBeGreaterThanOrEqual(2);
        expect(run.output.indexOf(PLUGIN_RESTART)).toBeGreaterThan(applied.slice(0, 2).join('STUB: a manifest was applied').length);
        expect(run.output.indexOf('replacing it with a generated one')).toBeLessThan(applied.slice(0, 2).join('STUB: a manifest was applied').length);
        expect(run.output.lastIndexOf(PLUGIN_RESTART)).toBeGreaterThan(run.output.indexOf('is available at'));
        expectOffArgv(run, [tokens.server, tokens.worker, ...OLD_STRINGS]);
      }
    });

    test.each([
      ['31 characters', token('short', 31)],
      ['a space inside', `${token('spaced').slice(0, 20)} ${token('spaced').slice(20)}`],
      ['a non-ASCII character', `${token('accent').slice(0, 20)}é${token('accent').slice(20)}`],
      ['a line break between two valid lines', `${token('first')}\n${token('second')}`],
    ])('the cluster holds a value that is not 32 or more visible ASCII characters on one line (%s), in either key: replaced by a generated one and announced, never printed', (_name, bad) => {
      for (const env of [inCluster(bad, KEPT_WORKER), inCluster(KEPT_SERVER, bad)]) {
        const run = apply({ ...dispatch, ...env });
        const badIsServer = env.STUB_PLUGIN_SERVER_B64 === b64(bad);
        const { server, worker } = tokensOf(run);

        expect(run.status).toBe(0);
        expect(badIsServer ? server : worker).toMatch(GENERATED);
        expect(badIsServer ? worker : server).toBe(badIsServer ? KEPT_WORKER : KEPT_SERVER);
        expect(occurrences(run.output, PLUGIN_RESTART)).toBe(2);
        expect(run.output).not.toContain(bad.slice(0, 20));
      }
    });

    // Review CR-002 and CR-003: bytes that decode from base64 but are not UTF-8 text are a value the plugin refuses, not a failed read: they
    // are replaced like any other refused value, as the shell script does, and the script goes on. So is a NUL byte, which the shell script
    // has to look for before it reads the value into a variable (a command substitution drops it).
    test.each([
      ['0xff between valid characters', Buffer.concat([Buffer.from(token('binary').slice(0, 20)), Buffer.from([0xff, 0xfe]), Buffer.from(token('binary').slice(20))])],
      ['a lone continuation byte at the end', Buffer.concat([Buffer.from(token('binary')), Buffer.from([0x80])])],
      ['a NUL between valid characters', Buffer.concat([Buffer.from(token('binary').slice(0, 20)), Buffer.from([0x00]), Buffer.from(token('binary').slice(20))])],
      ['a NUL at the end', Buffer.concat([Buffer.from(token('binary')), Buffer.from([0x00])])],
      ['a lone NUL', Buffer.from([0x00])],
    ])('the cluster holds bytes that are not text (not UTF-8, or a NUL) (%s), in either key: replaced by a generated one and announced, not a failed read', (_name, bytes) => {
      for (const env of [{ STUB_PLUGIN_SERVER_B64: bytes.toString('base64'), STUB_PLUGIN_WORKER_B64: b64(KEPT_WORKER) }, { STUB_PLUGIN_SERVER_B64: b64(KEPT_SERVER), STUB_PLUGIN_WORKER_B64: bytes.toString('base64') }]) {
        const run = apply({ ...dispatch, ...env });
        const badIsServer = env.STUB_PLUGIN_SERVER_B64 === bytes.toString('base64');
        const { server, worker } = tokensOf(run);

        expect(run.status).toBe(0);
        expect(badIsServer ? server : worker).toMatch(GENERATED);
        expect(badIsServer ? worker : server).toBe(badIsServer ? KEPT_WORKER : KEPT_SERVER);
        expect(occurrences(run.output, PLUGIN_RESTART)).toBe(2);
        expect(run.output).not.toContain('Cannot read the plugin tokens');
      }
    });

    // The plugin (auth.ts) and its caller (plugin-client.ts) trim a token, so a value with a trailing newline (`kubectl create secret
    // --from-file`) is the same credential: it is kept without the newline, nothing counts as changed, and nothing needs a restart.
    test('a trailing newline in the cluster value is dropped by the read, and the value is still kept: nothing changed', () => {
      const run = apply({ ...dispatch, STUB_PLUGIN_SERVER_B64: b64(`${KEPT_SERVER}\n`), STUB_PLUGIN_WORKER_B64: b64(`${KEPT_WORKER}\n\n`) });

      expect(run.status).toBe(0);
      expect(secretData(run)).toMatchObject({ 'plugin-server-token': KEPT_SERVER, 'plugin-worker-token': KEPT_WORKER });
      expect(occurrences(run.output, PLUGIN_RESTART)).toBe(0);
    });

    test('the cluster holds the same valid value in both keys: the server token is kept, the worker token is generated, and they differ', () => {
      const run = apply({ ...dispatch, ...inCluster(KEPT_SERVER, KEPT_SERVER) });
      const { server, worker } = tokensOf(run);

      expect(run.status).toBe(0);
      expect(server).toBe(KEPT_SERVER);
      expect(worker).toMatch(GENERATED);
    });

    test.each([
      ['the worker variable equals the server token the cluster holds', { [WORKER]: KEPT_SERVER }, 'server'],
      ['the server variable equals the worker token the cluster holds', { [SERVER]: KEPT_WORKER }, 'worker'],
    ] as Array<[string, Record<string, string>, 'server' | 'worker']>)('%s: the variable is used as it is, and a generated token replaces the one it equals', (_name, env, replaced) => {
      const run = apply({ ...dispatch, ...env, ...inCluster(KEPT_SERVER, KEPT_WORKER) });
      const { server, worker } = tokensOf(run);

      expect(run.status).toBe(0);
      expect(server).not.toBe(worker);
      expect(replaced === 'server' ? server : worker).toMatch(GENERATED);
      expect(replaced === 'server' ? worker : server).toBe(Object.values(env)[0]);
    });

    // Two generated values can never be equal: a value equal to the other token is made again, and stopped on after three tries.
    test('openssl repeats the server token the cluster holds: the worker token is made again and differs from it', () => {
      const same = 'a'.repeat(64);
      const run = apply({ ...dispatch, ...inCluster(same), STUB_OPENSSL_SEQUENCE: `${same} ${'b'.repeat(64)}` });

      expect(run.status).toBe(0);
      expect(tokensOf(run)).toEqual({ server: same, worker: 'b'.repeat(64) });
    });

    test.each([
      ['the other token', inCluster('a'.repeat(64)), 'a'.repeat(64)],
      ['one value for both tokens', {}, 'c'.repeat(64)],
    ])('openssl keeps repeating %s: the script stops with an error before the Secret is written, and prints no token', (_name, env, repeated) => {
      const run = apply({ ...dispatch, ...env, STUB_OPENSSL_SEQUENCE: repeated });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot generate the plugin');
      expect(run.output).not.toContain(repeated);
      expect(wroteSecret(run)).toBe(false);
      expect(ranHelm(run)).toBe(false);
    });

    // The Secret held no value for a token: if the plugin's Deployment exists, its pod has another one (the Secret was deleted, or
    // lost the keys in a helm rollback), so the tokens count as changed. A first deploy has no Deployment; a failed read of it counts
    // as "exists" (a notice does no harm); and a Secret that holds both tokens reads no Deployment at all.
    test.each([
      ['none in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1' }, 2],
      ['only the server token in the cluster, the plugin deployment exists', { STUB_PLUGIN_DEPLOYMENT: '1', ...inCluster(KEPT_SERVER) }, 2],
      ['none in the cluster, the plugin deployment cannot be read', { STUB_PLUGIN_DEPLOYMENT_FAIL: '1' }, 2],
      ['none in the cluster, no plugin deployment (a first deploy)', {}, 0],
      ['both valid in the cluster, the plugin deployment exists: kept', { STUB_PLUGIN_DEPLOYMENT: '1', ...inCluster(KEPT_SERVER, KEPT_WORKER) }, 0],
    ] as Array<[string, Record<string, string>, number]>)('the Secret held no token: %s -> the notice is printed %s times, and nothing is restarted', (_name, env, printed) => {
      const run = apply({ ...dispatch, ...env });

      expect(run.status).toBe(0);
      expect(occurrences(run.output, PLUGIN_RESTART)).toBe(printed);
      expect(occurrences(run.output, 'nlp-ms-stack-agentic-tools deployment exists')).toBe(printed === 0 ? 0 : 1);
      expect(restarts(run)).toEqual([]);
    });

    // Review CR-004: what a failed openssl printed is not randomness, even when it has the shape of a token.
    test('openssl prints a valid-looking token and exits non-zero: it is not accepted, the script stops before the Secret is written, and prints no token', () => {
      const run = apply({ ...dispatch, STUB_OPENSSL_SEQUENCE: `${'d'.repeat(64)} ${'e'.repeat(64)}`, STUB_OPENSSL_EXIT: '1' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot generate the plugin');
      expect(run.output).not.toContain('d'.repeat(64));
      expect(wroteSecret(run)).toBe(false);
      expect(ranHelm(run)).toBe(false);
    });

    // Review CR-005: the server token is made before the worker value the cluster holds is looked at. If openssl made it equal to that value
    // (a one in 2^256 chance, reached here with a stub), the worker value is no longer reusable and the worker token is made new too: the
    // pair stays two different valid tokens, and the cost is a worker rotation that was not needed, which counts as changed.
    test('openssl makes the server token equal to the worker value the cluster holds: that value is not reused, the worker token is made new, and the pair is two different valid tokens', () => {
      const worker = 'a'.repeat(64);
      const run = apply({ ...dispatch, ...inCluster(undefined, worker), STUB_OPENSSL_SEQUENCE: `${worker} ${'b'.repeat(64)}` });

      expect(run.status).toBe(0);
      expect(tokensOf(run)).toEqual({ server: worker, worker: 'b'.repeat(64) });
      expect(occurrences(run.output, PLUGIN_RESTART)).toBe(2);
    });

    // Whitespace around what openssl prints is not a token: only trailing line feeds are dropped, in both scripts.
    test('openssl prints a valid token padded with spaces: it is not accepted, and the script stops before the Secret is written', () => {
      const run = apply({ ...dispatch, STUB_OPENSSL_SEQUENCE: `${'a'.repeat(64)} ${'b'.repeat(64)}`, STUB_OPENSSL_PAD: '1' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot generate the plugin');
      expect(wroteSecret(run)).toBe(false);
      expect(ranHelm(run)).toBe(false);
    });

    test('the cluster Secret cannot be read for the tokens: the script stops before it writes the Secret or runs Helm, names both variables and never generates a value', () => {
      const run = apply({ ...dispatch, STUB_PLUGIN_READ_FAIL: '1' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot read the plugin tokens');
      expect(run.output).toContain(SERVER);
      expect(run.output).toContain(WORKER);
      expect(wroteSecret(run)).toBe(false);
      expect(ranHelm(run)).toBe(false);
    });

    test('a value in the cluster that is not base64 stops it the same way', () => {
      const run = apply({ ...dispatch, STUB_PLUGIN_SERVER_B64: '%%% not base64 %%%' });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('Cannot read the plugin tokens');
      expect(wroteSecret(run)).toBe(false);
    });

    test('the cluster Secret cannot be read and both variables are set: they are used, and the notice is printed (it is not known that nothing changed)', () => {
      const server = token('server');
      const worker = token('worker');
      const run = apply({ ...dispatch, STUB_PLUGIN_READ_FAIL: '1', [SERVER]: server, [WORKER]: worker });

      expect(run.status).toBe(0);
      expect(secretData(run)).toMatchObject({ 'plugin-server-token': server, 'plugin-worker-token': worker });
      expect(occurrences(run.output, PLUGIN_RESTART)).toBe(2);
    });

    test('a variable that differs from the cluster is announced, and the same value is not', () => {
      const differs = apply({ ...dispatch, [SERVER]: token('server'), ...inCluster(KEPT_SERVER, KEPT_WORKER) });
      const same = apply({ ...dispatch, [SERVER]: KEPT_SERVER, ...inCluster(KEPT_SERVER, KEPT_WORKER) });

      expect(occurrences(differs.output, PLUGIN_RESTART)).toBe(2);
      expect(occurrences(same.output, PLUGIN_RESTART)).toBe(0);
      expect(restarts(differs)).toEqual([]);
    });

    test('32 characters are accepted, 31 are refused (the plugin minimum)', () => {
      expect(apply({ ...dispatch, [SERVER]: token('edge', 32) }).status).toBe(0);
      for (const [variable, key] of [[SERVER, 'plugin-server-token'], [WORKER, 'plugin-worker-token']]) {
        const run = apply({ ...dispatch, [variable]: token('edge', 31) });

        expect(run.status).not.toBe(0);
        expect(run.output).toContain(key);
        expect(run.output).toContain(variable);
        expect(run.output).not.toContain(token('edge', 31));
        expect(wroteSecret(run)).toBe(false);
        expect(ranHelm(run)).toBe(false);
      }
    });

    test.each([
      ['a space', (value: string) => `${value.slice(0, 20)} ${value.slice(20)}`],
      ['a tab', (value: string) => `${value.slice(0, 20)}\t${value.slice(20)}`],
      ['a non-ASCII character', (value: string) => `${value.slice(0, 20)}é${value.slice(20)}`],
      ['a trailing space', (value: string) => `${value} `],
    ])('%s in a token of enough length: refused before the Secret is written, naming the key and the variable and not the value', (_name, spoil) => {
      for (const [variable, key] of [[SERVER, 'plugin-server-token'], [WORKER, 'plugin-worker-token']]) {
        const value = spoil(token('spoiled'));
        const run = apply({ ...dispatch, [variable]: value });

        expect(run.status).not.toBe(0);
        expect(run.output).toContain(key);
        expect(run.output).toContain(variable);
        expect(run.output).not.toContain(value.trim());
        expect(run.output).not.toContain(token('spoiled').slice(0, 20));
        expect(wroteSecret(run)).toBe(false);
        expect(ranHelm(run)).toBe(false);
      }
    });

    test('two equal tokens are refused before the Secret is written, naming both keys and not the value', () => {
      const same = token('same');
      const run = apply({ ...dispatch, [SERVER]: same, [WORKER]: same });

      expect(run.status).not.toBe(0);
      expect(run.output).toContain('plugin-server-token and plugin-worker-token hold the same value');
      expect(run.output).not.toContain(same);
      expect(wroteSecret(run)).toBe(false);
      expect(ranHelm(run)).toBe(false);
    });
  });

  test('scripts/nlp-ms.nu keeps no default plugin token: the old strings are only in its list of values to replace, and the variables are only read', () => {
    expect(SCRIPT.match(/dev-only-plugin/g) ?? []).toHaveLength(2);
    expect(SCRIPT).toMatch(/const OLD_PLUGIN_TOKEN_CONSTANTS = \[[^\]]*dev-only-plugin-server[^\]]*dev-only-plugin-worker[^\]]*\]/);
    expect(SCRIPT).not.toMatch(/(^|[^A-Z_])DEV_PLUGIN_(SERVER|WORKER)_TOKEN/m); // the old constants DEV_PLUGIN_SERVER_TOKEN and DEV_PLUGIN_WORKER_TOKEN are gone (NLP_MS_DEV_PLUGIN_* stay)
    expect(SCRIPT.indexOf('select-plugin-tokens')).toBeGreaterThan(-1);
  });

  // GitHub issue #675. The string that `let manifest = $in` makes of the output of `kubectl create` is written into the next
  // external command by a thread of nu, after nu has drawn it with its `table` command; with no terminal, that command runs `tput`
  // for the width: two processes started on that thread while the main thread starts the next stage of the pipeline. Where a pipe
  // is made close-on-exec in a second step (macOS), that stage can inherit the pipes of the `tput`, and the thread then waits for an
  // end of file that the stage keeps from coming. The stage before it never sees the end of its stdin (the thread still holds it): a
  // circular wait, for ever. Bytes are written as they are, so that thread starts nothing. The main thread runs `tput` too, for what
  // it prints, but it does not print while it is in the pipeline, so what a stub `tput` records between `kubectl create secret` and
  // the next call after the pipeline (`helm dependency update`) was started by that thread. The guard holds wherever nu runs
  // (nu runs `tput` without a terminal on Linux too), though only macOS can hang.
  describe('nu hands the Secret manifest to kubectl as bytes: nothing runs tput while the pipeline runs (GitHub issue #675)', () => {
    const applyWithTputStub = (env: Record<string, string>): Apply => {
      const stubDir = path.join(suiteDir, 'tput-stub');
      fs.mkdirSync(stubDir, { recursive: true });
      writeExecutable(path.join(stubDir, 'tput'), RECORDING_STUB); // records its calls, prints nothing: nu falls back to its default width
      // the PATH `runNu` gives a run, with the stub `tput` in front
      return apply({ PATH: [stubDir, path.join(suiteDir, 'stubs'), path.dirname(NU as string), '/usr/bin', '/bin'].join(path.delimiter), ...env });
    };

    test.each([
      ['a restart is due: the manifest goes through kubectl annotate --local', { STUB_EXISTING_B64: b64(CLUSTER_DISPATCH), STUB_DEPLOYMENT: '1', STUB_PENDING: 'true' }, true],
      ['no restart is due: the manifest goes to kubectl apply as it is', { STUB_EXISTING_B64: b64(CLUSTER_DISPATCH), STUB_DEPLOYMENT: '1' }, false],
    ] as Array<[string, Record<string, string>, boolean]>)('%s', (_name, env, annotates) => {
      const run = applyWithTputStub(env);

      expect(run.status).toBe(0);
      expect(annotateWritesPending(run)).toBe(annotates);
      const created = callIndex(run, 'kubectl', 'create', 'nlp-ms-secrets');
      const next = callIndex(run, 'helm', 'dependency');
      expect(created).toBeGreaterThan(-1);
      expect(next).toBeGreaterThan(created);
      expect(run.calls.slice(created + 1, next).filter(([tool]) => tool === 'tput')).toEqual([]);
    });
  });
});
