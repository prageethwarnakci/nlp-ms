/**
 * Unit Test: the integration runner lifts the cap on concurrent ingest Jobs (GitHub issue #621, OpenSpec change
 * cap-concurrent-ingest-jobs, design D5).
 *
 * The chart caps the ingest Jobs one server pod waits on at once (`knowledge.ingestionJob.maxConcurrent`, 4 by default). The
 * integration suite runs up to 30 test workers against the one server of its cluster, and the concurrent tests of
 * manage-knowledge.test.ts ingest at the same time, so the default would answer some of them 503 INGEST_BUSY. The runner's
 * helm install therefore sets the value to 100. This file runs the runner's own `helm_install_nlp_ms` in bash with a helm stub
 * first on PATH that records its arguments, and pins the argument.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { RECORDING_STUB, createSuiteDir, extractBashFunction, readStubCalls, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

// The runner is read as text and its own bash function is run, never a copy of it.
const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';
const RUNNER = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf-8');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'runner-ingest-job-cap');

const FUNCTIONS = ['json_escape', 'print_nlp_ms_extra_env_values', 'write_nlp_ms_helm_values', 'helm_install_nlp_ms'];
const CAP_ARGUMENT = 'knowledge.ingestionJob.maxConcurrent=100';

let suiteDir: string;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  const stubDir = path.join(suiteDir, 'bin');
  fs.mkdirSync(stubDir);
  writeExecutable(path.join(stubDir, 'helm'), RECORDING_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

/** Run `helm_install_nlp_ms` with the stub helm; the status, the output and helm's one recorded call. */
function installNlpMs() {
  const runDir = fs.mkdtempSync(path.join(suiteDir, 'run-'));
  const script = [
    ...FUNCTIONS.map(name => extractBashFunction(RUNNER, name, RUNNER_PATH)),
    'CORPORATE_CA_FLAGS=()',
    'EMBEDDINGS_HELM_FLAGS=()',
    'helm_install_nlp_ms',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    cwd: runDir,
    encoding: 'utf-8',
    env: {
      PATH: `${path.join(suiteDir, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: runDir,
      STUB_CALLS: path.join(runDir, 'calls'),
      MCP_SERVERS_JSON: '{}',
      AI_PROVIDER: 'fake',
      DEPLOY_AI_MODEL: 'fake',
      postgres_enabled_flag: 'true',
      NLP_MS_USER_PROMPTS_REPO: 'https://example.test/user-prompts',
      otel_tracing_enabled_flag: 'false',
    },
  });
  const calls = readStubCalls(path.join(runDir, 'calls')).filter(call => call[0] === 'helm');
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
}

describe('the integration runner lifts the ingest Job cap (#621)', () => {
  test('helm is given the value as one plain --set, once', () => {
    const { status, output, calls } = installNlpMs();

    expect(status, output).toBe(0);
    expect(calls).toHaveLength(1);
    const [install] = calls;
    expect(install.slice(1, 4)).toEqual(['upgrade', '--install', 'nlp-ms']);
    const at = install.indexOf(CAP_ARGUMENT);
    expect(at, 'helm was not given knowledge.ingestionJob.maxConcurrent=100').toBeGreaterThan(0);
    expect(install[at - 1]).toBe('--set');
    expect(install.filter(arg => arg.startsWith('knowledge.ingestionJob.maxConcurrent='))).toEqual([CAP_ARGUMENT]);
  });

  // An extraEnv entry of the same name would replace the chart's own entry (GitHub #733), so the cap would have two sources.
  test('the extraEnv list the runner writes does not also set the variable', () => {
    expect(extractBashFunction(RUNNER, 'print_nlp_ms_extra_env_values', RUNNER_PATH)).not.toContain('KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT');
  });
});
