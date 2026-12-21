/**
 * Unit Test: the CI steps that upload the failing run's nlp-ms pod log
 *
 * OpenSpec change capture-failing-request-server-log (spec ci-failure-diagnostics, design D3/D4).
 * After the "Re-run failed test file ..." step of the `integration-test` job, ci.yml uploads the
 * artifact the runner's capture_nlp_ms_pod_log wrote (see pod-log-capture.test.ts) and warns if that
 * upload failed. This parses ci.yml with js-yaml, as workflow-run-step-injection.test.ts does, and
 * pins the exact conditions, names and paths the spec depends on. The assertions about the rerun
 * step, about who reads ./tmp/integration-full.log and about the runner's 500-line dump describe
 * what must NOT change; they hold before and after this change.
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { extractBashFunction } from './_helpers/bash-function';

const REPO_ROOT = join(__dirname, '../../..');
const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
const RUNNER_PATH = join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh');
const RUNNER = readFileSync(RUNNER_PATH, 'utf8');

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  'continue-on-error'?: boolean;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface WorkflowFile {
  env?: Record<string, unknown>;
  jobs: Record<string, { env?: Record<string, unknown>; steps?: WorkflowStep[] }>;
}

const workflow = yaml.load(CI_YML) as WorkflowFile;
const steps = workflow.jobs['integration-test'].steps ?? [];

function stepIndex(id: string): number {
  const index = steps.findIndex((step) => step.id === id);
  if (index < 0) {
    throw new Error(`job integration-test in ci.yml has no step with id "${id}"`);
  }
  return index;
}

// The last term keeps the logs out of the CI mirror, whose artifacts are public (GitHub issue #570).
const UPLOAD_IF = "${{ !cancelled() && steps.initial_run.outcome == 'failure' && github.repository != 'prageethwarnakci/nlp-ms' }}";
const WARNING_IF = "${{ !cancelled() && steps.upload_pod_log.outcome == 'failure' }}";
const ARTIFACT_NAME = 'nlp-ms-pod-log-${{ matrix.name }}-attempt-${{ github.run_attempt }}';
// nlp-ms-replaced-pods.log: the logs of nlp-ms pods a test replaced during the run (GitHub issue #305, OpenSpec change
// keep-kb-failure-evidence-across-ttl-and-redeploy, design D3), published by the same capture into the same artifact.
const UPLOAD_PATHS = [
  './tmp/nlp-ms-pod-artifact/*/nlp-ms-pod.log',
  './tmp/nlp-ms-pod-artifact/*/nlp-ms-replaced-pods.log',
  './tmp/nlp-ms-pod-artifact/*/nlp-ms-pod.meta',
  './tmp/nlp-ms-pod-artifact/*/capture-stderr',
];

// `${{matrix.name}}` and `${{ matrix.name }}` are the same expression.
const normalizeExpressions = (text: string) => text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, '${{ $1 }}');

describe('ci.yml integration-test job: pod-log upload step', () => {
  test('exists and runs after the rerun step', () => {
    expect(stepIndex('upload_pod_log')).toBeGreaterThan(stepIndex('rerun'));
  });

  test('runs whenever the initial run failed and the job was not cancelled, whatever the rerun did', () => {
    const upload = steps[stepIndex('upload_pod_log')];
    expect(upload.if).toBe(UPLOAD_IF);
  });

  test('is non-fatal: an upload problem must not turn a recovered run into a failure', () => {
    expect(steps[stepIndex('upload_pod_log')]['continue-on-error']).toBe(true);
  });

  test('uses actions/upload-artifact at the same pinned SHA, with the same version comment, as the Docker image upload', () => {
    const dockerUpload = workflow.jobs.images?.steps?.find((step) => step.with?.name === 'docker-images');
    expect(dockerUpload?.uses, 'the Docker image upload step in the images job').toMatch(
      /^actions\/upload-artifact@[0-9a-f]{40}$/
    );

    const upload = steps[stepIndex('upload_pod_log')];
    expect(upload.uses).toBe(dockerUpload?.uses);

    // The `# v7` comment is not part of the parsed YAML; check it on the step's own `uses:` line.
    const lines = CI_YML.split('\n');
    const idLine = lines.findIndex((line) => line.trim() === 'id: upload_pod_log');
    const stepStart = lines.map((line, i) => (/^\s{4}- /.test(line) && i <= idLine ? i : -1)).filter((i) => i >= 0).pop() ?? 0;
    const nextStep = lines.findIndex((line, i) => i > idLine && /^\s{4}- /.test(line));
    const usesLine = lines.slice(stepStart, nextStep < 0 ? undefined : nextStep).find((line) => /\buses:/.test(line));
    expect(usesLine?.trim()).toMatch(/^(- )?uses: actions\/upload-artifact@[0-9a-f]{40} # v7$/);
  });

  test('names the artifact after the matrix entry and the run attempt', () => {
    const name = steps[stepIndex('upload_pod_log')].with?.name;
    expect(typeof name).toBe('string');
    expect(normalizeExpressions(name as string)).toBe(ARTIFACT_NAME);
  });

  test('uploads exactly the four published file names under the upload root, nothing broader', () => {
    const rawPath = steps[stepIndex('upload_pod_log')].with?.path;
    expect(typeof rawPath).toBe('string');
    const lines = (rawPath as string)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect([...lines].sort()).toEqual([...UPLOAD_PATHS].sort());
  });

  test('keeps the artifact 7 days and does not fail when there is nothing to upload', () => {
    const upload = steps[stepIndex('upload_pod_log')];
    expect(upload.with?.['retention-days']).toBe(7);
    expect(upload.with?.['if-no-files-found']).toBe('ignore');
  });
});

describe('ci.yml integration-test job: pod-log upload warning step', () => {
  test('follows the upload step and runs only when that upload failed and the job was not cancelled', () => {
    const warning = steps[stepIndex('upload_pod_log') + 1];
    expect(warning, 'a step right after the upload step').toBeDefined();
    expect(warning.if).toBe(WARNING_IF);
  });

  test('prints a ::warning:: saying the pod-log artifact was not uploaded', () => {
    const warning = steps[stepIndex('upload_pod_log') + 1];
    expect(warning.run).toMatch(/::warning::/);
    expect(warning.run).toMatch(/artifact/i);
    expect(warning.run).toMatch(/not uploaded/i);
  });
});

// GitHub issue #283 (OpenSpec change close-concurrent-cutover-two-active): the same upload for the logs of the
// knowledge-ingest Job pods that the runner's capture_kb_ingest_job_logs keeps (kb-ingest-job-log-capture.test.ts).
describe('ci.yml integration-test job: knowledge-ingest Job log upload step', () => {
  const KB_PATHS = [
    './tmp/kb-ingest-job-artifact/*/kb-ingest-jobs.log',
    './tmp/kb-ingest-job-artifact/*/kb-ingest-jobs.meta',
    './tmp/kb-ingest-job-artifact/*/capture-stderr',
  ];
  const upload = () => steps[stepIndex('upload_kb_ingest_job_logs')];

  test('follows the pod-log upload and its warning, under the same condition, non-fatal, with the same pinned action', () => {
    expect(stepIndex('upload_kb_ingest_job_logs')).toBe(stepIndex('upload_pod_log') + 2);
    expect(upload().if).toBe(UPLOAD_IF);
    expect(upload()['continue-on-error']).toBe(true);
    expect(upload().uses).toBe(steps[stepIndex('upload_pod_log')].uses);
  });

  test('names its artifact after the matrix entry and the run attempt, and uploads exactly the three published file names', () => {
    expect(normalizeExpressions(upload().with?.name as string)).toBe('kb-ingest-job-logs-${{ matrix.name }}-attempt-${{ github.run_attempt }}');
    const lines = (upload().with?.path as string)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect([...lines].sort()).toEqual([...KB_PATHS].sort());
    expect(upload().with?.['retention-days']).toBe(7);
    expect(upload().with?.['if-no-files-found']).toBe('ignore');
  });

  test('is followed by a warning that runs only when that upload failed', () => {
    const warning = steps[stepIndex('upload_kb_ingest_job_logs') + 1];
    expect(warning.if).toBe("${{ !cancelled() && steps.upload_kb_ingest_job_logs.outcome == 'failure' }}");
    expect(warning.run).toMatch(/::warning::.*knowledge-ingest Job log artifact was not uploaded/);
  });
});

describe('ci.yml integration-test job: what must not change', () => {
  test('the rerun step keeps its condition', () => {
    const rerun = steps[stepIndex('rerun')];
    expect(rerun.if).toBe("steps.initial_run.outcome == 'failure'");
  });

  test('the rerun step keeps its transient-signature grep over the job run log', () => {
    const rerun = steps[stepIndex('rerun')];
    const grepLine = 'if grep -qE "Error during investigation|API error:|sampling error" ./tmp/integration-full.log 2>/dev/null; then';
    expect((rerun.run ?? '').split('\n').map((line) => line.trim())).toContain(grepLine);
  });

  test('the initial run stays masked so that the rerun decides the verdict', () => {
    expect(steps[stepIndex('initial_run')]['continue-on-error']).toBe(true);
  });

  test('no step other than the rerun step reads ./tmp/integration-full.log', () => {
    const readers = steps
      .filter((step) => JSON.stringify(step).includes('integration-full.log'))
      .map((step) => step.id ?? step.name);
    expect(readers).toEqual(['rerun']);
  });

  test('the runner still dumps the last 500 pod log lines, with their pod prefix, into its output', () => {
    const dump = 'kubectl logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms --tail=500 --prefix=true 2>&1 || true';
    const occurrences = RUNNER.split('\n').filter((line) => line.trim() === dump);
    expect(occurrences).toHaveLength(1);
  });
});

// GitHub issue #514: the screen's list of credentials is written by hand in the runner, and the test steps gained a
// secret (EMBEDDINGS_API_KEY, #570) that the list did not. Every environment variable the two test steps fill from a
// secret must be screened for.
describe('ci.yml integration-test job: every secret the test steps receive is screened for', () => {
  const secretNames = (env: Record<string, unknown> | undefined) =>
    Object.entries(env ?? {})
      .filter(([, value]) => String(value).includes('secrets.'))
      .map(([name]) => name);

  const screenedNames = (functionName: string) => {
    const body = extractBashFunction(RUNNER, functionName, RUNNER_PATH);
    const list = /for candidate in (.+); do/.exec(body)?.[1] ?? '';
    return [...list.matchAll(/\$\{([A-Z_]+)-\}/g)].map((match) => match[1]);
  };

  const exported = [
    ...new Set([
      ...secretNames(workflow.env),
      ...secretNames(workflow.jobs['integration-test'].env),
      ...['initial_run', 'rerun'].flatMap((id) => secretNames(steps.find((step) => step.id === id)?.env)),
    ]),
  ];

  test.each(['capture_nlp_ms_pod_log', 'capture_kb_ingest_job_logs'])('%s screens for every one of them', (name) => {
    expect(exported).toContain('AI_PROVIDER_KEY'); // the extraction found the test steps' secrets
    expect(exported.filter((secret) => !screenedNames(name).includes(secret))).toEqual([]);
  });
});
