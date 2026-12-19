/**
 * Unit test: scripts/mirror-to-ci-repo.sh (GitHub issue #570)
 *
 * The script is what .github/workflows/mirror.yml runs to publish what CI needs to the CI mirror
 * repository, which is PUBLIC (free runner minutes). It is not an exact copy: it publishes one
 * parentless snapshot commit per branch, with excluded paths left out, company-identifying text
 * masked, and a fail-closed check that nothing on the deny list is left. A mistake here publishes
 * private text, so the behaviour is tested for real: every case runs the REAL script against two
 * local bare repositories (a source and a mirror) over file paths, with a small fixture rules
 * directory (MIRROR_RULES_DIR). No network, no GitHub, no token. The real rules, applied to this
 * repository's real tree, are tested in mirror-rules-real-tree.test.ts.
 *
 * Fixture names are neutral on purpose: this file is copied into the mirror too.
 *
 * What the script must do (and these cases pin):
 *   - copy only `main` and `agent/*` branches; never tags, other branches or refs/pull/*;
 *   - make one parentless commit per branch whose tree is the source tree minus the excluded paths,
 *     with text masked, submodule pointers, executable bits and binary files untouched, and whose
 *     message carries `Source-Commit: <source sha>` and none of the source's commit text;
 *   - make the same input give the same commit SHA, so a repeated run changes nothing;
 *   - follow the source (a moved branch is replaced, a deleted branch, stray tag and out-of-scope
 *     branch are removed from the mirror);
 *   - fail closed: a branch that still holds deny-listed text (in a file, a file name, a symlink target
 *     or the branch name) is not pushed, the others are, and the run fails naming the file and line but
 *     never printing the text; a scan that itself fails (not just finds nothing) publishes nothing;
 *   - refuse to prune when there is nothing to mirror;
 *   - keep the tokens out of the log, except as an `::add-mask::` command.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT = path.join(__dirname, '../../../scripts/mirror-to-ci-repo.sh');

const FIXTURE_EXCLUDE = ['# paths CI does not read', 'private/', 'SECRET.md', ''].join('\n');
const FIXTURE_REDACTIONS = [
  '# ordered literal rules: LEFT=>RIGHT',
  'dev@acmecorp.example=>maintainers@example.com',
  'AcmeCorp=>ExampleCorp',
  'ACMECORP=>EXAMPLECORP',
  'acmecorp=>examplecorp',
  '',
].join('\n');
const FIXTURE_DENYLIST = ['# text that must not reach the mirror, any case', 'acmecorp', ''].join('\n');

const trees: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) fs.rmSync(tree, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Source Author',
      GIT_AUTHOR_EMAIL: 'source-author@source.example',
      GIT_COMMITTER_NAME: 'Source Committer',
      GIT_COMMITTER_EMAIL: 'source-committer@source.example',
      GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z',
      GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

interface Repos {
  tree: string;
  source: string;
  mirror: string;
  work: string;
  rules: string;
}

const GITLINK_SHA = '1234567890abcdef1234567890abcdef12345678';

function writeFile(root: string, file: string, content: string | Buffer, mode?: number): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, mode === undefined ? undefined : { mode });
}

/**
 * A source bare repo with `main`, `agent/one` and `feature/skip`, a tag `v1` and a refs/pull/7/head,
 * holding text to mask, text to leave, an excluded directory and file, an executable, a binary file
 * and a submodule pointer; plus an empty mirror bare repo and a fixture rules directory.
 */
function makeRepos(): Repos {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-snapshot-'));
  trees.push(tree);
  const source = path.join(tree, 'source.git');
  const mirror = path.join(tree, 'mirror.git');
  const work = path.join(tree, 'work');
  const rules = path.join(tree, 'rules');
  git(tree, 'init', '--bare', '--quiet', '-b', 'main', source);
  git(tree, 'init', '--bare', '--quiet', '-b', 'main', mirror);
  git(tree, 'init', '--quiet', '-b', 'main', work);
  fs.mkdirSync(rules);
  fs.writeFileSync(path.join(rules, 'exclude.txt'), FIXTURE_EXCLUDE);
  fs.writeFileSync(path.join(rules, 'redactions.txt'), FIXTURE_REDACTIONS);
  fs.writeFileSync(path.join(rules, 'denylist.txt'), FIXTURE_DENYLIST);

  writeFile(work, 'src/app.ts', '// contact: dev@acmecorp.example\nexport const x = 1;\n');
  writeFile(work, 'src/tool.sh', '#!/bin/sh\necho hi\n', 0o755);
  writeFile(work, 'docs/keep.md', 'plain text, nothing to mask\n');
  writeFile(work, 'docs/mention.md', 'Built at AcmeCorp, ACMECORP-internal, host acmecorp.example\n');
  writeFile(work, 'private/hidden.md', 'excluded directory\n');
  writeFile(work, 'SECRET.md', 'excluded file\n');
  writeFile(work, 'assets/blob.bin', Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 9, 9]));
  git(work, 'add', '-A');
  git(work, 'update-index', '--add', '--cacheinfo', `160000,${GITLINK_SHA},modules/im`);
  git(work, 'commit', '--quiet', '-m', 'first, a source subject the mirror must not copy');
  git(work, 'tag', 'v1');
  git(work, 'checkout', '--quiet', '-b', 'agent/one');
  writeFile(work, 'src/extra.ts', 'export const extra = 2;\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'second');
  git(work, 'checkout', '--quiet', 'main');
  git(work, 'checkout', '--quiet', '-b', 'feature/skip');
  writeFile(work, 'src/skip.ts', 'export const skip = 3;\n');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'third');
  git(work, 'checkout', '--quiet', 'main');
  git(work, 'push', '--quiet', source, 'main', 'agent/one', 'feature/skip', 'v1');
  git(source, 'update-ref', 'refs/pull/7/head', git(work, 'rev-parse', 'agent/one'));
  return { tree, source, mirror, work, rules };
}

function refsOf(repo: string): Record<string, string> {
  const out = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  const refs: Record<string, string> = {};
  for (const line of out.split('\n').filter(Boolean)) {
    const [name, sha] = line.split(' ');
    refs[name] = sha;
  }
  return refs;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runScript(env: Record<string, string | undefined>, cwd: string): RunResult {
  const result = spawnSync('bash', [SCRIPT], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
    } as NodeJS.ProcessEnv,
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function mirrorRun(repos: Repos, extra: Record<string, string | undefined> = {}): RunResult {
  return runScript(
    { SOURCE_URL: repos.source, MIRROR_URL: repos.mirror, MIRROR_RULES_DIR: repos.rules, ...extra },
    repos.tree,
  );
}

/** Every path in the mirror branch's tree, with its mode and blob sha */
function treeOf(repo: string, ref: string): Record<string, { mode: string; sha: string }> {
  const out = git(repo, 'ls-tree', '-r', ref);
  const entries: Record<string, { mode: string; sha: string }> = {};
  for (const line of out.split('\n').filter(Boolean)) {
    const [meta, file] = line.split('\t');
    const [mode, , sha] = meta.split(' ');
    entries[file] = { mode, sha };
  }
  return entries;
}

function contentOf(repo: string, ref: string, file: string): string {
  const result = spawnSync('git', ['show', `${ref}:${file}`], { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git show ${ref}:${file} failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * A `git` first on PATH that behaves as git, except that it fails with exit 2 when its arguments contain
 * FAIL_GIT_MATCH: every such call, or only the `only`-th one when `only` is not 0 (and first prints one partial
 * result when FAIL_GIT_PARTIAL is set). It stands in for a search
 * that errors out (a full disk, a corrupt object, a killed process), which is not the same as a search that finds nothing.
 */
function failingGit(repos: Repos, match: string, partial = false, only = 0): Record<string, string> {
  const bin = path.join(repos.tree, 'failing-bin');
  fs.mkdirSync(bin, { recursive: true });
  const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(
    path.join(bin, 'git'),
    [
      '#!/usr/bin/env bash',
      'if [ -n "${FAIL_GIT_MATCH:-}" ] && [[ "$*" == *"$FAIL_GIT_MATCH"* ]]; then',
      '  calls=$(( $(cat "$FAIL_GIT_COUNTER" 2>/dev/null || echo 0) + 1 ))',
      '  echo "$calls" > "$FAIL_GIT_COUNTER"',
      '  if [ "${FAIL_GIT_ONLY:-0}" = 0 ] || [ "$calls" = "$FAIL_GIT_ONLY" ]; then',
      '    if [ -n "${FAIL_GIT_PARTIAL:-}" ]; then printf "%s\\0" "partial-result"; fi',
      '    echo "fatal: injected failure" >&2',
      '    exit 2',
      '  fi',
      'fi',
      'exec "$REAL_GIT" "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return {
    PATH: `${bin}:${process.env.PATH}`,
    REAL_GIT: realGit,
    FAIL_GIT_MATCH: match,
    FAIL_GIT_ONLY: String(only),
    FAIL_GIT_COUNTER: path.join(repos.tree, 'failing-git-calls'),
    ...(partial ? { FAIL_GIT_PARTIAL: '1' } : {}),
  };
}

/** Commit a symlink to a source branch and push it */
function commitSymlinkOnSource(repos: Repos, branch: string, link: string, target: string): void {
  git(repos.work, 'checkout', '--quiet', branch);
  const full = path.join(repos.work, link);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.symlinkSync(target, full);
  git(repos.work, 'add', '-A');
  git(repos.work, 'commit', '--quiet', '-m', `link ${link}`);
  git(repos.work, 'push', '--quiet', '--force', repos.source, branch);
  git(repos.work, 'checkout', '--quiet', 'main');
}

/** Commit a change to a source branch and push it */
function commitOnSource(repos: Repos, branch: string, file: string, content: string | Buffer): string {
  git(repos.work, 'checkout', '--quiet', branch);
  writeFile(repos.work, file, content);
  git(repos.work, 'add', '-A');
  git(repos.work, 'commit', '--quiet', '-m', `change ${file}`);
  git(repos.work, 'push', '--quiet', '--force', repos.source, branch);
  const tip = git(repos.work, 'rev-parse', 'HEAD');
  git(repos.work, 'checkout', '--quiet', 'main');
  return tip;
}

describe('scripts/mirror-to-ci-repo.sh', () => {
  describe('Positive Cases', () => {
    test('copies only main and agent/* branches: no tags, no other branch, no refs/pull/*', () => {
      const repos = makeRepos();
      expect(Object.keys(refsOf(repos.source))).toEqual(
        expect.arrayContaining(['refs/heads/feature/skip', 'refs/tags/v1', 'refs/pull/7/head']),
      );

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      expect(Object.keys(refsOf(repos.mirror)).sort()).toEqual(['refs/heads/agent/one', 'refs/heads/main']);
    });

    test('makes one parentless commit per branch; its message names the source commit and copies none of the source text', () => {
      const repos = makeRepos();
      const sourceRefs = refsOf(repos.source);

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      for (const branch of ['main', 'agent/one']) {
        const ref = `refs/heads/${branch}`;
        expect(git(repos.mirror, 'rev-list', '--count', ref), branch).toBe('1');
        expect(git(repos.mirror, 'log', '-1', '--format=%P', ref), branch).toBe('');
        const message = git(repos.mirror, 'log', '-1', '--format=%B', ref);
        expect(message).toContain(`Source-Commit: ${sourceRefs[ref]}`);
        expect(message).not.toMatch(/source subject|second|first/);
      }
    });

    test('gives the snapshot a fixed identity and the source commit date, never the source author', () => {
      const repos = makeRepos();

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      const log = git(repos.mirror, 'log', '-1', '--format=%an|%ae|%cn|%ce|%aI|%cI', 'refs/heads/main');
      expect(log).not.toMatch(/source/i);
      expect(log).toMatch(/\|2026-01-02T03:04:05(Z|\+00:00)\|2026-01-02T03:04:05(Z|\+00:00)$/);
    });

    test('leaves out the excluded directory and file, and keeps everything else', () => {
      const repos = makeRepos();

      expect(mirrorRun(repos).code).toBe(0);

      const files = Object.keys(treeOf(repos.mirror, 'refs/heads/main')).sort();
      expect(files).toEqual(['assets/blob.bin', 'docs/keep.md', 'docs/mention.md', 'modules/im', 'src/app.ts', 'src/tool.sh']);
      expect(Object.keys(treeOf(repos.mirror, 'refs/heads/agent/one'))).toContain('src/extra.ts');
    });

    test('masks text with the ordered rules, in every case variant they name', () => {
      const repos = makeRepos();

      expect(mirrorRun(repos).code).toBe(0);

      expect(contentOf(repos.mirror, 'refs/heads/main', 'src/app.ts')).toBe(
        '// contact: maintainers@example.com\nexport const x = 1;\n',
      );
      expect(contentOf(repos.mirror, 'refs/heads/main', 'docs/mention.md')).toBe(
        'Built at ExampleCorp, EXAMPLECORP-internal, host examplecorp.example\n',
      );
      expect(contentOf(repos.mirror, 'refs/heads/main', 'docs/keep.md')).toBe('plain text, nothing to mask\n');
    });

    test('keeps a file with nothing to mask byte-identical (same blob), the executable bit, a binary file and the submodule pointer', () => {
      const repos = makeRepos();
      const sourceTree = treeOf(repos.source, 'refs/heads/main');

      expect(mirrorRun(repos).code).toBe(0);

      const mirrorTree = treeOf(repos.mirror, 'refs/heads/main');
      expect(mirrorTree['docs/keep.md'].sha).toBe(sourceTree['docs/keep.md'].sha);
      expect(mirrorTree['assets/blob.bin'].sha).toBe(sourceTree['assets/blob.bin'].sha);
      expect(mirrorTree['src/tool.sh']).toEqual({ mode: '100755', sha: sourceTree['src/tool.sh'].sha });
      expect(mirrorTree['modules/im']).toEqual({ mode: '160000', sha: GITLINK_SHA });
      expect(mirrorTree['src/app.ts'].sha).not.toBe(sourceTree['src/app.ts'].sha);
    });

    test('masks the target of a symlink like any other text, and keeps its mode (git grep does not search symlink blobs)', () => {
      const repos = makeRepos();
      commitSymlinkOnSource(repos, 'agent/one', 'docs/link.md', '../notes/AcmeCorp-guide.md');

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      expect(treeOf(repos.mirror, 'refs/heads/agent/one')['docs/link.md'].mode).toBe('120000');
      expect(contentOf(repos.mirror, 'refs/heads/agent/one', 'docs/link.md')).toBe('../notes/ExampleCorp-guide.md');
    });

    test('gives the same commit SHA for the same input, and a second run changes nothing', () => {
      const repos = makeRepos();
      const secondMirror = path.join(repos.tree, 'mirror2.git');
      git(repos.tree, 'init', '--bare', '--quiet', '-b', 'main', secondMirror);

      expect(mirrorRun(repos).code).toBe(0);
      const first = refsOf(repos.mirror);
      expect(mirrorRun(repos, { MIRROR_URL: secondMirror }).code).toBe(0);
      expect(refsOf(secondMirror)).toEqual(first);

      const again = mirrorRun(repos);

      expect(again.code, again.stderr).toBe(0);
      expect(refsOf(repos.mirror)).toEqual(first);
    });

    test('follows the source: a moved branch gets a new parentless snapshot, a deleted branch, a stray tag and an out-of-scope branch are removed', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      const before = refsOf(repos.mirror);
      git(repos.work, 'push', '--quiet', repos.mirror, 'v1', 'feature/skip:refs/heads/feature/old');
      const newTip = commitOnSource(repos, 'main', 'src/app.ts', 'export const x = 5;\n');
      git(repos.source, 'update-ref', '-d', 'refs/heads/agent/one');

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      const after = refsOf(repos.mirror);
      expect(Object.keys(after)).toEqual(['refs/heads/main']);
      expect(after['refs/heads/main']).not.toBe(before['refs/heads/main']);
      expect(git(repos.mirror, 'rev-list', '--count', 'refs/heads/main')).toBe('1');
      expect(git(repos.mirror, 'log', '-1', '--format=%B', 'refs/heads/main')).toContain(`Source-Commit: ${newTip}`);
      expect(contentOf(repos.mirror, 'refs/heads/main', 'src/app.ts')).toBe('export const x = 5;\n');
    });

    test('leaves the mirror pull request refs alone (GitHub creates them for pull requests opened in the mirror)', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      git(repos.mirror, 'update-ref', 'refs/pull/3/head', refsOf(repos.mirror)['refs/heads/main']);

      const result = mirrorRun(repos);

      expect(result.code, result.stderr).toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toContain('refs/pull/3/head');
    });
  });

  describe('Negative Cases', () => {
    test('does not push a branch that still holds deny-listed text; pushes the others; fails naming file and line, never the text', () => {
      const repos = makeRepos();
      commitOnSource(repos, 'agent/one', 'src/leak.ts', 'const a = 1;\n// AcMeCoRp mixed case is not in the rules\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toEqual(['refs/heads/main']);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('agent/one');
      expect(output).toContain('src/leak.ts:2');
      expect(output).not.toMatch(/acmecorp/i);
    });

    test('catches deny-listed text inside a binary file, which masking cannot change', () => {
      const repos = makeRepos();
      commitOnSource(repos, 'agent/one', 'src/lib.bin', Buffer.concat([Buffer.from([0, 0, 1]), Buffer.from('xx acmecorp xx'), Buffer.from([0, 2])]));

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toEqual(['refs/heads/main']);
      expect(result.stderr).toContain('src/lib.bin');
    });

    test('catches deny-listed text in a file NAME, and does not print the name', () => {
      const repos = makeRepos();
      commitOnSource(repos, 'agent/one', 'docs/AcMeCoRp-notes.md', 'harmless text\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toEqual(['refs/heads/main']);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('agent/one');
      expect(output).not.toMatch(/acmecorp/i);
    });

    test('catches deny-listed text in a symlink target that no rule masks (CR-005), naming the link and never the text', () => {
      const repos = makeRepos();
      commitSymlinkOnSource(repos, 'agent/one', 'docs/link.md', '../notes/AcMeCoRp-guide.md');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toEqual(['refs/heads/main']);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('docs/link.md');
      expect(output).not.toMatch(/acmecorp/i);
    });

    test.each<[string, string, boolean]>([
      ['the masking search errors', ' grep -I ', false],
      ['the deny-list search errors', ' grep -a ', false],
      ['the deny-list search prints a partial result and then errors', ' grep -a ', true],
      ['the file-name listing errors', '--name-only', false],
    ])('publishes nothing at all when %s (CR-006: an error is not "no hits")', (_label, match, partial) => {
      const repos = makeRepos();

      const result = mirrorRun(repos, failingGit(repos, match, partial));

      expect(result.code).not.toBe(0);
      expect(refsOf(repos.mirror)).toEqual({});
      expect(result.stderr).toContain('injected failure');
    });

    test('does not print a path that itself holds deny-listed text, even when the file content is a hit too', () => {
      const repos = makeRepos();
      commitOnSource(repos, 'agent/one', 'docs/AcMeCoRp-note.md', 'text with AcMeCoRp inside\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror))).toEqual(['refs/heads/main']);
      expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/acmecorp/i);
    });

    // The per-branch calls of `git ls-tree -r -z` are, in order: the tip's entries, the symlink listing used for masking,
    // the symlink listing used for the deny check. Bash does not pass on the failure of a process substitution, so a
    // listing read that way could fail and the loop still finish (CR-008).
    test.each<[string, number, boolean]>([
      ['the symlink listing used for masking', 2, false],
      ['the symlink listing used for masking, after printing part of it', 2, true],
      ['the symlink listing used for the deny check', 3, false],
      ['the symlink listing used for the deny check, after printing part of it', 3, true],
    ])('publishes nothing at all when only %s fails, with an unsafe symlink in the tree (CR-008)', (_label, only, partial) => {
      const repos = makeRepos();
      commitSymlinkOnSource(repos, 'agent/one', 'docs/link.md', '../notes/AcMeCoRp-guide.md');

      const result = mirrorRun(repos, failingGit(repos, 'ls-tree -r -z', partial, only));

      expect(result.code).not.toBe(0);
      expect(refsOf(repos.mirror)).toEqual({});
      expect(result.stderr).toContain('injected failure');
    });

    test('does not publish a branch whose NAME holds deny-listed text, does not print the name, and fails (CR-007)', () => {
      const repos = makeRepos();
      git(repos.source, 'update-ref', 'refs/heads/agent/AcMeCoRp-fix', git(repos.work, 'rev-parse', 'agent/one'));

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror)).sort()).toEqual(['refs/heads/agent/one', 'refs/heads/main']);
      expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/acmecorp/i);
    });

    test('removes a branch from the mirror when its name turns out to hold deny-listed text (it is not kept like a blocked tree)', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      git(repos.source, 'update-ref', 'refs/heads/agent/AcMeCoRp-fix', git(repos.work, 'rev-parse', 'agent/one'));
      git(repos.work, 'push', '--quiet', repos.mirror, 'agent/one:refs/heads/agent/AcMeCoRp-fix');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(Object.keys(refsOf(repos.mirror)).sort()).toEqual(['refs/heads/agent/one', 'refs/heads/main']);
    });

    test('keeps the previous snapshot of a blocked branch instead of pruning it', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      const before = refsOf(repos.mirror);
      commitOnSource(repos, 'agent/one', 'src/leak.ts', '// AcMeCoRp\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(refsOf(repos.mirror)).toEqual(before);
    });

    test('refuses to prune when no branch matches (main or agent/*), and leaves the mirror untouched', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      const before = refsOf(repos.mirror);
      git(repos.source, 'update-ref', '-d', 'refs/heads/main');
      git(repos.source, 'update-ref', '-d', 'refs/heads/agent/one');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/refusing to prune/i);
      expect(refsOf(repos.mirror)).toEqual(before);
    });

    test('refuses to prune when the source has no branches at all, and leaves the mirror untouched', () => {
      const repos = makeRepos();
      expect(mirrorRun(repos).code).toBe(0);
      const before = refsOf(repos.mirror);
      const emptySource = path.join(repos.tree, 'empty.git');
      git(repos.tree, 'init', '--bare', '--quiet', '-b', 'main', emptySource);

      const result = mirrorRun(repos, { SOURCE_URL: emptySource });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/refusing to prune/i);
      expect(refsOf(repos.mirror)).toEqual(before);
    });

    test.each(['SOURCE_URL', 'MIRROR_URL'])('fails and names %s when it is not set', (missing) => {
      const repos = makeRepos();

      const result = mirrorRun(repos, { [missing]: undefined });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(missing);
      expect(refsOf(repos.mirror)).toEqual({});
    });

    test.each(['exclude.txt', 'redactions.txt', 'denylist.txt'])('fails and names the rules file %s when it is missing, and pushes nothing', (file) => {
      const repos = makeRepos();
      fs.rmSync(path.join(repos.rules, file));

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(file);
      expect(refsOf(repos.mirror)).toEqual({});
    });

    test('fails on a redaction rule it cannot read, instead of ignoring it', () => {
      const repos = makeRepos();
      fs.appendFileSync(path.join(repos.rules, 'redactions.txt'), 'a rule with no arrow\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('redactions.txt');
      expect(refsOf(repos.mirror)).toEqual({});
    });

    test('fails and pushes nothing when the deny list is empty (an empty list would pass anything)', () => {
      const repos = makeRepos();
      fs.writeFileSync(path.join(repos.rules, 'denylist.txt'), '# nothing\n\n');

      const result = mirrorRun(repos);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('denylist.txt');
      expect(refsOf(repos.mirror)).toEqual({});
    });

    test('fails when the source cannot be cloned, and does not touch the mirror', () => {
      const repos = makeRepos();

      const result = mirrorRun(repos, { SOURCE_URL: path.join(repos.tree, 'does-not-exist.git') });

      expect(result.code).not.toBe(0);
      expect(refsOf(repos.mirror)).toEqual({});
    });

    test('fails when the mirror cannot be pushed to', () => {
      const repos = makeRepos();

      const result = mirrorRun(repos, { MIRROR_URL: path.join(repos.tree, 'does-not-exist.git') });

      expect(result.code).not.toBe(0);
    });

    test('never prints a token; its encoded form appears only on an ::add-mask:: line', () => {
      const repos = makeRepos();
      const sourceToken = 'src-token-VALUE-1234567890';
      const mirrorToken = 'mir-token-VALUE-0987654321';
      const encode = (token: string): string => Buffer.from(`x-access-token:${token}`).toString('base64');

      const result = mirrorRun(repos, { SOURCE_TOKEN: sourceToken, MIRROR_TOKEN: mirrorToken });

      expect(result.code, result.stderr).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      for (const token of [sourceToken, mirrorToken]) {
        expect(output).not.toContain(token);
        const offending = output
          .split('\n')
          .filter((line) => line.includes(encode(token)) && !line.startsWith('::add-mask::'));
        expect(offending).toEqual([]);
      }
      expect(result.stdout).toContain(`::add-mask::${encode(sourceToken)}`);
      expect(result.stdout).toContain(`::add-mask::${encode(mirrorToken)}`);
    });
  });
});
