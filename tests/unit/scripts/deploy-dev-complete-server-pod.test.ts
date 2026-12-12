/**
 * Unit Test: scripts/deploy-dev-complete.sh reads the server pod's log, not a CronJob or Job pod's (GitHub issue #416)
 *
 * After the deploy, the script picks one pod and greps its log for startup errors, and its closing banner tells the
 * user how to follow the server's log. Both selected pods by app.kubernetes.io/name=nlp-ms alone, which also matches the
 * chart's CronJob and Job pods (kb-reconcile every 15 minutes, kept 24 hours; kb-sync; audit-retention), so
 * `.items[0]` could be a kb-reconcile pod and the script reported "nlp-ms logs look good" from that pod's log.
 * The server pod carries app.kubernetes.io/component: server (GitHub issue #404), so both select on it too.
 *
 * Runs the whole script with recording kubectl and helm stubs, as deploy-dev-complete-embeddings.test.ts does.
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

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = fs.readFileSync(path.join(REPO_ROOT, 'scripts/deploy-dev-complete.sh'), 'utf-8');
const SERVER_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'deploy-dev-server-pod-tests'); // tmp/ is git-ignored
let suiteDir: string;
let run: { status: number | null; output: string; calls: string[][] };

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  const stubs = path.join(suiteDir, 'stubs');
  fs.mkdirSync(stubs);
  writeExecutable(path.join(stubs, 'kubectl'), RECORDING_STUB);
  writeExecutable(path.join(stubs, 'helm'), RECORDING_STUB);

  const work = path.join(suiteDir, 'case');
  const scripts = path.join(work, 'project', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  writeExecutable(path.join(scripts, 'deploy-dev-complete.sh'), SCRIPT);
  writeExecutable(path.join(scripts, 'deploy-stubs-to-dev.sh'), RECORDING_STUB);
  const kubeconfig = path.join(work, 'kubeconfig');
  fs.writeFileSync(kubeconfig, '');
  const callsFile = path.join(work, 'calls');

  const result = spawnSync('bash', [path.join(scripts, 'deploy-dev-complete.sh'), '--kubeconfig', kubeconfig], {
    cwd: work,
    encoding: 'utf-8',
    env: {
      PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: work,
      LC_ALL: 'C',
      STUB_CALLS: callsFile,
      AI_PROVIDER: 'deepseek',
      AI_MODEL: 'deepseek-v4-flash',
      AI_PROVIDER_KEY: 'fake-provider-key-416-cccc3333',
      OPENAI_API_KEY: 'fake-openai-key-416-aaaa1111',
    },
  });
  run = { status: result.status, output: `${result.stdout}${result.stderr}`, calls: readStubCalls(callsFile) };
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

/** The value after `-l` (or `--selector`) in a kubectl call, if any. */
const selectorOf = (call: string[]): string | undefined => {
  const at = call.findIndex((arg) => arg === '-l' || arg === '--selector');
  return at >= 0 ? call[at + 1] : undefined;
};

describe('deploy-dev-complete.sh selects the server pod by app.kubernetes.io/component=server (#416)', () => {
  test('the pod whose log it checks for startup errors is selected by the server component, not the name alone', () => {
    expect(run.status).toBe(0);
    const podLookups = run.calls.filter(
      ([tool, ...args]) => tool === 'kubectl' && args.includes('get') && args.includes('pods') && args.some((arg) => arg.includes('.items[0]'))
    );
    expect(podLookups).toHaveLength(1);
    expect(selectorOf(podLookups[0])).toBe(SERVER_SELECTOR);
  });

  test('the closing banner tells the user to follow the server pod\'s log by the server component', () => {
    expect(run.status).toBe(0);
    const lines = run.output.split('\n');
    expect(lines.filter((line) => line.includes('kubectl logs -f'))).toEqual([
      `  kubectl logs -f -n nlp-ms -l ${SERVER_SELECTOR}`,
    ]);
  });

  test('the banner\'s "Monitor logs" row fits the banner: the full command is printed below it (cross-agent review CR-001)', () => {
    expect(run.status).toBe(0);
    // eslint-disable-next-line no-control-regex
    const visible = run.output.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
    const border = visible.find((line) => line.startsWith('╔'));
    const row = visible.find((line) => line.includes('Monitor logs'));
    expect({ row, width: row?.length }).toMatchObject({ row: expect.stringMatching(/^║.*║$/), width: border?.length });
  });

  test('the failure-path log dump keeps the wider name selector: a failed hook Job\'s log helps there', () => {
    expect(SCRIPT).toContain('logs -l app.kubernetes.io/name=nlp-ms --tail=50');
  });
});
