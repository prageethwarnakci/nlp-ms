/**
 * Unit Test: scripts/export-to-gitlab.sh runs under macOS's /bin/bash 3.2 when it stops early (GitHub issue #530)
 *
 * Under `set -u`, bash 3.2 treats `"${a[@]}"` of an empty array as an unbound variable. The script's EXIT trap
 * (`cleanup`) loops over `"${CLEANUP_DIRS[@]}"`, and that array is still empty when a preflight check calls `fail`
 * (no `gitlab` remote, a dirty working tree, ...), so the trap printed `CLEANUP_DIRS[@]: unbound variable` after the
 * real error message. export-to-gitlab.test.ts runs the script with whichever `bash` comes first on PATH (Homebrew
 * bash 5 on a developer machine), where that works, so it never covered it. The same bug class was #510
 * (deploy-dev-complete-bash32.test.ts).
 *
 * This test runs the real script under /bin/bash explicitly, in a throwaway git repository, and is skipped when
 * /bin/bash does not exist (it does on macOS and on every Linux distribution that follows the FHS).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, removeSuiteDir } from '../ci/_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/export-to-gitlab.sh');
const SYSTEM_BASH = '/bin/bash';
const HAS_SYSTEM_BASH = fs.existsSync(SYSTEM_BASH);
const UNBOUND = 'unbound variable';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'export-to-gitlab-bash32-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

function git(cwd: string, args: string[]): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
    { cwd, encoding: 'utf-8' }
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

/** Run the real script under /bin/bash in a fresh one-commit git repository, with a `gitlab` remote when asked and an untracked file when `dirty`. */
function exportScript(opts: { gitlabRemote: boolean; dirty: boolean; committedSymlink?: boolean }) {
  caseCounter += 1;
  const repo = path.join(suiteDir, `case-${caseCounter}`);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q']);
  if (opts.committedSymlink) {
    fs.mkdirSync(path.join(repo, 'gitlab'));
    fs.writeFileSync(path.join(repo, 'target.yml'), 'x: 1\n');
    fs.symlinkSync('../target.yml', path.join(repo, 'gitlab', 'gitlab-ci.yml'));
    git(repo, ['add', '-A']);
  }
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'initial']);
  if (opts.gitlabRemote)
    git(repo, ['remote', 'add', 'gitlab', 'https://gitlab.invalid/x.git']);
  if (opts.dirty) fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty\n');

  const result = spawnSync(SYSTEM_BASH, [SCRIPT], {
    cwd: repo,
    encoding: 'utf-8',
    env: {
      PATH: `/usr/bin${path.delimiter}/bin`,
      HOME: repo,
      LC_ALL: 'C',
    },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  };
}

describe.skipIf(!HAS_SYSTEM_BASH)(
  `export-to-gitlab.sh under ${SYSTEM_BASH} (macOS: bash 3.2) stopping before CLEANUP_DIRS has an entry (#530)`,
  () => {
    test('no gitlab remote: fails with its own message and the cleanup trap does not report an unbound variable', () => {
      const run = exportScript({ gitlabRemote: false, dirty: false });

      expect(run.output).toContain("No 'gitlab' remote configured");
      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(1);
    });

    test('dirty working tree: fails with its own message and the cleanup trap does not report an unbound variable', () => {
      const run = exportScript({ gitlabRemote: true, dirty: true });

      expect(run.output).toContain('Working tree is not clean');
      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(1);
    });

    test('gitlab/gitlab-ci.yml not committed: fails with its own message and the cleanup trap does not report an unbound variable', () => {
      const run = exportScript({ gitlabRemote: true, dirty: false });

      expect(run.output).toContain("Root file 'gitlab/gitlab-ci.yml' is not committed");
      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(1);
    });

    test('gitlab/gitlab-ci.yml committed as a symlink: fails with its own message and the cleanup trap does not report an unbound variable', () => {
      const run = exportScript({ gitlabRemote: true, dirty: false, committedSymlink: true });

      expect(run.output).toContain('not as a regular file');
      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(1);
    });
  }
);

describe.skipIf(HAS_SYSTEM_BASH)(
  'export-to-gitlab.sh under /bin/bash (#530)',
  () => {
    test.skip(`skipped: ${SYSTEM_BASH} does not exist on this machine`, () =>
      undefined);
  }
);
