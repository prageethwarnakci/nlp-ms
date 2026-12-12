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
  *"get secret nlp-ms-secrets"*"restart-pending"*)
    if [ -n "\${STUB_PENDING_READ_FAIL:-}" ]; then echo 'Unable to connect to the server' >&2; exit 1; fi
    printf %s "\${STUB_PENDING:-}"; exit 0 ;;
  *"get deployment nlp-ms"*)
    if [ -n "\${STUB_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms; fi; exit 0 ;;
  *"rollout restart"*)
    if [ -n "\${STUB_RESTART_FAIL:-}" ]; then echo 'error: restart failed' >&2; exit 1; fi ;;
esac
`;
const KUBECTL_STUB = RECORDING_STUB.slice(0, RECORDING_STUB.lastIndexOf('exit 0\n')) + ANSWERS + 'exit 0\n';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'nlp-ms-nu-secrets-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

/** Run `main apply nlp-ms` with the secret fixtures above (unless `env` overrides them) and the AI provider key. */
function apply(env: Record<string, string> = {}, args: string[] = SECRET_FLAGS): Apply {
  caseCounter += 1;
  return applyNlpMs(NU as string, suiteDir, String(caseCounter), { AI_PROVIDER: 'deepseek', AI_PROVIDER_KEY: 'fake-provider-key-500', ...SECRET_ENV, ...env }, args);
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

    test('the dispatch secret is not written to .env (the other tokens are not read back from there)', () => {
      const run = apply({ NLP_MS_DISPATCH_TOKEN_SECRET: ENV_DISPATCH });

      expect(run.dotenv).not.toContain(ENV_DISPATCH);
      expect(run.dotenv).not.toContain('DISPATCH');
    });
  });
});
