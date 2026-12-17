/**
 * Unit test: scripts/post-mirror-ci-status.sh (GitHub issue #570)
 *
 * CI runs in the mirror repository and is switched off for good here, so a pull request in this repository
 * has no check of its own. The script posts one commit status, `mirror-ci`, to the commit in this
 * repository that the mirror run is for, which is what `gh pr checks` and the merge rule in
 * AGENTS.md read. The mirror holds one snapshot commit per branch with new SHAs, so the source
 * commit is the `Source-Commit: <sha>` trailer in the message of the checked-out snapshot (written
 * by scripts/mirror-to-ci-repo.sh); the script reads it with real git and takes no SHA from the
 * environment. The other piece of real logic is mapping the CI jobs' results to a status state, and
 * that is what a wrong mapping would hide: a failed run shown green merges a broken PR.
 *
 * Each case runs the REAL script in a real git repository, with a `gh` stub first on PATH that
 * records the arguments it was called with (precedent: audit-integration-test-coverage.test.ts
 * stubs `yq` the same way). No network, no token.
 *
 * The rule: success only when each of the five CI jobs (`build`, `images`, `audit-test-coverage`,
 * `integration-test`, `security`) reported `success`; any failure is a failure (even next to a cancelled
 * job); anything else (cancelled, skipped, a job not reported, or a word the script does not know) is an
 * error, never a pass. The results arrive as five named variables, not one list, so a missing job cannot
 * hide behind the others (Cross-Agent Review CR-004). `images` is the job that builds and uploads the
 * Docker images, which the integration jobs wait for instead of for `build` (OpenSpec change
 * cut-ci-wall-clock-without-skipping-tests, capability ci-job-dependencies; GitHub issue #746): a failed
 * image build must fail the status whatever the other jobs report, and a missing result must not pass.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT = path.join(__dirname, '../../../scripts/post-mirror-ci-status.sh');
const SOURCE_REPO = 'prageethwarnak/nlp-ms';
const SHA = 'a'.repeat(40);
const RUN_URL = 'https://github.com/prageethwarnakci/nlp-ms/actions/runs/123456';

const trees: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) fs.rmSync(tree, { recursive: true, force: true });
});

interface Result {
  code: number;
  stderr: string;
  /** Arguments the gh stub was called with, or null when gh was never called */
  ghArgs: string[] | null;
}

/** What the mirror script writes: a snapshot commit message that names the source commit */
const SNAPSHOT_MESSAGE = `Snapshot of the source\n\nSource-Commit: ${SHA}\n`;

/**
 * Runs the script in a git repository whose one commit has `message` (the checked-out mirror snapshot).
 * A `message` of null runs it in a directory that is not a git repository.
 */
function run(
  mode: string | undefined,
  env: Record<string, string | undefined>,
  ghExit = 0,
  message: string | null = SNAPSHOT_MESSAGE,
): Result {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-status-'));
  trees.push(tree);
  const work = path.join(tree, 'work');
  fs.mkdirSync(work);
  if (message !== null) {
    const git = (...args: string[]): void => {
      const done = spawnSync('git', args, {
        cwd: work,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: tree, GIT_CONFIG_NOSYSTEM: '1' },
      });
      if (done.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${done.stderr}`);
    };
    git('init', '--quiet', '-b', 'main');
    git('-c', 'user.name=Mirror', '-c', 'user.email=mirror@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', message);
  }
  const bin = path.join(tree, 'bin');
  fs.mkdirSync(bin);
  const argsFile = path.join(tree, 'gh-args');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    ['#!/usr/bin/env bash', `printf '%s\\0' "$@" > "${argsFile}"`, `exit ${ghExit}`, ''].join('\n'),
    { mode: 0o755 },
  );
  const result = spawnSync('bash', mode === undefined ? [SCRIPT] : [SCRIPT, mode], {
    cwd: message === null ? tree : work,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: tree,
      ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
    } as NodeJS.ProcessEnv,
  });
  const ghArgs = fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').split('\0').slice(0, -1) : null;
  return { code: result.status ?? -1, stderr: result.stderr, ghArgs };
}

const BASE_ENV = { GH_TOKEN: 'token-value', SOURCE_REPO, RUN_URL };

interface JobResults {
  build?: string;
  images?: string;
  audit?: string;
  integration?: string;
  security?: string;
}

const ALL_SUCCESS: JobResults = { build: 'success', images: 'success', audit: 'success', integration: 'success', security: 'success' };

function final(
  results: JobResults,
  overrides: Record<string, string | undefined> = {},
  ghExit = 0,
  message: string | null = SNAPSHOT_MESSAGE,
): Result {
  return run(
    'final',
    {
      ...BASE_ENV,
      RESULT_BUILD: results.build,
      RESULT_IMAGES: results.images,
      RESULT_AUDIT: results.audit,
      RESULT_INTEGRATION: results.integration,
      RESULT_SECURITY: results.security,
      ...overrides,
    },
    ghExit,
    message,
  );
}

/** The value of a `-f key=value` field the script passed to `gh api` */
function field(result: Result, key: string): string | undefined {
  const args = result.ghArgs ?? [];
  const entry = args.find((arg) => arg.startsWith(`${key}=`));
  return entry === undefined ? undefined : entry.slice(key.length + 1);
}

describe('scripts/post-mirror-ci-status.sh', () => {
  describe('Positive Cases', () => {
    test('posts a success status to the source commit named in the snapshot message when every job succeeded', () => {
      const result = final(ALL_SUCCESS);

      expect(result.code, result.stderr).toBe(0);
      expect(result.ghArgs).toEqual(expect.arrayContaining(['api', `repos/${SOURCE_REPO}/statuses/${SHA}`]));
      expect(result.ghArgs).toContain('POST');
      expect(field(result, 'state')).toBe('success');
      expect(field(result, 'context')).toBe('mirror-ci');
      expect(field(result, 'target_url')).toBe(RUN_URL);
    });

    test('posts a pending status when the mirror run starts', () => {
      const result = run('pending', BASE_ENV);

      expect(result.code, result.stderr).toBe(0);
      expect(field(result, 'state')).toBe('pending');
      expect(field(result, 'context')).toBe('mirror-ci');
      expect(field(result, 'target_url')).toBe(RUN_URL);
    });

    test('takes the source commit from the Source-Commit trailer of the checked-out snapshot, not from the snapshot hash', () => {
      const other = 'c'.repeat(40);

      const result = final(ALL_SUCCESS, {}, 0, `A snapshot\n\nSource-Commit: ${other}\n`);

      expect(result.code, result.stderr).toBe(0);
      expect(result.ghArgs).toContain(`repos/${SOURCE_REPO}/statuses/${other}`);
    });

    test('posts the pending status to the same source commit', () => {
      const result = run('pending', BASE_ENV);

      expect(result.ghArgs).toContain(`repos/${SOURCE_REPO}/statuses/${SHA}`);
    });

    test.each<[string, JobResults, string]>([
      ['security failed', { ...ALL_SUCCESS, security: 'failure' }, 'failure'],
      ['build failed', { ...ALL_SUCCESS, build: 'failure' }, 'failure'],
      ['integration-test failed', { ...ALL_SUCCESS, integration: 'failure' }, 'failure'],
      ['integration-test cancelled', { ...ALL_SUCCESS, integration: 'cancelled' }, 'error'],
      ['two jobs skipped', { ...ALL_SUCCESS, audit: 'skipped', integration: 'skipped' }, 'error'],
      ['a failure next to a cancelled job and a skipped one', { ...ALL_SUCCESS, build: 'failure', audit: 'cancelled', integration: 'skipped' }, 'failure'],
    ])('maps the job results (%s) to the state %s', (_label, results, state) => {
      const result = final(results);

      expect(result.code, result.stderr).toBe(0);
      expect(field(result, 'state')).toBe(state);
    });

    // The image build job (`images`, GitHub issue #746): the integration jobs wait for it instead of for `build`, so its
    // result is one more of the named variables, read in the same loop as the other four.
    describe('the image build job (RESULT_IMAGES)', () => {
      test('posts success only when it succeeded next to the other four (every result is success)', () => {
        const result = final(ALL_SUCCESS);

        expect(result.code, result.stderr).toBe(0);
        expect(field(result, 'state')).toBe('success');
      });

      test.each<[string, JobResults]>([
        ['whatever the other four report: they all succeeded', { ...ALL_SUCCESS, images: 'failure' }],
        ['next to a cancelled job', { ...ALL_SUCCESS, images: 'failure', integration: 'cancelled' }],
        ['next to a skipped job and a cancelled one', { ...ALL_SUCCESS, images: 'failure', audit: 'skipped', integration: 'cancelled' }],
        ['when it is the only result that was reported', { images: 'failure' }],
      ])('posts failure when it failed, %s', (_label, results) => {
        const result = final(results);

        expect(result.code, result.stderr).toBe(0);
        expect(field(result, 'state')).toBe('failure');
        expect(field(result, 'description')).toMatch(/failed/i);
      });

      test('a failure of another job stays a failure when the images result is missing', () => {
        const result = final({ ...ALL_SUCCESS, images: undefined, security: 'failure' });

        expect(result.code, result.stderr).toBe(0);
        expect(field(result, 'state')).toBe('failure');
      });

      test.each<[string, string | undefined]>([
        ['cancelled', 'cancelled'],
        ['skipped', 'skipped'],
        ['empty', ''],
        ['an unknown word', 'banana'],
        ['missing (the variable is not set at all)', undefined],
      ])('never posts success when the images job is %s: it is an error even though the other four succeeded', (_label, value) => {
        const result = final({ ...ALL_SUCCESS, images: value });

        expect(result.code, result.stderr).toBe(0);
        expect(field(result, 'state')).toBe('error');
      });
    });

    test.each(['pending', 'final'])('keeps the %s description within the 140 characters GitHub allows', (mode) => {
      const result = mode === 'pending' ? run('pending', BASE_ENV) : final({ ...ALL_SUCCESS, build: 'failure', audit: 'cancelled', integration: 'skipped' });

      expect((field(result, 'description') ?? '').length).toBeGreaterThan(0);
      expect((field(result, 'description') ?? '').length).toBeLessThanOrEqual(140);
    });
  });

  describe('Negative Cases', () => {
    test.each<[string, JobResults]>([
      ['no result at all', {}],
      ['an unknown result word', { ...ALL_SUCCESS, audit: 'banana' }],
      ['an empty result', { ...ALL_SUCCESS, integration: '' }],
      ['one job reported (four results missing from a shortened list would look the same)', { build: 'success' }],
      ['only the image build job reported', { images: 'success' }],
    ])('never reports success for %s: it is an error (CR-004)', (_label, results) => {
      const result = final(results);

      expect(result.code, result.stderr).toBe(0);
      expect(field(result, 'state')).toBe('error');
    });

    // Each of the five results alone is missing while the other four succeeded: the missing one is not a pass.
    test.each<keyof JobResults>(['build', 'images', 'audit', 'integration', 'security'])(
      'never reports success when only the %s result is missing: it is an error (CR-004)',
      (job) => {
        const result = final({ ...ALL_SUCCESS, [job]: undefined });

        expect(result.code, result.stderr).toBe(0);
        expect(field(result, 'state')).toBe('error');
      },
    );

    test('ignores the old single RESULTS list: it can no longer make the status a success', () => {
      const result = final({}, { RESULTS: 'success success success success success' });

      expect(result.code, result.stderr).toBe(0);
      expect(field(result, 'state')).toBe('error');
    });

    test('fails, naming the secret, and calls gh not at all when the token is not set', () => {
      const result = final(ALL_SUCCESS, { GH_TOKEN: undefined });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('SOURCE_STATUS_TOKEN');
      expect(result.ghArgs).toBeNull();
    });

    test.each(['SOURCE_REPO', 'RUN_URL'])('fails and calls gh not at all when %s is not set', (name) => {
      const result = final(ALL_SUCCESS, { [name]: undefined });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(name);
      expect(result.ghArgs).toBeNull();
    });

    test.each([
      ['a repository that is not owner/name', { SOURCE_REPO: 'prageethwarnak/nlp-ms/../../x' }],
      ['a repository with a shell metacharacter', { SOURCE_REPO: 'owner/name;rm' }],
      ['a repository made of dot segments (path traversal in the API path)', { SOURCE_REPO: '../..' }],
    ])('rejects %s before calling gh', (_label, override) => {
      const result = final(ALL_SUCCESS, override);

      expect(result.code).not.toBe(0);
      expect(result.ghArgs).toBeNull();
    });

    test('ignores a SHA in the environment: the status cannot be pointed at another commit', () => {
      const result = final(ALL_SUCCESS, { SHA: 'b'.repeat(40) });

      expect(result.code, result.stderr).toBe(0);
      expect(result.ghArgs).toContain(`repos/${SOURCE_REPO}/statuses/${SHA}`);
      expect(result.ghArgs).not.toContain(`repos/${SOURCE_REPO}/statuses/${'b'.repeat(40)}`);
    });

    test.each<[string, string | null]>([
      ['a message with no Source-Commit trailer', 'A snapshot with no trailer\n'],
      ['a trailer that is not 40 hex characters', 'A snapshot\n\nSource-Commit: not-a-sha\n'],
      ['a trailer with upper-case hex', `A snapshot\n\nSource-Commit: ${'A'.repeat(40)}\n`],
      ['a trailer with text after the hash (path or shell metacharacters)', `A snapshot\n\nSource-Commit: ${SHA}/../x;rm\n`],
      ['two trailers (which one is meant?)', `A snapshot\n\nSource-Commit: ${SHA}\nSource-Commit: ${'c'.repeat(40)}\n`],
      ['a directory that is not a git repository', null],
    ])('fails, naming Source-Commit, and calls gh not at all for %s', (_label, message) => {
      const result = final(ALL_SUCCESS, {}, 0, message);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('Source-Commit');
      expect(result.ghArgs).toBeNull();
    });

    test('rejects an unknown mode and calls gh not at all', () => {
      const result = run('banana', BASE_ENV);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/usage/i);
      expect(result.ghArgs).toBeNull();
    });

    test('rejects a missing mode', () => {
      const result = run(undefined, BASE_ENV);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/usage/i);
    });

    test('fails when gh itself fails, so a status that was not posted is not silent', () => {
      const result = final(ALL_SUCCESS, {}, 1);

      expect(result.code).not.toBe(0);
    });
  });
});
