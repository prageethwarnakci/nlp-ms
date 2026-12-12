/**
 * Unit Test: which embeddings credential scripts/deploy-dev-complete.sh (`npm run dev:deploy`) gives the dev cluster
 * (GitHub issue #302).
 *
 * nlp-ms's EmbeddingService (src/core/embedding-service.ts) uses OPENAI_API_KEY when it is set and otherwise
 * EMBEDDINGS_API_KEY (or the legacy CUSTOM_EMBEDDINGS_API_KEY) at EMBEDDINGS_BASE_URL. The dev deploy only ever
 * passed OPENAI_API_KEY to the cluster. Its decision, select_embeddings_credentials, now picks one of four paths:
 *  1. OPENAI_API_KEY set: the Secret gets openai-api-key, as before, and the release pins
 *     nlp-ms.ai.embeddings.baseURL empty so `--reuse-values` cannot keep a URL from an earlier deploy;
 *  2. OPENAI_API_KEY unset, EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL set: the key goes into the Secret as
 *     custom-embeddings-api-key (KB ingest Jobs read it from there by secretKeyRef, never from the server's env,
 *     so it must not go through extraEnv) and the URL into nlp-ms.ai.embeddings.baseURL;
 *  3. OPENAI_API_KEY unset, only one of the two set: the script stops before it changes anything on the cluster;
 *  4. none of the three set: the Secret is written as before and a warning names all three variables.
 * No path prints a key value.
 *
 * The real script runs in bash, copied byte for byte into a sandbox project root at test time, so the stub
 * deploy script it calls next to it and a missing ./corporate-ca.pem are under the test's control. Stub `kubectl`
 * and `helm` first on PATH record every call and exit 0, and the kubeconfig is an empty file, so no cluster is
 * reached. The child process never sees the real environment: every key here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSuiteDir,
  readStubCalls,
  RECORDING_STUB,
  removeSuiteDir,
  writeExecutable,
} from '../ci/_helpers/bash-function';
import { dummyValue } from '../ci/_helpers/ai-key-provider-cases';
import {
  helmUpgradeArgs,
  kubectlArguments,
  NON_EMBEDDINGS_SECRET_KEYS as OTHER_SECRET_KEYS,
  secretLiterals,
} from './_helpers/deploy-calls';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = fs.readFileSync(
  path.join(REPO_ROOT, 'scripts/deploy-dev-complete.sh'),
  'utf-8'
);

const OPENAI_API_KEY = 'fake-openai-key-302-aaaa1111';
const EMBEDDINGS_API_KEY = 'fake-embeddings-key-302-bbbb2222';
const AI_PROVIDER_KEY = 'fake-provider-key-302-cccc3333';
const EMBEDDINGS_BASE_URL = 'https://embeddings.example.test';
const KEY_VALUES = [OPENAI_API_KEY, EMBEDDINGS_API_KEY, AI_PROVIDER_KEY];

const BASE_URL_VALUE = 'nlp-ms.ai.embeddings.baseURL';

const OPENAI_PATH =
  "Embeddings: OPENAI_API_KEY, OpenAI's own endpoint (Secret key openai-api-key)";
const FALLBACK_PATH =
  'Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)';
const IGNORED_NOTE =
  'EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL are ignored: OPENAI_API_KEY is set and wins';
const NO_KEY_WARNING =
  'No embeddings key: set OPENAI_API_KEY, or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL. Embeddings will fail';
const KEY_WITHOUT_URL =
  'EMBEDDINGS_API_KEY is set but EMBEDDINGS_BASE_URL is not, and OPENAI_API_KEY is not set: without a base URL the key would be sent to api.openai.com. Set EMBEDDINGS_BASE_URL too, or set OPENAI_API_KEY';
const URL_WITHOUT_KEY =
  'EMBEDDINGS_BASE_URL is set but EMBEDDINGS_API_KEY is not, and OPENAI_API_KEY is not set: no key would reach that endpoint. Set EMBEDDINGS_API_KEY too, or unset EMBEDDINGS_BASE_URL';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'deploy-dev-embeddings-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  const stubs = path.join(suiteDir, 'stubs');
  fs.mkdirSync(stubs);
  // kubectl records every call, and answers the reads the script makes about the dispatch secret: `get secret
  // nlp-ms-secrets` gives $STUB_EXISTING_B64 (the dispatch secret the cluster already holds; nothing when unset, as
  // `--ignore-not-found` does for a missing Secret), the restart-pending annotation read gives $STUB_PENDING, and
  // `get deployment nlp-ms` names the deployment when $STUB_DEPLOYMENT is set. A `rollout restart` fails when
  // $STUB_RESTART_FAIL is set, and the clearing of the annotation when $STUB_CLEAR_FAIL is set (after being recorded);
  // the nlp-ms-stack Helm upgrade fails when $STUB_HELM_FAIL is set (review CR-005).
  writeExecutable(
    path.join(stubs, 'kubectl'),
    RECORDING_STUB.replace(
      '\n',
      '\ncase "$*" in *"get secret nlp-ms-secrets"*"restart-pending"*) printf %s "${STUB_PENDING:-}"; exit 0 ;; *"get secret nlp-ms-secrets"*) printf %s "${STUB_EXISTING_B64:-}"; exit 0 ;; *"get deployment nlp-ms"*) if [ -n "${STUB_DEPLOYMENT:-}" ]; then echo deployment.apps/nlp-ms; fi; exit 0 ;; esac\n'
    ).replace(
      /exit 0\n$/,
      'case "$*" in *"rollout restart"*) [ -z "${STUB_RESTART_FAIL:-}" ] || exit 1 ;; *"restart-pending-"*) [ -z "${STUB_CLEAR_FAIL:-}" ] || exit 1 ;; esac\nexit 0\n'
    )
  );
  writeExecutable(
    path.join(stubs, 'helm'),
    RECORDING_STUB.replace(
      /exit 0\n$/,
      'case "$*" in *"upgrade --install nlp-ms-stack"*) [ -z "${STUB_HELM_FAIL:-}" ] || exit 1 ;; esac\nexit 0\n'
    )
  );
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

interface Deploy {
  status: number | null;
  /** Everything the script wrote, stdout then stderr. */
  output: string;
  /** Every kubectl, helm and stub-deploy call, in order, each as [tool, ...arguments]. */
  calls: string[][];
}

/** Run the dev deploy with the AI provider settings it requires plus `embeddings`, and nothing else, in its env. */
function deploy(embeddings: Record<string, string>): Deploy {
  caseCounter += 1;
  const work = path.join(suiteDir, `case-${caseCounter}`);
  const scripts = path.join(work, 'project', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  writeExecutable(path.join(scripts, 'deploy-dev-complete.sh'), SCRIPT);
  writeExecutable(path.join(scripts, 'deploy-stubs-to-dev.sh'), RECORDING_STUB);
  const kubeconfig = path.join(work, 'kubeconfig');
  fs.writeFileSync(kubeconfig, '');
  const callsFile = path.join(work, 'calls');

  const result = spawnSync(
    'bash',
    [path.join(scripts, 'deploy-dev-complete.sh'), '--kubeconfig', kubeconfig],
    {
      cwd: work,
      encoding: 'utf-8',
      env: {
        PATH: `${path.join(suiteDir, 'stubs')}${path.delimiter}${process.env.PATH ?? ''}`,
        HOME: work,
        LC_ALL: 'C',
        STUB_CALLS: callsFile,
        AI_PROVIDER: 'deepseek',
        AI_MODEL: 'deepseek-v4-flash',
        AI_PROVIDER_KEY,
        ...embeddings,
      },
    }
  );
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: readStubCalls(callsFile),
  };
}

/** The entries of the nlp-ms-secrets Secret the script writes, by key (literals or env-file lines). */
const secretData = (run: Deploy): Record<string, string> => secretLiterals(run.calls);

/** The arguments of the one `helm upgrade --install nlp-ms-stack` call. */
const stackUpgrade = (run: Deploy): string[] => helmUpgradeArgs(run.calls, 'nlp-ms-stack');

/** Every `--set*` flag of `args` whose value sets something under nlp-ms.ai.embeddings, as [flag, value]. */
function embeddingsSettings(args: string[]): Array<[string, string]> {
  return args.flatMap(
    (arg, i): Array<[string, string]> =>
      arg.startsWith('--set') &&
      args[i + 1]?.startsWith('nlp-ms.ai.embeddings.')
        ? [[arg, args[i + 1]]]
        : []
  );
}

/** No key value in the script's output, and none in what it passes to Helm (where `--reuse-values` would keep it). */
function expectNoKeyLeaked(run: Deploy): void {
  const helmArgs = run.calls
    .filter(([tool]) => tool === 'helm')
    .flat()
    .join('\n');
  for (const value of KEY_VALUES) {
    expect(run.output).not.toContain(value);
    expect(helmArgs).not.toContain(value);
  }
  expect(helmArgs).not.toContain('extraEnv');
}

describe('deploy-dev-complete.sh: the embeddings credential the dev cluster gets (GitHub issue #302)', () => {
  test('1. OPENAI_API_KEY set: the Secret gets openai-api-key and no custom-embeddings-api-key, the release pins nlp-ms.ai.embeddings.baseURL empty, and the log names the OpenAI path', () => {
    const run = deploy({ OPENAI_API_KEY });

    expect(run.status).toBe(0);
    const data = secretData(run);
    expect(Object.keys(data).sort()).toEqual(
      [...OTHER_SECRET_KEYS, 'openai-api-key'].sort()
    );
    expect(data['openai-api-key']).toBe(OPENAI_API_KEY);
    expect(embeddingsSettings(stackUpgrade(run))).toEqual([
      ['--set-string', `${BASE_URL_VALUE}=`],
    ]);
    expect(stackUpgrade(run)).toContain('--reuse-values');
    expect(run.output).toContain(OPENAI_PATH);
    expect(run.output).not.toContain(IGNORED_NOTE);
    expectNoKeyLeaked(run);
  });

  test.each([
    ['both EMBEDDINGS_* set', { EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL }],
    ['only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }],
    ['only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }],
  ])(
    '1. OPENAI_API_KEY set and %s: OPENAI_API_KEY wins with the same Secret and values, and the log says the EMBEDDINGS_* variables are ignored',
    (_name, embeddings) => {
      const run = deploy({ OPENAI_API_KEY, ...embeddings });

      expect(run.status).toBe(0);
      const data = secretData(run);
      expect(Object.keys(data).sort()).toEqual(
        [...OTHER_SECRET_KEYS, 'openai-api-key'].sort()
      );
      expect(data['openai-api-key']).toBe(OPENAI_API_KEY);
      expect(embeddingsSettings(stackUpgrade(run))).toEqual([
        ['--set-string', `${BASE_URL_VALUE}=`],
      ]);
      expect(run.output).toContain(OPENAI_PATH);
      expect(run.output).toContain(IGNORED_NOTE);
      expectNoKeyLeaked(run);
    }
  );

  test.each([
    ['OPENAI_API_KEY unset', {}],
    ['OPENAI_API_KEY empty', { OPENAI_API_KEY: '' }],
  ])(
    '2. %s, EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL set: the Secret gets custom-embeddings-api-key and no openai-api-key, the release sets the base URL as a string, and the log names the fallback path',
    (_name, openai) => {
      const run = deploy({
        ...openai,
        EMBEDDINGS_API_KEY,
        EMBEDDINGS_BASE_URL,
      });

      expect(run.status).toBe(0);
      const data = secretData(run);
      expect(Object.keys(data).sort()).toEqual(
        [...OTHER_SECRET_KEYS, 'custom-embeddings-api-key'].sort()
      );
      expect(data['custom-embeddings-api-key']).toBe(EMBEDDINGS_API_KEY);
      expect(embeddingsSettings(stackUpgrade(run))).toEqual([
        ['--set-string', `${BASE_URL_VALUE}=${EMBEDDINGS_BASE_URL}`],
      ]);
      expect(stackUpgrade(run)).toContain('--reuse-values');
      expect(run.output).toContain(FALLBACK_PATH);
      expect(run.output).not.toContain(OPENAI_PATH);
      expectNoKeyLeaked(run);
    }
  );

  test.each([
    ['only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }, KEY_WITHOUT_URL],
    ['only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }, URL_WITHOUT_KEY],
    [
      'only EMBEDDINGS_API_KEY set, OPENAI_API_KEY empty',
      { OPENAI_API_KEY: '', EMBEDDINGS_API_KEY },
      KEY_WITHOUT_URL,
    ],
  ])(
    '3. OPENAI_API_KEY unset and %s: the script stops with exit 1 and its error before it changes anything on the cluster',
    (_name, embeddings, error) => {
      const run = deploy(embeddings);

      expect(run.status).toBe(1);
      expect(run.output).toContain(`[ERROR]\u001b[0m ${error}`);
      // Only the connectivity check ran: no Secret, no Helm release, no CNPG operator, no stub deploy.
      expect(run.calls).toEqual([['kubectl', 'cluster-info']]);
      expectNoKeyLeaked(run);
    }
  );

  test('4. none of the three set: the Secret is written as before (openai-api-key empty, no custom-embeddings-api-key), the release keeps its own nlp-ms.ai.embeddings values, and the warning names all three variables', () => {
    const run = deploy({});

    expect(run.status).toBe(0);
    const data = secretData(run);
    expect(Object.keys(data).sort()).toEqual(
      [...OTHER_SECRET_KEYS, 'openai-api-key'].sort()
    );
    expect(data['openai-api-key']).toBe('');
    expect(embeddingsSettings(stackUpgrade(run))).toEqual([]);
    expect(run.output).toContain(`[WARN]\u001b[0m ${NO_KEY_WARNING}`);
    expect(run.output).not.toContain(OPENAI_PATH);
    expect(run.output).not.toContain(FALLBACK_PATH);
    expectNoKeyLeaked(run);
  });
});

describe('deploy-dev-complete.sh: what the nlp-ms-secrets Secret holds and how the values reach kubectl (GitHub issue #426)', () => {
  const ENV_SECRETS: Record<string, string> = {
    NLP_MS_GIT_TOKEN: dummyValue('git'),
    NLP_MS_DEV_AUTH_TOKEN: dummyValue('auth'),
    ANTHROPIC_API_KEY: dummyValue('anthropic'),
    NLP_MS_DISPATCH_TOKEN_SECRET: dummyValue('dispatch'),
    NLP_MS_IC_MS_BEARER_TOKEN: dummyValue('ic'),
    NLP_MS_ID_MS_BEARER_TOKEN: dummyValue('id'),
    OPENAI_API_KEY,
  };
  const GENERATED = /^[0-9a-f]{64}$/;

  test('no secret value is in the arguments of any kubectl call (they would show in `ps` and /proc/<pid>/cmdline), and every value still reaches the Secret', () => {
    const run = deploy(ENV_SECRETS);

    expect(run.status).toBe(0);
    const args = kubectlArguments(run.calls).join('\n');
    for (const value of [...Object.values(ENV_SECRETS), AI_PROVIDER_KEY]) {
      expect(args).not.toContain(value);
      expect(run.output).not.toContain(value);
    }
    expect(secretData(run)).toEqual({
      'git-token': ENV_SECRETS.NLP_MS_GIT_TOKEN,
      'auth-token': ENV_SECRETS.NLP_MS_DEV_AUTH_TOKEN,
      'anthropic-api-key': ENV_SECRETS.ANTHROPIC_API_KEY,
      'openai-api-key': OPENAI_API_KEY,
      'ai-provider-key': AI_PROVIDER_KEY,
      'dispatch-token-secret': ENV_SECRETS.NLP_MS_DISPATCH_TOKEN_SECRET,
      'ic-ms-bearer-token': ENV_SECRETS.NLP_MS_IC_MS_BEARER_TOKEN,
      'id-ms-bearer-token': ENV_SECRETS.NLP_MS_ID_MS_BEARER_TOKEN,
    });
  });

  test('the embeddings fallback key stays out of kubectl arguments too', () => {
    const run = deploy({ EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL });

    expect(kubectlArguments(run.calls).join('\n')).not.toContain(EMBEDDINGS_API_KEY);
    expect(secretData(run)['custom-embeddings-api-key']).toBe(EMBEDDINGS_API_KEY);
  });

  test('NLP_MS_DISPATCH_TOKEN_SECRET unset: the Secret gets a generated 64-hex dispatch-token-secret, different on every deploy, never the old constant', () => {
    const first = secretData(deploy({ OPENAI_API_KEY }))['dispatch-token-secret'];
    const second = secretData(deploy({ OPENAI_API_KEY }))['dispatch-token-secret'];

    expect(first).toMatch(GENERATED);
    expect(second).toMatch(GENERATED);
    expect(second).not.toBe(first);
    expect([first, second]).not.toContain('my-secret-token');
  });
});

describe('deploy-dev-complete.sh: a changed dispatch secret reaches the running server, and an unusable value stops the deploy (GitHub issue #426, review CR-001 and CR-003 of PR #503)', () => {
  const b64 = (text: string): string => Buffer.from(text).toString('base64');
  const callLines = (run: Deploy): string[] => run.calls.map((call) => call.join(' '));
  const indexOfCall = (run: Deploy, text: string): number => callLines(run).findIndex((line) => line.includes(text));

  test('the cluster still holds an old constant: the deployment restarts after the Helm upgrade and before it is awaited, so the new secret is in force', () => {
    const run = deploy({ OPENAI_API_KEY, STUB_EXISTING_B64: b64('my-secret-token') });

    expect(run.status).toBe(0);
    const upgrade = indexOfCall(run, 'upgrade --install nlp-ms-stack');
    const restart = indexOfCall(run, 'rollout restart deployment/nlp-ms');
    const status = indexOfCall(run, 'rollout status deployment/nlp-ms');
    expect(upgrade).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(upgrade);
    expect(status).toBeGreaterThan(restart);
    expect(secretData(run)['dispatch-token-secret']).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a different NLP_MS_DISPATCH_TOKEN_SECRET than the cluster holds restarts the deployment too', () => {
    const run = deploy({
      OPENAI_API_KEY,
      NLP_MS_DISPATCH_TOKEN_SECRET: dummyValue('new-dispatch'),
      STUB_EXISTING_B64: b64(dummyValue('old-dispatch')),
    });

    expect(indexOfCall(run, 'rollout restart deployment/nlp-ms')).toBeGreaterThan(-1);
  });

  test.each([
    ['a first deploy, nothing in the cluster', {}],
    ['a kept value', { STUB_EXISTING_B64: b64(dummyValue('kept-dispatch')) }],
  ] as Array<[string, Record<string, string>]>)('%s: no restart (the pod already has the value, or there is none)', (_name, env) => {
    const run = deploy({ OPENAI_API_KEY, ...env });

    expect(run.status).toBe(0);
    expect(indexOfCall(run, 'rollout restart')).toBe(-1);
    expect(indexOfCall(run, 'rollout status deployment/nlp-ms')).toBeGreaterThan(-1);
  });

  test.each([
    ['a newline', 'AI_PROVIDER_KEY', 'fake-provider-key-302\nINJECTED'],
    ['a carriage return', 'ANTHROPIC_API_KEY', 'fake-anthropic-key-302\r'],
  ])('%s in a value stops the deploy before kubectl writes the Secret, naming the key and not the value', (_name, variable, value) => {
    const run = deploy({ OPENAI_API_KEY, [variable]: value });

    expect(run.status).not.toBe(0);
    expect(run.calls.some(([tool, ...args]) => tool === 'kubectl' && args.includes('nlp-ms-secrets'))).toBe(false);
    expect(indexOfCall(run, 'upgrade --install nlp-ms-stack')).toBe(-1);
    expect(run.output).not.toContain('INJECTED');
    expect(run.output).not.toContain(value.split('\n')[0].replace('\r', ''));
  });
});

describe('deploy-dev-complete.sh: a restart for a changed dispatch secret survives a run that dies before it (GitHub issue #426, review CR-005 of PR #503)', () => {
  const b64 = (text: string): string => Buffer.from(text).toString('base64');
  const callLines = (run: Deploy): string[] => run.calls.map((call) => call.join(' '));
  const indexOfCall = (run: Deploy, text: string): number => callLines(run).findIndex((line) => line.includes(text));
  const MARK = 'annotate --local';
  const PENDING = 'nlp-ms.dev/restart-pending';
  const CLEAR = `annotate secret nlp-ms-secrets ${PENDING}-`;
  const MANUAL = 'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms';
  const OLD = { STUB_EXISTING_B64: b64('my-secret-token') };

  test('a replaced value is written with the restart-pending annotation (the same piped apply as the Secret), restarted after the upgrade, and the annotation is cleared once the restart succeeded', () => {
    const run = deploy({ OPENAI_API_KEY, ...OLD });

    expect(run.status).toBe(0);
    const mark = indexOfCall(run, MARK);
    expect(mark).toBeGreaterThan(-1);
    expect(callLines(run)[mark]).toContain(`${PENDING}=true`);
    const restart = indexOfCall(run, 'rollout restart deployment/nlp-ms');
    const clear = indexOfCall(run, CLEAR);
    expect(restart).toBeGreaterThan(indexOfCall(run, 'upgrade --install nlp-ms-stack'));
    expect(clear).toBeGreaterThan(restart);
    expect(indexOfCall(run, 'rollout status deployment/nlp-ms')).toBeGreaterThan(clear);
    expect(run.output).not.toContain('not been restarted');
  });

  test.each([
    ['a first deploy', {}],
    ['a kept value, nothing pending', { STUB_EXISTING_B64: b64(dummyValue('kept-dispatch')) }],
  ] as Array<[string, Record<string, string>]>)('%s: no annotation is written, no restart, nothing to clear', (_name, env) => {
    const run = deploy({ OPENAI_API_KEY, ...env });

    expect(run.status).toBe(0);
    expect(indexOfCall(run, PENDING)).toBe(-1);
    expect(indexOfCall(run, 'rollout restart')).toBe(-1);
  });

  test('helm upgrade fails after the Secret was written: the script exits non-zero, the annotation is already on the Secret, the pod is not restarted, the annotation is not cleared, and the output says how to restart by hand', () => {
    const run = deploy({ OPENAI_API_KEY, ...OLD, STUB_HELM_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(indexOfCall(run, MARK)).toBeGreaterThan(-1);
    expect(indexOfCall(run, 'rollout restart')).toBe(-1);
    expect(indexOfCall(run, CLEAR)).toBe(-1);
    expect(run.output).toContain('not been restarted');
    expect(run.output).toContain(MANUAL);
    expect(run.output).toContain('next');
  });

  test('the restart itself fails: exit 1, the annotation stays on the Secret, and the output names the manual command and that the next deploy restarts', () => {
    const run = deploy({ OPENAI_API_KEY, ...OLD, STUB_RESTART_FAIL: '1' });

    expect(run.status).toBe(1);
    expect(indexOfCall(run, CLEAR)).toBe(-1);
    expect(run.output).toContain('[ERROR]');
    expect(run.output).toContain(MANUAL);
    expect(run.output).toContain('next');
  });

  test('the next run, with the new value now in the cluster and the annotation still on it: the value is kept, the annotation is written again with the Secret, and the pod restarts and the annotation clears', () => {
    const run = deploy({ OPENAI_API_KEY, STUB_EXISTING_B64: b64(dummyValue('new-generated')), STUB_PENDING: 'true' });

    expect(run.status).toBe(0);
    expect(secretData(run)['dispatch-token-secret']).toBe(dummyValue('new-generated'));
    expect(callLines(run)[indexOfCall(run, MARK)]).toContain(`${PENDING}=true`);
    const restart = indexOfCall(run, 'rollout restart deployment/nlp-ms');
    expect(restart).toBeGreaterThan(indexOfCall(run, 'upgrade --install nlp-ms-stack'));
    expect(indexOfCall(run, CLEAR)).toBeGreaterThan(restart);
  });

  test('the Secret exists without the key and the deployment exists: a new value is generated and the pod restarts', () => {
    const run = deploy({ OPENAI_API_KEY, STUB_EXISTING_B64: '', STUB_DEPLOYMENT: '1' });

    expect(run.status).toBe(0);
    expect(secretData(run)['dispatch-token-secret']).toMatch(/^[0-9a-f]{64}$/);
    expect(indexOfCall(run, 'rollout restart deployment/nlp-ms')).toBeGreaterThan(-1);
    expect(indexOfCall(run, CLEAR)).toBeGreaterThan(-1);
  });

  test('clearing the annotation fails after a good restart: a warning, exit 0 (the next deploy restarts once more, which does no harm)', () => {
    const run = deploy({ OPENAI_API_KEY, ...OLD, STUB_CLEAR_FAIL: '1' });

    expect(run.status).toBe(0);
    expect(run.output).toContain('[WARN]');
    expect(run.output).toContain(PENDING);
  });

  test('no secret value reaches a kubectl argument or the log in any of these paths', () => {
    const value = dummyValue('chosen-dispatch');
    const run = deploy({ OPENAI_API_KEY, NLP_MS_DISPATCH_TOKEN_SECRET: value, STUB_EXISTING_B64: b64(dummyValue('old-dispatch')), STUB_HELM_FAIL: '1' });

    expect(run.status).not.toBe(0);
    expect(kubectlArguments(run.calls).join('\n')).not.toContain(value);
    expect(run.output).not.toContain(value);
    expect(run.output).not.toContain(OPENAI_API_KEY);
  });
});
