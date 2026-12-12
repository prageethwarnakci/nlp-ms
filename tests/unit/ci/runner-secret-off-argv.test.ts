/**
 * Unit Test: the integration runner's nlp-ms-secrets Secret never reaches kubectl's argv (GitHub issue #499).
 *
 * tests/integration/infrastructure/run-integration-tests.sh used to create the Secret with one
 * `--from-literal=key=value` argument per entry, so the real AI_PROVIDER_KEY, ANTHROPIC_*, git and embeddings
 * values were in kubectl's argv, readable with `ps` or /proc/<pid>/cmdline by other users of a CI runner or dev
 * host while kubectl ran. The runner now passes them as `--from-env-file=<(...)`, the way
 * scripts/deploy-dev-complete.sh does (#426). This file runs the runner's own functions in bash with a kubectl
 * stub first on PATH, which records every argument it is given and the content of every --from-env-file it is
 * given, and pins:
 *  - no argument of any kubectl call holds any secret value (nor a --from-literal entry at all), and the Secret
 *    still gets every entry, with the values as they were (a leading # or spaces included);
 *  - a value kubectl --from-env-file would not store as it is (a line break, 64 KiB or more, invalid UTF-8)
 *    stops the run before kubectl is called, and the error names the key, never the value;
 *  - the runner's source holds no --from-literal argument any more.
 * Every value here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, extractBashFunction, readStubCalls, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';
const RUNNER = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf-8');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'runner-secret-off-argv');

const FUNCTIONS = [
  'select_test_embeddings_credentials',
  'test_secret_entries',
  'validate_test_secret_entries',
  'print_test_secret_entries',
  'apply_test_secret',
];

/** kubectl stub: records its argv (as RECORDING_STUB does) and appends the content of every --from-env-file to $STUB_ENVFILE. */
const KUBECTL_STUB = `#!/usr/bin/env bash
line="kubectl"
for a in "$@"; do line+=$'\\037'"$a"; done
printf '%s\\n' "$line" >> "$STUB_CALLS"
for a in "$@"; do
  case "$a" in
    --from-env-file=*) cat "\${a#--from-env-file=}" >> "$STUB_ENVFILE" ;;
    -) cat > /dev/null ;;
  esac
done
exit 0
`;

const SECRETS = {
  AI_PROVIDER_KEY: 'fake-provider-key-499-aaaa1111',
  ANTHROPIC_API_KEY: 'fake-anthropic-key-499-bbbb2222',
  GITHUB_TOKEN: 'fake-git-token-499-dddd4444',
  OPENAI_API_KEY: 'fake-openai-key-499-eeee5555',
  TEST_AUTH_TOKEN: 'fake-test-auth-499-ffff6666',
};

let suiteDir: string;
let stubDir: string;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  stubDir = path.join(suiteDir, 'bin');
  fs.mkdirSync(stubDir);
  writeExecutable(path.join(stubDir, 'kubectl'), KUBECTL_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

let runNumber = 0;

/** Run the runner's secret step (its own function text, plus `before` shell lines) with `env`; kubectl's recorded calls and env-file content. */
function runSecretStep(env: Record<string, string>, before: string[] = []) {
  const runDir = path.join(suiteDir, `run-${runNumber++}`);
  fs.mkdirSync(runDir);
  const calls = path.join(runDir, 'calls');
  const envFile = path.join(runDir, 'envfile');
  const script = [
    'set -e',
    'log_info() { echo "[INFO] $1"; }',
    'log_error() { echo "[ERROR] $1"; }',
    ...FUNCTIONS.map(name => extractBashFunction(RUNNER, name, RUNNER_PATH)),
    ...before,
    'select_test_embeddings_credentials',
    'apply_test_secret',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    env: {
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      HOME: path.join(REPO_ROOT, 'tmp'),
      STUB_CALLS: calls,
      STUB_ENVFILE: envFile,
      ...SECRETS,
      ...env,
    },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: readStubCalls(calls),
    envFile: fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : '',
  };
}

describe('run-integration-tests.sh: the Secret is written without secrets in kubectl argv (GitHub issue #499)', () => {
  test('no kubectl argument holds a secret value, and the Secret still gets every entry', () => {
    const run = runSecretStep({});

    expect(run.status, run.output).toBe(0);
    const argv = run.calls.flatMap(call => call.slice(1));
    expect(argv.length).toBeGreaterThan(0);
    for (const value of Object.values(SECRETS)) {
      for (const arg of argv) expect(arg, `an argument of kubectl holds ${value}`).not.toContain(value);
      expect(run.envFile).toContain(`=${value}\n`);
    }
    expect(argv.filter(arg => arg.startsWith('--from-literal'))).toEqual([]);

    const create = run.calls.filter(([, ...args]) => args.includes('create') && args.includes('nlp-ms-secrets'));
    expect(create).toHaveLength(1);
    expect(create[0].filter(arg => arg.startsWith('--from-env-file='))).toHaveLength(1);
    expect(run.calls.filter(([, ...args]) => args[0] === 'apply')).toHaveLength(1);
  });

  test('the Secret holds the same keys and values the --from-literal arguments gave it', () => {
    const run = runSecretStep({ NLP_MS_ANTHROPIC_API_KEY: 'fake-nlp-ms-anthropic-499', NLP_MS_GIT_TOKEN: 'fake-nlp-ms-git-499' });

    expect(run.status, run.output).toBe(0);
    expect(run.envFile.split('\n').filter(Boolean).sort()).toEqual(
      [
        `ai-provider-key=${SECRETS.AI_PROVIDER_KEY}`,
        'anthropic-api-key=fake-nlp-ms-anthropic-499',
        `openai-api-key=${SECRETS.OPENAI_API_KEY}`,
        `auth-token=${SECRETS.TEST_AUTH_TOKEN}`,
        'git-token=fake-nlp-ms-git-499',
        'dispatch-token-secret=integration-test-dispatch-secret',
        'ic-ms-bearer-token=integration-test-bearer',
        'id-ms-bearer-token=integration-test-bearer',
      ].sort()
    );
  });

  test('an ANTHROPIC_AUTH_TOKEN in the environment is not copied into the Secret (GitHub issue #545)', () => {
    const run = runSecretStep({ ANTHROPIC_AUTH_TOKEN: 'fake-anthropic-token-545-cccc3333' });

    expect(run.status, run.output).toBe(0);
    expect(run.envFile).not.toContain('anthropic-auth-token');
    expect(run.envFile).not.toContain('fake-anthropic-token-545-cccc3333');
    for (const arg of run.calls.flatMap(call => call.slice(1))) expect(arg).not.toContain('fake-anthropic-token-545-cccc3333');
    expect(run.envFile.split('\n').filter(Boolean).map(line => line.slice(0, line.indexOf('='))).sort()).toEqual(
      ['ai-provider-key', 'anthropic-api-key', 'auth-token', 'dispatch-token-secret', 'git-token', 'ic-ms-bearer-token', 'id-ms-bearer-token', 'openai-api-key']
    );
  });

  test('the git-token entry falls back to GITHUB_TOKEN, and is empty with neither token set', () => {
    expect(runSecretStep({}).envFile).toContain(`git-token=${SECRETS.GITHUB_TOKEN}\n`);
    expect(runSecretStep({ GITHUB_TOKEN: '' }).envFile).toContain('git-token=\n');
  });

  test('the embeddings fallback key is written as custom-embeddings-api-key, also off argv', () => {
    const run = runSecretStep({ OPENAI_API_KEY: '', EMBEDDINGS_API_KEY: 'fake-embeddings-key-499', EMBEDDINGS_BASE_URL: 'https://embeddings.example.test/v1' });

    expect(run.status, run.output).toBe(0);
    expect(run.envFile).toContain('custom-embeddings-api-key=fake-embeddings-key-499\n');
    expect(run.envFile).not.toContain('openai-api-key=');
    for (const arg of run.calls.flatMap(call => call.slice(1))) expect(arg).not.toContain('fake-embeddings-key-499');
  });

  test('a value with a leading # or spaces, or an = inside, is passed as it is', () => {
    const run = runSecretStep({ AI_PROVIDER_KEY: '#hash=ed  with spaces ' });

    expect(run.status, run.output).toBe(0);
    expect(run.envFile).toContain('ai-provider-key=#hash=ed  with spaces \n');
  });

  test('the runner holds no --from-literal argument any more', () => {
    const code = RUNNER.split('\n').filter(line => !line.trimStart().startsWith('#'));
    expect(code.filter(line => line.includes('--from-literal'))).toEqual([]);
  });
});

describe('run-integration-tests.sh: a value kubectl --from-env-file would not store as it is stops the run (GitHub issue #499)', () => {
  test.each([
    ['holds a line break', 'first\nsecond', 'holds a line break'],
    ['holds a carriage return', 'first\rsecond', 'holds a line break'],
    ['is 64 KiB or more', 'x'.repeat(65000), 'bytes'],
  ])('a value that %s: exit 1, kubectl not called, the error names the key and not the value', (_name, value, message) => {
    const run = runSecretStep({ AI_PROVIDER_KEY: value });

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR]');
    expect(run.output).toContain('ai-provider-key');
    expect(run.output).toContain(message);
    expect(run.output).not.toContain('second');
    expect(run.output).not.toContain('xxxxxxxx');
    expect(run.calls).toEqual([]);
  });

  test('a value that is not valid UTF-8: exit 1, kubectl not called, the error names the key', () => {
    const run = runSecretStep({}, ['AI_PROVIDER_KEY=$(printf "bad-\\377-key")']);

    expect(run.status).toBe(1);
    expect(run.output).toContain('ai-provider-key');
    expect(run.calls).toEqual([]);
  });
});
