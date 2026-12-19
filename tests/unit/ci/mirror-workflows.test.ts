/**
 * Unit test: the CI mirror workflows (GitHub issue #570)
 *
 * CI runs in the mirror repository (prageethwarnakci/nlp-ms) and is switched off for good here
 * (prageethwarnak/nlp-ms). Two workflow files make that work, and a mistake in either one is quiet:
 *
 *   - .github/workflows/mirror.yml publishes a filtered, masked snapshot of `main` and `agent/**`
 *     to the mirror, which is PUBLIC. It holds the mirror push token, so it must never run for a
 *     pull request, must run only in this repository, must not interpolate anything into a shell,
 *     and must take the script and its rules from the default branch, so a stale branch cannot
 *     publish with old rules.
 *   - .github/workflows/ci.yml runs on every branch push too, so the mirror gets per-branch CI.
 *     Here that extra push trigger must not start a second run next to the `pull_request` run if the
 *     owner ever re-enables CI here, so every root job carries a guard. In the mirror it must never run
 *     for a pull request (an outsider's pull request would run CI with no secrets and fail
 *     noisily), and must not upload the failure logs (public artifacts). Two jobs report back to the
 *     pull request through scripts/post-mirror-ci-status.sh, which reads the source commit from the
 *     snapshot's message. The final report waits for every other job, `images` (the Docker image
 *     build the integration jobs wait for, GitHub issue #746) included, and gets each result by name.
 *
 * The guards are evaluated against a table of (repository, event, ref) scenarios rather than only
 * matched as text, so a guard that reads right but selects wrongly fails here.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { type GithubContext, MIRROR_REPO, SOURCE_REPO, evaluateCondition } from './_helpers/workflow-conditions';

const WORKFLOWS_DIR = join(__dirname, '../../../.github/workflows');
const PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string | boolean;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface WorkflowJob {
  name?: string;
  if?: string | boolean;
  needs?: string | string[];
  permissions?: Record<string, string> | string;
  steps?: WorkflowStep[];
  'timeout-minutes'?: number;
}
interface Workflow {
  on?: Record<string, unknown>;
  permissions?: Record<string, string> | string;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string };
  jobs?: Record<string, WorkflowJob>;
}

function loadWorkflow(file: string): Workflow {
  return yaml.load(readFileSync(join(WORKFLOWS_DIR, file), 'utf8')) as Workflow;
}

function allSteps(workflow: Workflow): WorkflowStep[] {
  return Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
}

describe('mirror.yml', () => {
  const workflow = loadWorkflow('mirror.yml');
  const job = (workflow.jobs ?? {})['mirror'];
  const steps = job?.steps ?? [];
  const runText = steps.map((step) => step.run ?? '').join('\n');

  describe('Positive Cases', () => {
    test('runs on a push of main or an agent branch, a deletion, a daily schedule and a manual dispatch', () => {
      const on = workflow.on ?? {};
      expect(Object.keys(on).sort()).toEqual(['delete', 'push', 'schedule', 'workflow_dispatch']);
      expect(on['push']).toEqual({ branches: ['main', 'agent/**'] });
    });

    test('runs only in this repository, so a fork or the mirror itself never pushes', () => {
      expect(job).toBeDefined();
      for (const github of [
        { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/agent/x' },
        { repository: SOURCE_REPO, event_name: 'schedule', ref: 'refs/heads/main' },
      ]) {
        expect(evaluateCondition(job.if, github)).toBe(true);
      }
      for (const repository of [MIRROR_REPO, 'someone/nlp-ms']) {
        expect(evaluateCondition(job.if, { repository, event_name: 'push', ref: 'refs/heads/main' })).toBe(false);
      }
    });

    test('has the least permission (contents: read) and runs one at a time without cancelling a push', () => {
      expect(workflow.permissions).toEqual({ contents: 'read' });
      expect(workflow.concurrency?.['cancel-in-progress']).toBe(false);
    });

    test('hands the push token to the script as an environment value, never inside the run text', () => {
      const withToken = steps.filter((step) => JSON.stringify(step.env ?? {}).includes('secrets.MIRROR_PUSH_TOKEN'));
      expect(withToken.length).toBeGreaterThan(0);
      expect(runText).not.toMatch(/\$\{\{\s*secrets\./);
    });

    test('runs scripts/mirror-to-ci-repo.sh against the mirror repository', () => {
      expect(runText).toContain('scripts/mirror-to-ci-repo.sh');
      const mirrorUrls = steps.map((step) => step.env?.['MIRROR_URL']).filter(Boolean);
      expect(mirrorUrls).toEqual([`https://github.com/${MIRROR_REPO}.git`]);
    });

    test('takes the script and its rules from the default branch, except for a manual dispatch, which uses the branch it was started on', () => {
      // A push to a stale branch must not publish every branch with that branch's older rules. A manual dispatch
      // is how a branch that is not merged yet is tried out. A deleted branch's ref no longer exists either.
      const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout).toBeDefined();
      expect(String(checkout?.with?.['ref'])).toMatch(
        /^\$\{\{\s*github\.event_name == 'workflow_dispatch' && github\.sha \|\| github\.event\.repository\.default_branch\s*\}\}$/,
      );
      expect(checkout?.with?.['sparse-checkout']).toBe('scripts');
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    });

    test('falls back to the pushed commit, for a push only, while the default branch has no mirror script (the first run is tried out before the change is merged)', () => {
      const fallback = steps.filter((step) => step.uses?.startsWith('actions/checkout@'))[1];
      expect(fallback).toBeDefined();
      expect(fallback.uses).toMatch(PINNED_ACTION);
      expect(fallback.if).toBe("github.event_name == 'push' && hashFiles('scripts/mirror-to-ci-repo.sh') == ''");
      expect(fallback.with?.['ref']).toBe('${{ github.sha }}');
      expect(fallback.with?.['sparse-checkout']).toBe('scripts');
      expect(fallback.with?.['persist-credentials']).toBe(false);
    });

    test('skips with a warning when the default branch has no mirror script yet, so the pull request that adds it keeps no red check; a manual dispatch fails', () => {
      const check = steps.find((step) => step.id === 'script');
      expect(check?.run).toMatch(/-f scripts\/mirror-to-ci-repo\.sh/);
      expect(check?.run).toContain('::warning::');
      expect(check?.run).toMatch(/workflow_dispatch[\s\S]*exit 1/);
      const after = steps.slice(steps.indexOf(check as WorkflowStep) + 1).filter((step) => step.run !== undefined);
      expect(after.length).toBeGreaterThan(0);
      for (const step of after) expect(String(step.if), step.name ?? '').toContain("steps.script.outputs.present == 'true'");
    });

    test('pins every action it uses to a full commit SHA', () => {
      const used = steps.map((step) => step.uses).filter((uses): uses is string => uses !== undefined);
      expect(used.length).toBeGreaterThan(0);
      for (const uses of used) expect(uses).toMatch(PINNED_ACTION);
    });

    test('fails clearly, naming the secret, when the push token is not configured', () => {
      expect(runText).toContain('MIRROR_PUSH_TOKEN');
      expect(runText).toMatch(/exit 1/);
    });
  });

  describe('Negative Cases', () => {
    test('is never triggered by a pull request (the push token must not reach pull request code)', () => {
      const triggers = Object.keys(workflow.on ?? {});
      expect(triggers).not.toContain('pull_request');
      expect(triggers).not.toContain('pull_request_target');
    });

    test('does not use git push --mirror (it would try to push refs/pull/*, which GitHub rejects)', () => {
      expect(runText).not.toMatch(/--mirror/);
      expect(runText).not.toContain('refs/pull');
    });

    test('does not trigger on a tag push (tags are not copied, and a tag can carry a name that identifies the source)', () => {
      expect(JSON.stringify((workflow.on ?? {})['push'])).not.toContain('tags');
    });

    test('is not given rules or paths by the caller: the rules come from the checked-out scripts directory only', () => {
      for (const step of steps) {
        expect(Object.keys(step.env ?? {}), step.name ?? '').not.toContain('MIRROR_RULES_DIR');
      }
    });
  });
});

describe('ci.yml', () => {
  const workflow = loadWorkflow('ci.yml');
  const jobs = workflow.jobs ?? {};
  const rootJobNames = Object.entries(jobs)
    .filter(([name, job]) => job.needs === undefined && name !== 'report-pending')
    .map(([name]) => name);

  describe('Positive Cases', () => {
    test('runs on a push to any branch, and still on a pull request into main', () => {
      const on = workflow.on ?? {};
      expect(on['push']).toMatchObject({ branches: ['**'] });
      expect(on['pull_request']).toMatchObject({ branches: ['main'] });
      expect(Object.keys(on)).toContain('workflow_dispatch');
    });

    test('keeps the four existing jobs, adds the image build job (#746) and the two reporting jobs', () => {
      expect(Object.keys(jobs).sort()).toEqual(
        ['audit-test-coverage', 'build', 'images', 'integration-test', 'report-pending', 'report-to-source', 'security'].sort(),
      );
      expect(rootJobNames.sort()).toEqual(['audit-test-coverage', 'build', 'images', 'security']);
      expect(jobs['integration-test'].needs).toEqual(['images', 'audit-test-coverage']);
    });

    describe.each(['build', 'images', 'audit-test-coverage', 'security'])('the root job %s', (name) => {
      const scenarios: Array<[string, GithubContext, boolean]> = [
        ['a pull request here', { repository: SOURCE_REPO, event_name: 'pull_request', ref: 'refs/pull/9/merge' }, true],
        ['a push to main here', { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/main' }, true],
        ['a manual dispatch here', { repository: SOURCE_REPO, event_name: 'workflow_dispatch', ref: 'refs/heads/agent/x' }, true],
        ['a push to an agent branch in the mirror', { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/agent/x' }, true],
        ['a push to main in the mirror', { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/main' }, true],
        ['a manual dispatch in the mirror', { repository: MIRROR_REPO, event_name: 'workflow_dispatch', ref: 'refs/heads/agent/x' }, true],
        ['a pull request opened in the mirror (an outsider cannot get CI run there)', { repository: MIRROR_REPO, event_name: 'pull_request', ref: 'refs/pull/3/merge' }, false],
        ['a pull request in a fork', { repository: 'someone/nlp-ms', event_name: 'pull_request', ref: 'refs/pull/3/merge' }, true],
      ];
      test.each(scenarios)('runs for %s', (_label, github, expected) => {
        expect(evaluateCondition(jobs[name].if, github)).toBe(expected);
      });

      test('is skipped for a push to an agent branch here, where the pull_request run covers it', () => {
        const github = { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/agent/x' };
        expect(evaluateCondition(jobs[name].if, github)).toBe(false);
      });

      test('is skipped for a push to an agent branch in a fork', () => {
        const github = { repository: 'someone/nlp-ms', event_name: 'push', ref: 'refs/heads/agent/x' };
        expect(evaluateCondition(jobs[name].if, github)).toBe(false);
      });
    });

    test('report-pending runs only in the mirror, for a push or a dispatch, at the start, and needs nothing', () => {
      const job = jobs['report-pending'];
      expect(job.needs).toBeUndefined();
      for (const event_name of ['push', 'workflow_dispatch']) {
        expect(evaluateCondition(job.if, { repository: MIRROR_REPO, event_name, ref: 'refs/heads/agent/x' })).toBe(true);
      }
      expect(evaluateCondition(job.if, { repository: MIRROR_REPO, event_name: 'pull_request', ref: 'refs/pull/3/merge' })).toBe(false);
      for (const repository of [SOURCE_REPO, 'someone/nlp-ms']) {
        expect(evaluateCondition(job.if, { repository, event_name: 'push', ref: 'refs/heads/agent/x' })).toBe(false);
      }
    });

    test('report-to-source runs only in the mirror, after all five jobs and after report-pending, even when one failed', () => {
      const job = jobs['report-to-source'];
      // After report-pending too: otherwise a pending job that is queued while the others finish quickly could
      // post last and leave the pull request pending for good (Cross-Agent Review CR-003).
      expect(job.needs).toEqual(['build', 'images', 'audit-test-coverage', 'integration-test', 'security', 'report-pending']);
      expect(String(job.if)).toContain('always()');
      expect(evaluateCondition(job.if, { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/agent/x' })).toBe(true);
      // A pull request opened in the mirror has no source commit to report to (its commit is a merge commit).
      expect(evaluateCondition(job.if, { repository: MIRROR_REPO, event_name: 'pull_request', ref: 'refs/pull/3/merge' })).toBe(false);
      for (const repository of [SOURCE_REPO, 'someone/nlp-ms']) {
        expect(evaluateCondition(job.if, { repository, event_name: 'push', ref: 'refs/heads/agent/x' })).toBe(false);
      }
    });

    describe.each([
      ['report-pending', 'pending'],
      ['report-to-source', 'final'],
    ])('the reporting job %s', (name, mode) => {
      const job = jobs[name];
      const steps = job.steps ?? [];
      const post = steps.find((step) => step.run?.includes('post-mirror-ci-status.sh'));

      test(`posts the ${mode} status to this repository through the script`, () => {
        expect(post).toBeDefined();
        expect(post?.run).toContain(`post-mirror-ci-status.sh ${mode}`);
        expect(post?.env?.['SOURCE_REPO']).toBe(SOURCE_REPO);
        expect(post?.env?.['GH_TOKEN']).toBe('${{ secrets.SOURCE_STATUS_TOKEN }}');
        expect(post?.env?.['RUN_URL']).toContain('github.run_id');
      });

      test('gives the script no SHA: it reads the source commit from the checked-out snapshot (the mirror has new SHAs)', () => {
        expect(post?.env?.['SHA']).toBeUndefined();
        expect(JSON.stringify(post)).not.toContain('github.sha');
      });

      test('checks out only the scripts directory, with no stored credentials, and pins the action', () => {
        const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
        expect(checkout?.uses).toMatch(PINNED_ACTION);
        expect(checkout?.with?.['persist-credentials']).toBe(false);
        expect(checkout?.with?.['sparse-checkout']).toBe('scripts');
      });

      test('has read-only contents permission and a timeout', () => {
        expect(job.permissions).toEqual({ contents: 'read' });
        expect(job['timeout-minutes']).toBeGreaterThan(0);
      });
    });

    test('report-to-source hands each job result to the script by name, so a missing one cannot hide in a list', () => {
      const post = (jobs['report-to-source'].steps ?? []).find((step) => step.run?.includes('post-mirror-ci-status.sh'));
      expect(post?.env).toMatchObject({
        RESULT_BUILD: '${{ needs.build.result }}',
        RESULT_IMAGES: '${{ needs.images.result }}',
        RESULT_AUDIT: '${{ needs.audit-test-coverage.result }}',
        RESULT_INTEGRATION: '${{ needs.integration-test.result }}',
        RESULT_SECURITY: '${{ needs.security.result }}',
      });
      expect(post?.env?.['RESULTS']).toBeUndefined();
    });
  });

  describe('Negative Cases', () => {
    test('has no root job without a guard (a new unguarded job would run twice once CI is back on here)', () => {
      for (const name of rootJobNames) {
        expect(jobs[name].if, `root job ${name} has no if: guard`).toBeDefined();
      }
    });

    test('the SOURCE_STATUS_TOKEN secret is used only by the two reporting jobs', () => {
      for (const [name, job] of Object.entries(jobs)) {
        const text = JSON.stringify(job);
        if (name === 'report-pending' || name === 'report-to-source') continue;
        expect(text, `job ${name}`).not.toContain('SOURCE_STATUS_TOKEN');
      }
    });

    test('no reporting job puts a secret or a context value inside its run text', () => {
      for (const name of ['report-pending', 'report-to-source']) {
        for (const step of jobs[name].steps ?? []) {
          expect(step.run ?? '', `${name}: ${step.name ?? ''}`).not.toMatch(/\$\{\{/);
        }
      }
    });

    test('the push trigger has no paths-ignore: a docs-only commit pushed after a code commit must still get a result', () => {
      // A path filter on a push looks only at that push, while the pull_request filter looks at the whole pull
      // request. With the filter on the push, a changelog commit pushed last left the pull request head with no
      // mirror-ci status (Cross-Agent Review CR-002).
      const push = (workflow.on ?? {})['push'] as { 'paths-ignore'?: string[]; paths?: string[] };
      expect(push['paths-ignore']).toBeUndefined();
      expect(push.paths).toBeUndefined();
    });

    test('the pull_request trigger keeps its paths-ignore list, so a docs-only pull request starts no run here', () => {
      const pullRequest = (workflow.on ?? {})['pull_request'] as { 'paths-ignore'?: string[] };
      expect(pullRequest['paths-ignore']).toEqual(expect.arrayContaining(['docs/**', '**/*.md', 'changelog.d/**']));
    });

    test('forwards the optional embeddings fallback to both integration steps, next to OPENAI_API_KEY, so the mirror can embed through Copilot without an OpenAI key', () => {
      // The runner uses EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL only when OPENAI_API_KEY is empty (docs/troubleshooting.md),
      // so forwarding both changes nothing where OPENAI_API_KEY is set. The values come from the mirror's own secret and variable.
      const withOpenAiKey = (jobs['integration-test'].steps ?? []).filter((step) => step.env?.['OPENAI_API_KEY'] !== undefined);
      expect(withOpenAiKey).toHaveLength(2);
      for (const step of withOpenAiKey) {
        expect(step.env?.['OPENAI_API_KEY'], step.name ?? '').toBe('${{ secrets.OPENAI_API_KEY }}');
        expect(step.env?.['EMBEDDINGS_API_KEY'], step.name ?? '').toBe('${{ secrets.EMBEDDINGS_API_KEY }}');
        expect(step.env?.['EMBEDDINGS_BASE_URL'], step.name ?? '').toBe('${{ vars.EMBEDDINGS_BASE_URL }}');
      }
    });

    describe.each(['build', 'images', 'audit-test-coverage', 'integration-test', 'security'])('log masking in the job %s', (name) => {
      // The mirror is public, and CI checks out the private im repository, so a failing test could print its text. A secret
      // holds the words to hide (one per line, never written in a file); this step registers each with the runner, which
      // then replaces it with *** in the rest of the job's log. Unset here, so it does nothing.
      // Read inside the test, so a job that is missing fails this test by name instead of the whole file at load.
      const first = () => (jobs[name]?.steps ?? [])[0];

      test('starts with a step that registers the words of the LOG_MASK_VALUES secret, from the secret and not from the run text', () => {
        expect(first()?.env?.['LOG_MASK_VALUES']).toBe('${{ secrets.LOG_MASK_VALUES }}');
        expect(first()?.run).toContain('::add-mask::');
        expect(first()?.run ?? '').not.toMatch(/\$\{\{/);
      });
    });

    describe('the log-masking step script', () => {
      const script = String(((jobs['build'].steps ?? [])[0] ?? {}).run);
      // The runner runs a step with no `shell:` key as `bash -e <file>`, on a machine with no startup files. --noprofile and
      // --norc change only which startup files bash reads (issue #649), nothing about how it runs the script, so the script
      // runs as it does there on any developer's machine. `extraEnv` is for the tests that plant a hostile startup file; it
      // carries nothing the runner would not have.
      const run = (value: string | undefined, extraEnv: Record<string, string> = {}) =>
        spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, ...extraEnv, ...(value === undefined ? {} : { LOG_MASK_VALUES: value }) } as NodeJS.ProcessEnv,
        });

      test('registers every non-empty line as its own mask, the last one too when it has no newline', () => {
        const result = run('Alpha\n\nbeta word\nGAMMA');

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.split('\n').filter(Boolean)).toEqual(['::add-mask::Alpha', '::add-mask::beta word', '::add-mask::GAMMA']);
      });

      test.each([
        ['unset', undefined],
        ['empty', ''],
        ['only blank lines', '\n\n'],
      ])('does nothing and succeeds when the secret is %s (the source repository has none)', (_label, value) => {
        const result = run(value);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('');
      });

      test('never prints the words except inside an add-mask command', () => {
        const result = run('SecretWord');

        expect(result.stdout.replace('::add-mask::SecretWord', '')).not.toContain('SecretWord');
        expect(result.stderr).not.toContain('SecretWord');
      });

      // Issue #649: the runner starts the script in a clean bash, so this spawn must not depend on the developer's shell startup
      // files. With only PATH in its environment, bash is started with SHLVL unset and a socket for stdin, which many builds
      // (Debian's, Nix's) take for a start by rshd or sshd and so read ~/.bashrc; an unguarded one broke the script with
      // exit 127 before it ran. The files below are planted rather than the developer's own, and each one writes a marker
      // and exits 97, so reading it shows in both the status and the marker.
      describe('without the developer shell startup files (issue #649)', () => {
        let dir: string;
        let home: string;
        let bashrcMarker: string;
        let bashEnvFile: string;
        let bashEnvMarker: string;

        const planted = (marker: string) => `printf read > '${marker}'\nexit 97\n`;

        beforeEach(() => {
          dir = mkdtempSync(join(tmpdir(), 'log-mask-startup-'));
          home = join(dir, 'home');
          mkdirSync(home);
          bashrcMarker = join(dir, 'bashrc-was-read');
          bashEnvMarker = join(dir, 'bash-env-was-read');
          bashEnvFile = join(dir, 'hostile-bash-env.sh');
          writeFileSync(join(home, '.bashrc'), planted(bashrcMarker));
          writeFileSync(bashEnvFile, planted(bashEnvMarker));
        });

        afterEach(() => {
          vi.unstubAllEnvs();
          rmSync(dir, { recursive: true, force: true });
        });

        test('does not read ~/.bashrc, so a .bashrc that fails cannot stop the script before it runs', () => {
          const result = run('Alpha\nbeta', { HOME: home });

          expect(existsSync(bashrcMarker), 'the planted ~/.bashrc was read').toBe(false);
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout.split('\n').filter(Boolean)).toEqual(['::add-mask::Alpha', '::add-mask::beta']);
        });

        test('does not run a BASH_ENV file from the developer environment either, with the secret unset', () => {
          vi.stubEnv('BASH_ENV', bashEnvFile);

          const result = run(undefined, { HOME: home });

          expect(existsSync(bashEnvMarker), 'the BASH_ENV file was run').toBe(false);
          expect(existsSync(bashrcMarker), 'the planted ~/.bashrc was read').toBe(false);
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toBe('');
        });

        test('the planted files do fire in a bash that is not told to skip them, so the two tests above cannot pass for nothing', () => {
          const env = { PATH: process.env.PATH, HOME: home, BASH_ENV: bashEnvFile } as NodeJS.ProcessEnv;

          const plain = spawnSync('bash', ['-c', ':'], { env, stdio: 'ignore' });
          const interactive = spawnSync('bash', ['-i', '-c', ':'], { env, stdio: 'ignore' });

          expect(existsSync(bashEnvMarker), 'BASH_ENV was not honoured by a plain bash -c').toBe(true);
          expect(existsSync(bashrcMarker), 'an interactive bash did not read ~/.bashrc').toBe(true);
          expect([plain.status, interactive.status]).toEqual([97, 97]);
        });
      });
    });

    test('a newer push cancels the run in progress on a branch, but never on main (issue #594)', () => {
      // A cancelled run's report job posts `mirror-ci: error` to its commit. On a branch that does not matter, because the
      // pull request's head has moved on; on main it left a finished-looking `error` on a commit whose content a newer run
      // covers. With no cancellation on main, a run in progress finishes, one run waits behind it, and a newer push replaces the
      // waiting one, so a commit that never ran gets no status at all instead of a misleading one.
      const concurrency = workflow.concurrency;
      expect(concurrency?.group).toBe('${{ github.workflow }}-${{ github.ref }}');
      const github = (ref: string) => ({ repository: MIRROR_REPO, event_name: 'push', ref });
      expect(evaluateCondition(String(concurrency?.['cancel-in-progress']), github('refs/heads/main'))).toBe(false);
      expect(evaluateCondition(String(concurrency?.['cancel-in-progress']), github('refs/heads/agent/some-branch'))).toBe(true);
      expect(evaluateCondition(String(concurrency?.['cancel-in-progress']), { ...github('refs/pull/9/merge'), event_name: 'pull_request' })).toBe(true);
    });

    test('the two failure-log artifacts are not uploaded in the mirror (its artifacts are public); the Docker images the jobs share are', () => {
      const uploads = allSteps(workflow).filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
      const logUploads = uploads.filter((step) => /nlp-ms-pod-log|kb-ingest-job-logs/.test(String(step.with?.['name'])));
      const shared = uploads.filter((step) => step.with?.['name'] === 'docker-images');
      expect(logUploads).toHaveLength(2);
      expect(shared).toHaveLength(1);
      expect(uploads).toHaveLength(3);
      for (const step of logUploads) {
        expect(String(step.if), step.name ?? '').toContain(`github.repository != '${MIRROR_REPO}'`);
      }
      expect(String(shared[0].if)).not.toContain(MIRROR_REPO);
    });

    test('the mirror workflow file is not reused as a second ci trigger (no mirror.yml step in ci.yml)', () => {
      expect(allSteps(workflow).some((step) => (step.run ?? '').includes('mirror-to-ci-repo.sh'))).toBe(false);
    });
  });
});
