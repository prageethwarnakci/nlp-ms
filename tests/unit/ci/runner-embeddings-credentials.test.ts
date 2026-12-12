/**
 * Unit Test: the embeddings credential a local integration run gives the test cluster (GitHub issue #329 item 5).
 *
 * tests/integration/infrastructure/run-integration-tests.sh used to accept only OPENAI_API_KEY for embeddings
 * (validate_environment) and wrote only openai-api-key into nlp-ms-secrets. A local run on a network that blocks
 * api.openai.com can use the fallback EmbeddingService already supports and `npm run dev:deploy` already passes (#302):
 * EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, with OPENAI_API_KEY empty. The issue allows that fallback only if CI's
 * behaviour stays identical. CI sets OPENAI_API_KEY on every integration step, so this file pins:
 *  - with OPENAI_API_KEY set, whatever else is set, select_test_embeddings_credentials returns exactly the Secret
 *    entry the secret step always wrote (openai-api-key=<key>; a --from-env-file line since #499), no Helm flag and no output, and
 *    validate_environment passes silently as before;
 *  - the secret step and the nlp-ms Helm release take the embeddings entries only from those two arrays, and the
 *    selector runs before the secret step;
 *  - both of CI's integration steps set OPENAI_API_KEY;
 *  - with OPENAI_API_KEY empty and both EMBEDDINGS_* set, the key goes into the Secret as custom-embeddings-api-key
 *    (KB ingest Jobs read it from there) and the URL into the chart value ai.embeddings.baseURL; with only one of them,
 *    validate_environment refuses the run, so the key never goes to api.openai.com.
 * The two functions are the runner's own text, run in bash; every key here is a made-up fixture.
 */

import { describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { extractBashFunction } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';
const RUNNER = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf-8');
/** The runner's own text of the bash function `name`; read per test, so a missing function fails only its tests. */
const runnerFunction = (name: string): string => extractBashFunction(RUNNER, name, RUNNER_PATH);

const OPENAI_API_KEY = 'fake-openai-key-329-aaaa1111';
const EMBEDDINGS_API_KEY = 'fake-embeddings-key-329-bbbb2222';
const EMBEDDINGS_BASE_URL = 'https://embeddings.example.test/v1';
/** The Secret entry the secret step always wrote, with CI's key. */
const CI_SECRET_ENTRY = `openai-api-key=${OPENAI_API_KEY}`;
const MISSING_EMBEDDINGS = 'OPENAI_API_KEY (or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL)';

/** The runner's log helpers, as plain text, so the functions' output can be read. */
const LOG_HELPERS = 'log_info() { echo "[INFO] $1"; }\nlog_error() { echo "[ERROR] $1"; }\nlog_warn() { echo "[WARN] $1"; }';

interface Selection {
  entries: string[];
  flags: string[];
  output: string;
}

function runBash(script: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', `set -e\n${LOG_HELPERS}\n${script}`], {
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: path.join(REPO_ROOT, 'tmp'), AI_PROVIDER_KEY: 'fake-provider-key-329', ...env },
  });
}

/** Run the runner's select_test_embeddings_credentials with `env`: the two arrays it sets (stdout) and its log (stderr). */
function select(env: Record<string, string>): Selection {
  const result = runBash(
    [
      runnerFunction('select_test_embeddings_credentials'),
      'select_test_embeddings_credentials >&2',
      'for a in "${EMBEDDINGS_SECRET_ENTRIES[@]}"; do printf "L:%s\\n" "$a"; done',
      'for a in "${EMBEDDINGS_HELM_FLAGS[@]}"; do printf "F:%s\\n" "$a"; done',
    ].join('\n'),
    env
  );
  expect(result.status, result.stderr).toBe(0);
  const lines = result.stdout.split('\n');
  const take = (prefix: string) => lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
  return { entries: take('L:'), flags: take('F:'), output: result.stderr.trim() };
}

/** Run the runner's validate_environment with `env`: its exit status and output. */
function validate(env: Record<string, string>) {
  const result = runBash(`${runnerFunction('validate_environment')}\nvalidate_environment`, env);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('run-integration-tests.sh: CI keeps exactly its embeddings credential (GitHub issue #329)', () => {
  test.each([
    ['alone', {}],
    ['with both EMBEDDINGS_* set', { EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL }],
    ['with only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }],
    ['with only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }],
  ])('OPENAI_API_KEY set %s: the openai-api-key entry the secret step always wrote, no Helm flag, no output', (_name, embeddings) => {
    expect(select({ OPENAI_API_KEY, ...embeddings })).toEqual({ entries: [CI_SECRET_ENTRY], flags: [], output: '' });
  });

  test('OPENAI_API_KEY set: validate_environment passes with its usual output only', () => {
    const run = validate({ OPENAI_API_KEY });

    expect(run.status).toBe(0);
    expect(run.output).toBe('[INFO] Validating environment...\n[INFO] ✅ Environment variables OK\n');
  });

  test('the Secret takes the embeddings entry only from EMBEDDINGS_SECRET_ENTRIES, and the selector runs before apply_test_secret', () => {
    // #499: the Secret is written by apply_test_secret, from test_secret_entries
    const entries = runnerFunction('test_secret_entries');
    expect(entries).toContain('    "${EMBEDDINGS_SECRET_ENTRIES[@]}"\n');
    expect(entries).not.toMatch(/openai-api-key|custom-embeddings-api-key/);
    expect(RUNNER.match(/openai-api-key=/g)).toHaveLength(1); // only in the selector

    const call = RUNNER.indexOf('\n  select_test_embeddings_credentials\n');
    expect(call, 'select_test_embeddings_credentials is not called').toBeGreaterThan(-1);
    const secretStep = RUNNER.indexOf('\n  apply_test_secret || exit 1\n');
    expect(secretStep, 'apply_test_secret is not called').toBeGreaterThan(-1);
    expect(call).toBeLessThan(secretStep);
    expect(RUNNER.slice(call, secretStep)).not.toMatch(/^\S/m); // same function body: no line at column 0 between
  });

  test('the nlp-ms release takes the embeddings flags only from EMBEDDINGS_HELM_FLAGS', () => {
    const release = /^ *helm upgrade --install nlp-ms \.\/charts \\\n(?: +.*\\\n)* +.*$/m.exec(RUNNER);
    expect(release, 'the nlp-ms Helm release was not found').not.toBeNull();
    expect(release![0]).toContain('"${EMBEDDINGS_HELM_FLAGS[@]}"');
    expect(release![0]).not.toMatch(/embeddings\.baseURL|EMBEDDINGS_(?!HELM_FLAGS\[@\])/);
  });

  test('both of CI\'s integration steps set OPENAI_API_KEY from the repository secret', () => {
    const ci = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf-8')) as {
      jobs: Record<string, { steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }> }>;
    };
    const runnerSteps = Object.values(ci.jobs)
      .flatMap(job => job.steps ?? [])
      .filter(step => step.run?.includes('run-integration-tests.sh'));

    expect(runnerSteps.map(step => step.name)).toEqual([
      'Run integration tests (${{ matrix.name }})',
      'Re-run failed test file on known AI-provider-transient failure (${{ matrix.name }})',
    ]);
    for (const step of runnerSteps) expect(step.env?.OPENAI_API_KEY).toBe('${{ secrets.OPENAI_API_KEY }}');
  });
});

describe('run-integration-tests.sh: the embeddings fallback for local runs (GitHub issue #329)', () => {
  test.each([
    ['unset', {}],
    ['empty', { OPENAI_API_KEY: '' }],
  ])('OPENAI_API_KEY %s, both EMBEDDINGS_* set: custom-embeddings-api-key in the Secret, the URL as ai.embeddings.baseURL, and a log line with no key', (_name, openai) => {
    const selection = select({ ...openai, EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL });

    expect(selection.entries).toEqual([`custom-embeddings-api-key=${EMBEDDINGS_API_KEY}`]);
    expect(selection.flags).toEqual(['--set-string', `ai.embeddings.baseURL=${EMBEDDINGS_BASE_URL}`]);
    expect(selection.output).toBe(
      '[INFO] Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value ai.embeddings.baseURL)'
    );
    expect(validate({ ...openai, EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL }).status).toBe(0);
  });

  test.each([
    ['OPENAI_API_KEY unset, only EMBEDDINGS_API_KEY set', { EMBEDDINGS_API_KEY }],
    ['OPENAI_API_KEY unset, only EMBEDDINGS_BASE_URL set', { EMBEDDINGS_BASE_URL }],
    ['none of the three set', {}],
    ['OPENAI_API_KEY empty, only EMBEDDINGS_API_KEY set', { OPENAI_API_KEY: '', EMBEDDINGS_API_KEY }],
  ])('%s: validate_environment refuses the run and names both choices', (_name, embeddings) => {
    const run = validate(embeddings);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`[ERROR] Missing required environment variables:\n  - ${MISSING_EMBEDDINGS}\n`);
    expect(run.output).not.toContain(EMBEDDINGS_API_KEY);
  });
});
