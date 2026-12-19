/**
 * Unit guard: which integration test files each CI matrix job runs (GitHub issue #811).
 *
 * A bare `tests:` word in ci.yml is a vitest file filter, a substring of the file's path. `plugin` therefore also
 * selected plugin-tls.test.ts in base-group-2, where it switched TLS on under plugin-job-admission.test.ts and made
 * that file fail at random. A file that changes the release must run alone, in a `--batch` job with one worker.
 *
 * The selection is asked of vitest itself, with the real integration config and the real ci.yml and batch lines, so it
 * cannot drift from what a job runs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createVitest, type Vitest } from 'vitest/node';
import { readFileSync } from 'fs';
import { join, relative } from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = join(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');

const TOOLS = 'tests/integration/tools';

// The files that must not run beside another file on the same cluster: they change the release or restart the server.
const RUNS_ALONE = [
  `${TOOLS}/dispatch-spent-nonce-restart.test.ts`,
  `${TOOLS}/mcp-session-hardening.test.ts`,
  `${TOOLS}/multi-replica-mcp-and-nonce.test.ts`,
  `${TOOLS}/per-caller-authentication.test.ts`,
  `${TOOLS}/plugin-tls.test.ts`,
];

// No CI job runs these (scripts/audit-integration-test-coverage.sh, EXCLUSIONS).
const NOT_IN_CI = [`${TOOLS}/copilot-provider.test.ts`];

interface Batch {
  files: string[];
  workers: number;
}

interface Job {
  name: string;
  /** Set for a `tests: --batch <name>` entry. */
  batch?: Batch;
  files: string[];
}

/** BATCH_X='files%workers%testTimeout%description[%pattern]' in run-integration-tests.sh. */
function batchNamed(name: string): Batch {
  const variable = `BATCH_${name.toUpperCase().replace(/-/g, '_')}`;
  const line = new RegExp(`^${variable}='([^']*)'$`, 'm').exec(read('tests/integration/infrastructure/run-integration-tests.sh'));
  if (!line) throw new Error(`${variable} is not defined in run-integration-tests.sh`);
  const [files, workers] = line[1].split('%');
  return { files: files.split(' ').filter(Boolean), workers: Number(workers) };
}

let vitest: Vitest;
let allFiles: string[] = [];
let jobs: Job[] = [];

/** The files vitest runs for these file filters. */
async function selectedBy(filters: string[]): Promise<string[]> {
  const specifications = await vitest.globTestSpecifications(filters);
  return specifications.map((specification) => relative(REPO_ROOT, specification.moduleId)).sort();
}

async function jobFor(name: string, tests: string): Promise<Job> {
  const words = tests.trim().split(/\s+/);
  if (words[0] === '--batch' && words.length === 2) {
    const batch = batchNamed(words[1]);
    return { name, batch, files: await selectedBy(batch.files) };
  }
  // The runner drops --batch when file words are given too, so any other shape has to be read here before it is used.
  if (words.some((word) => word.startsWith('-'))) throw new Error(`unsupported tests value in CI job ${name}: ${tests}`);
  return { name, files: await selectedBy(words) };
}

/** Jobs that run a file which has to run alone, other than as part of a one-worker batch. */
function aloneProblems(candidates: Job[], alone: string[]): string[] {
  return alone.flatMap((file) =>
    candidates
      .filter((job) => job.files.includes(file) && job.batch?.workers !== 1)
      .map((job) => `${job.name} runs ${file} beside other files`)
  );
}

beforeAll(async () => {
  vitest = await createVitest('test', { root: REPO_ROOT, config: join(REPO_ROOT, 'vitest.integration.config.ts'), watch: false });
  allFiles = await selectedBy([]);
  const workflow = yaml.load(read('.github/workflows/ci.yml')) as {
    jobs: { 'integration-test': { strategy: { matrix: { include: { name: string; tests: string }[] } } } };
  };
  jobs = [];
  for (const entry of workflow.jobs['integration-test'].strategy.matrix.include) {
    jobs.push(await jobFor(entry.name, entry.tests));
  }
}, 60000);

afterAll(async () => {
  await vitest?.close();
});

const jobsRunning = (file: string): string[] => jobs.filter((job) => job.files.includes(file)).map((job) => job.name);

describe('a file that has to run alone', () => {
  test('is selected by no CI test pattern, only by a one-worker batch', () => {
    expect(aloneProblems(jobs, RUNS_ALONE)).toEqual([]);
  });

  test.each(RUNS_ALONE)('%s still runs in exactly one CI job', (file) => {
    expect(jobsRunning(file)).toHaveLength(1);
  });

  test('is on the list when its own text says it runs alone', () => {
    const saysSo = allFiles.filter((file) => /\bruns? alone\b/i.test(read(file)));
    expect(saysSo.length).toBeGreaterThan(0);
    expect(RUNS_ALONE).toEqual(expect.arrayContaining(saysSo));
  });

  test('self-test: the bare word plugin selects plugin-tls, and such a job is reported', async () => {
    const job = await jobFor('old-base-group-2', 'openapi plugin');
    expect(job.files).toContain(`${TOOLS}/plugin-tls.test.ts`);
    expect(aloneProblems([job], RUNS_ALONE)).toEqual([`old-base-group-2 runs ${TOOLS}/plugin-tls.test.ts beside other files`]);
  });

  test('self-test: a tests value that mixes --batch and file words is refused', async () => {
    await expect(jobFor('mixed', 'openapi --batch plugin-tls')).rejects.toThrow('unsupported tests value');
  });
});

describe('every integration test file', () => {
  test('runs in exactly one CI job, apart from the ones CI leaves out', () => {
    expect(allFiles.length).toBeGreaterThan(0);
    const wrong = allFiles.map((file) => ({ file, jobs: jobsRunning(file) })).filter((entry) => entry.jobs.length !== 1);
    expect(wrong).toEqual(NOT_IN_CI.map((file) => ({ file, jobs: [] })));
  });
});
