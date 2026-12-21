/**
 * Unit Test: capture_kb_ingest_job_logs (tests/integration/infrastructure/run-integration-tests.sh)
 *
 * GitHub issue #283, OpenSpec change close-concurrent-cutover-two-active (spec ci-failure-diagnostics). Every
 * knowledge-base ingest of the test cluster runs as a Kubernetes Job, and its decisions (the version it claimed,
 * a refused cutover write, standing down, giving up) are only in that Job's pod log. When a test run failed the
 * runner keeps the logs of the ingest Job pods that still exist, beside the nlp-ms pod log
 * (capture_nlp_ms_pod_log, pod-log-capture.test.ts), the same way: a private staging directory, one fixed status
 * line on the runner's output and never log text (CI greps that output for AI-provider-transient signatures),
 * every file screened for the CI credential values, only screened files published under
 * ./tmp/kb-ingest-job-artifact/<staging name>/, the directory CI uploads from. It always returns 0.
 *
 * The real function body is extracted from the runner (never a copy) and run in bash with a stub `kubectl` first
 * on PATH. No cluster is needed, and every credential value here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { extractBashFunction, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh');
const RUNNER = fs.readFileSync(RUNNER_PATH, 'utf-8');
const FUNCTION_NAME = 'capture_kb_ingest_job_logs';
const ARTIFACT_ROOT = path.join('tmp', 'kb-ingest-job-artifact');
const FILES = ['capture-stderr', 'kb-ingest-jobs.log', 'kb-ingest-jobs.meta'];
const SELECTOR = 'component=knowledge-ingestion';
// GitHub issue #305 (OpenSpec change keep-kb-failure-evidence-across-ttl-and-redeploy, design D4): the retention
// line names both the production default and the value the runner deploys (pinned equal below).
const TTL_NOTE =
  'a Job and its pod are deleted ttlSecondsAfterFinished after the Job finishes (300 s by default; 10800 s in a cluster this runner deployed, KNOWLEDGE_INGESTION_JOB_TTL_SECONDS): ingests that finished earlier are not included';

const CREDENTIALS = {
  AI_PROVIDER_KEY: 'fake-ai-key-0123456789',
  OPENAI_API_KEY: 'fake-openai-key-9876543210',
  NLP_MS_GIT_TOKEN: 'fake-git-token-abcdef0123',
  GHCR_TOKEN: 'fake-ghcr-token-fedcba3210',
  EMBEDDINGS_API_KEY: 'fake-embeddings-key-1122334455',
};

// STUB_PODS="pod|job|phase,pod|job|phase" ("" = no pod). `get` prints the jsonpath rows; `logs` prints three
// prefixed lines per pod (the first one is STUB_LOG_TEXT when set) and exits STUB_LOGS_EXIT.
const KUBECTL_STUB = `#!/usr/bin/env bash
printf "CALL %s\\n" "$*" >> "$STUB_KUBECTL_CALLS"
IFS="," read -r -a pods <<< "\${STUB_PODS-kb-ingest-doc-aaaa1111-x1|kb-ingest-doc-aaaa1111|Succeeded}"
for a in "$@"; do
  case "$a" in
    get) for p in "\${pods[@]}"; do IFS="|" read -r n j ph <<< "$p"; printf "%s\\t%s\\t%s\\n" "$n" "$j" "$ph"; done; exit "\${STUB_GET_EXIT:-0}" ;;
    logs)
      if [ "\${#pods[@]}" -eq 0 ]; then echo "No resources found in nlp-ms namespace." >&2; fi
      if [ -n "\${STUB_LOGS_FAIL_FIRST:-}" ]; then echo "error: simulated" >&2; exit "\${STUB_LOGS_EXIT:-1}"; fi
      for p in "\${pods[@]}"; do
        n="\${p%%|*}"
        for i in 1 2 3; do
          text="ingest log line $i"
          if [ "$i" -eq 1 ] && [ -n "\${STUB_LOG_TEXT:-}" ]; then text="$STUB_LOG_TEXT"; fi
          printf "[pod/%s/knowledge-ingest] 2026-12-03T11:40:0%sZ %s\\n" "$n" "$i" "$text"
        done
      done
      exit "\${STUB_LOGS_EXIT:-0}" ;;
  esac
done
echo "stub kubectl: unexpected invocation: $*" >&2
exit 64
`;

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'kb-ingest-job-log-capture-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

beforeAll(() => {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  suiteDir = fs.mkdtempSync(path.join(BASE_DIR, 'run-'));
  fs.mkdirSync(path.join(suiteDir, 'stubs'));
  writeExecutable(path.join(suiteDir, 'stubs', 'kubectl'), KUBECTL_STUB);
});

afterAll(() => {
  fs.rmSync(suiteDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(BASE_DIR); // only succeeds when no other run is using it
  } catch {
    // another run's directory is still there
  }
});

interface Capture {
  /** Everything the function wrote to the runner's output. */
  output: string;
  /** The function returned 0 under `set -e`. */
  returned: boolean;
  kubectlCalls: string[];
  /** The published directories, and their files by name. */
  published: Array<Record<string, string>>;
  /** Everything left under ./tmp, as paths relative to it. */
  leftover: string[];
  /** The text of every file left under ./tmp. */
  leftoverText: string;
}

function listFiles(dir: string, prefix = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
  );
}

function capture(env: Record<string, string> = {}): Capture {
  caseCounter += 1;
  const work = path.join(suiteDir, `case-${caseCounter}`);
  fs.mkdirSync(path.join(work, 'tmp'), { recursive: true });
  const harness = path.join(work, 'harness.sh');
  writeExecutable(
    harness,
    ['#!/usr/bin/env bash', 'set -e', extractBashFunction(RUNNER, FUNCTION_NAME, RUNNER_PATH), FUNCTION_NAME, 'echo returned > "$MARKER"', ''].join('\n')
  );
  const result = spawnSync('bash', [harness], {
    cwd: work,
    encoding: 'utf-8',
    env: {
      PATH: `${path.join(suiteDir, 'stubs')}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: work,
      LC_ALL: 'C',
      MARKER: path.join(work, 'marker'),
      STUB_KUBECTL_CALLS: path.join(work, 'kubectl-calls'),
      ...CREDENTIALS,
      ...env,
    },
  });
  const root = path.join(work, ARTIFACT_ROOT);
  const published = fs.existsSync(root)
    ? fs.readdirSync(root).map((dir) =>
        Object.fromEntries(fs.readdirSync(path.join(root, dir)).map((file) => [file, fs.readFileSync(path.join(root, dir, file), 'utf-8')]))
      )
    : [];
  return {
    output: `${result.stdout}${result.stderr}`,
    returned: fs.existsSync(path.join(work, 'marker')),
    kubectlCalls: (fs.existsSync(path.join(work, 'kubectl-calls')) ? fs.readFileSync(path.join(work, 'kubectl-calls'), 'utf-8') : '').split('\n').filter(Boolean),
    published,
    leftover: listFiles(path.join(work, 'tmp')),
    leftoverText: listFiles(path.join(work, 'tmp'))
      .map((file) => fs.readFileSync(path.join(work, 'tmp', file), 'utf-8'))
      .join('\n'),
  };
}

const TWO_PODS = 'kb-ingest-concurrent-a-11111111-p1|kb-ingest-concurrent-a-11111111|Succeeded,kb-ingest-concurrent-b-22222222-p2|kb-ingest-concurrent-b-22222222|Succeeded';

describe('capture_kb_ingest_job_logs: what it publishes', () => {
  test('the log of every ingest Job pod still in the cluster, the pods it found and its own diagnostics, under its own directory; one status line; returns 0', () => {
    const result = capture({ STUB_PODS: TWO_PODS });

    expect(result.returned).toBe(true);
    expect(result.output).toBe('knowledge-ingest Job logs captured: 6 lines, 2 pod(s)\n');
    expect(result.published).toHaveLength(1);
    const files = result.published[0];
    expect(Object.keys(files).sort()).toEqual(FILES);
    expect(files['kb-ingest-jobs.log']).toContain('[pod/kb-ingest-concurrent-a-11111111-p1/knowledge-ingest] 2026-12-03T11:40:01Z ingest log line 1');
    expect(files['kb-ingest-jobs.log']).toContain('[pod/kb-ingest-concurrent-b-22222222-p2/knowledge-ingest] 2026-12-03T11:40:03Z ingest log line 3');
    expect(files['kb-ingest-jobs.meta'].split('\n')).toEqual(
      expect.arrayContaining([
        'knowledge-ingest Job log capture',
        'captured lines: 6',
        'pod kb-ingest-concurrent-a-11111111-p1 job kb-ingest-concurrent-a-11111111 phase Succeeded',
        'pod kb-ingest-concurrent-b-22222222-p2 job kb-ingest-concurrent-b-22222222 phase Succeeded',
        TTL_NOTE,
      ])
    );
    expect(files['kb-ingest-jobs.meta']).toMatch(/^captured at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m);
    expect(result.leftover.every((file) => file.startsWith('kb-ingest-job-artifact/'))).toBe(true);
  });

  test("asks kubectl for the ingest Jobs' pods by their component label in namespace nlp-ms, and for each pod's whole log with its name and timestamps, each call bounded", () => {
    const result = capture({ STUB_PODS: TWO_PODS });

    expect(result.kubectlCalls).toHaveLength(2);
    const [get, logs] = [result.kubectlCalls.find((call) => / get pods /.test(call)), result.kubectlCalls.find((call) => / logs /.test(call))];
    expect(get).toContain(`get pods -n nlp-ms -l ${SELECTOR} -o`);
    expect(get).toContain('{.metadata.labels.jobName}');
    expect(get).toContain('--request-timeout=60s');
    expect(logs).toBe(`CALL logs -n nlp-ms -l ${SELECTOR} --tail=-1 --prefix=true --timestamps=true --request-timeout=60s`);
  });

  test('no ingest Job pod left: the metadata says so, no log is published, and the status line says nothing was captured', () => {
    const result = capture({ STUB_PODS: '' });

    expect(result.returned).toBe(true);
    expect(result.output).toBe('knowledge-ingest Job logs not captured: no pod found\n');
    expect(result.published[0]['kb-ingest-jobs.meta']).toContain(`no pod found matching ${SELECTOR} in namespace nlp-ms`);
    expect(result.published[0]['kb-ingest-jobs.meta']).toContain(TTL_NOTE);
  });

  test('kubectl logs fails before any line: no log file, the metadata and the status line give its exit code, and it still returns 0', () => {
    const result = capture({ STUB_PODS: TWO_PODS, STUB_LOGS_FAIL_FIRST: '1', STUB_LOGS_EXIT: '7' });

    expect(result.returned).toBe(true);
    expect(result.output).toBe('knowledge-ingest Job logs not captured (kubectl exit 7)\n');
    expect(Object.keys(result.published[0]).sort()).toEqual(['capture-stderr', 'kb-ingest-jobs.meta']);
    expect(result.published[0]['kb-ingest-jobs.meta']).toContain('no log file: kubectl logs exited 7 before returning any line');
    expect(result.published[0]['capture-stderr']).toContain('error: simulated');
  });

  test('kubectl logs fails after some lines: the log is kept and marked incomplete', () => {
    const result = capture({ STUB_PODS: TWO_PODS, STUB_LOGS_EXIT: '1' });

    expect(result.output).toBe('knowledge-ingest Job logs captured, incomplete (kubectl exit 1): 6 lines\n');
    expect(result.published[0]['kb-ingest-jobs.meta']).toContain('log is incomplete: kubectl logs exited 1 after returning 6 lines');
  });
});

describe("capture_kb_ingest_job_logs: nothing of the logs reaches the runner's output or the artifact unscreened", () => {
  test("log text never reaches the runner's output, so it cannot match the rerun step's transient-signature grep", () => {
    const result = capture({ STUB_PODS: TWO_PODS, STUB_LOG_TEXT: 'copilot API error: Forbidden' });

    expect(result.output).toBe('knowledge-ingest Job logs captured: 6 lines, 2 pod(s)\n');
    expect(result.published[0]['kb-ingest-jobs.log']).toContain('copilot API error: Forbidden');
  });

  test.each(Object.entries(CREDENTIALS))('a log that holds the value of %s is withheld, the rest is published, and the status line says so', (_name, value) => {
    const result = capture({ STUB_PODS: TWO_PODS, STUB_LOG_TEXT: `token=${value} end` });

    expect(result.output).toBe('knowledge-ingest Job logs captured: 6 lines, 2 pod(s) ; 1 file(s) withheld: credential value found\n');
    expect(Object.keys(result.published[0]).sort()).toEqual(['capture-stderr', 'kb-ingest-jobs.meta']);
    expect(result.leftoverText).not.toContain(value);
  });

  test("its credential screen is the same awk program as capture_nlp_ms_pod_log's, so the two cannot drift apart", () => {
    const screenOf = (name: string) => {
      const body = extractBashFunction(RUNNER, name, RUNNER_PATH);
      const start = body.indexOf("LC_ALL=C awk '");
      const end = body.indexOf("' \"$staging/$artifact_file\"", start);
      expect(start, `${name} screens with LC_ALL=C awk`).toBeGreaterThan(0);
      return body.slice(start, end);
    };

    expect(screenOf(FUNCTION_NAME)).toBe(screenOf('capture_nlp_ms_pod_log'));
  });
});

describe('the runner calls it', () => {
  test('right after capture_nlp_ms_pod_log, inside the block that runs only when the tests failed', () => {
    const lines = RUNNER.split('\n').map((line) => line.trim());
    const nlpMs = lines.indexOf('capture_nlp_ms_pod_log');
    expect(nlpMs).toBeGreaterThan(0);
    expect(lines.slice(nlpMs + 1).find((line) => line !== '' && !line.startsWith('#'))).toBe(FUNCTION_NAME);
    const block = lines.slice(0, nlpMs).reverse().find((line) => line.startsWith('if '));
    expect(block).toBe('if [[ $EXIT_CODE -ne 0 ]]; then');
    expect(lines.filter((line) => line === FUNCTION_NAME)).toHaveLength(1);
  });
});

// GitHub issue #305 (design D1): a finished ingest Job is deleted ttlSecondsAfterFinished after it finishes, and the
// capture runs after the whole test run. The runner deploys a retention that outlasts any CI step whose capture runs,
// through the chart's existing extraEnv, and the chart itself stays as it is.
describe('the test cluster keeps finished ingest Jobs for the whole run', () => {
  const TTL_VAR = 'KNOWLEDGE_INGESTION_JOB_TTL_SECONDS';

  /** The runner's extraEnv values (print_nlp_ms_extra_env_values, GitHub issue #521), parsed. Its printf placeholders become "x". */
  function runnerExtraEnv(): Array<{ name: string; value: string }> {
    const body = extractBashFunction(RUNNER, 'print_nlp_ms_extra_env_values', RUNNER_PATH);
    const format = /printf '(.*)\\n' \\$/m.exec(body)?.[1];
    expect(format, "the printf format of the runner's extraEnv values").toBeDefined();
    return JSON.parse((format as string).replace(/%s/g, 'x')).extraEnv;
  }

  const deployedTtl = (): string => {
    const entries = runnerExtraEnv().filter((entry) => entry.name === TTL_VAR);
    expect(entries, `${TTL_VAR} entries in the runner's extraEnv`).toHaveLength(1);
    return entries[0].value;
  };

  test("the runner's extraEnv sets the retention once, to a whole number of seconds the server accepts", () => {
    expect(deployedTtl()).toMatch(/^[1-9][0-9]*$/);
  });

  test('the retention outlasts the longest initial-run step of the integration-test job in ci.yml', () => {
    const ci = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf-8')) as {
      jobs: Record<string, { steps?: Array<{ id?: string; 'timeout-minutes'?: number | string }> }>;
    };
    const limit = ci.jobs['integration-test'].steps?.find((step) => step.id === 'initial_run')?.['timeout-minutes'];
    const minutes = String(limit ?? '').match(/\d+/g)?.map(Number) ?? [];
    expect(minutes.length, 'the initial run has a timeout-minutes').toBeGreaterThan(0);
    expect(Number(deployedTtl())).toBeGreaterThanOrEqual(Math.max(...minutes) * 60);
  });

  test("the capture's retention line names the value the runner deploys", () => {
    expect(TTL_NOTE).toContain(`; ${deployedTtl()} s in a cluster this runner deployed,`);
    expect(extractBashFunction(RUNNER, FUNCTION_NAME, RUNNER_PATH)).toContain(`echo "${TTL_NOTE}"`);
  });

  test('the chart is unchanged: its default extraEnv is empty and nothing in it sets the retention', () => {
    const chartDir = path.join(REPO_ROOT, 'charts');
    const values = yaml.load(fs.readFileSync(path.join(chartDir, 'values.yaml'), 'utf-8')) as { extraEnv?: unknown };
    expect(values.extraEnv).toEqual([]);
    const chartFiles = listFiles(chartDir).filter((file) => /\.(ya?ml|tpl|txt)$/.test(file));
    expect(chartFiles.length).toBeGreaterThan(0);
    const naming = chartFiles.filter((file) => fs.readFileSync(path.join(chartDir, file), 'utf-8').includes(TTL_VAR));
    expect(naming).toEqual([]);
  });
});
