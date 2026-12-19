/**
 * Unit test: the CI mirror's real rules, applied to this repository's real files (GitHub issue #570)
 *
 * The mirror is PUBLIC, and what reaches it is whatever scripts/mirror-to-ci-repo.sh produces from
 * the rules in scripts/mirror-rules/ (what to leave out, what to mask, what must not remain). The
 * script itself is tested against fixtures in mirror-to-ci-repo-script.test.ts. This file answers the
 * other question: do the REAL rules, run over the REAL tree, produce a clean snapshot? It is what
 * stops a pull request that adds a new company-identifying string, or a new file the rules cannot
 * mask, from reaching the mirror: the pull request's own CI fails here first, while it is still
 * private.
 *
 * It snapshots the working tree (committed or not), runs the real script with the real rules, and
 * checks the one resulting branch. It needs git and perl, nothing else. It is skipped in the mirror
 * itself, which holds the already-masked copy and not the rules.
 *
 * The identifying strings are not written in this file (it would be masked in the mirror); the
 * sentinels below are built from pieces, and the rest come from the rules files.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { excludeRuleFor, ruleLines } from './_helpers/mirror-exclude-rules';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/mirror-to-ci-repo.sh');
const RULES = path.join(REPO_ROOT, 'scripts/mirror-rules');
const IN_THE_MIRROR = process.env.GITHUB_REPOSITORY === 'prageethwarnakci/nlp-ms';
const BRANCH = 'agent/real-tree';

// Built from pieces so this file holds none of the strings it looks for.
const SENTINELS = ['tel' + 'stra', 'gnt' + '/ina', 'intent-management-' + 'enabler'];

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

function rulesLines(file: string): string[] {
  return ruleLines(fs.readFileSync(path.join(RULES, file), 'utf8'));
}

/** The working tree, committed or not, as one parentless commit (a temporary index; the real index and history are untouched) */
function snapshotWorkingTree(workDir: string): string {
  const index = path.join(workDir, 'snapshot-index');
  const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
  git(REPO_ROOT, ['read-tree', 'HEAD'], env);
  git(REPO_ROOT, ['add', '-A'], env);
  const tree = git(REPO_ROOT, ['write-tree'], env).trim();
  return git(REPO_ROOT, ['commit-tree', tree, '-m', 'working tree'], env).trim();
}

interface Built {
  dir: string;
  mirror: string;
  sourceTree: Record<string, string>;
  mirrorTree: Record<string, string>;
  run: { code: number; stderr: string; stdout: string };
}

let built: Built | undefined;

describe.skipIf(IN_THE_MIRROR)('the real mirror rules over this repository\'s real tree', () => {
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-real-tree-'));
    const source = path.join(dir, 'source.git');
    const mirror = path.join(dir, 'mirror.git');
    git(dir, ['init', '--bare', '--quiet', '-b', 'main', source]);
    git(dir, ['init', '--bare', '--quiet', '-b', 'main', mirror]);
    const commit = snapshotWorkingTree(dir);
    git(REPO_ROOT, ['push', '--quiet', source, `${commit}:refs/heads/${BRANCH}`]);
    const result = spawnSync('bash', [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', SOURCE_URL: source, MIRROR_URL: mirror },
    });
    const treeOf = (repo: string, ref: string): Record<string, string> => {
      const exists = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: repo });
      if (exists.status !== 0) return {};
      const out: Record<string, string> = {};
      for (const line of git(repo, ['ls-tree', '-r', ref]).split('\n').filter(Boolean)) {
        const [meta, file] = line.split('\t');
        out[file] = meta;
      }
      return out;
    };
    built = {
      dir,
      mirror,
      sourceTree: treeOf(source, `refs/heads/${BRANCH}`),
      mirrorTree: treeOf(mirror, `refs/heads/${BRANCH}`),
      run: { code: result.status ?? -1, stderr: result.stderr, stdout: result.stdout },
    };
  }, 300_000);

  afterAll(() => {
    if (built) fs.rmSync(built.dir, { recursive: true, force: true });
  });

  describe('Positive Cases', () => {
    test('the real script and rules produce a snapshot with no deny-listed text (exit 0)', () => {
      expect(built?.run.code, `${built?.run.stderr}\n${built?.run.stdout}`).toBe(0);
      expect(Object.keys(built?.mirrorTree ?? {}).length).toBeGreaterThan(100);
    });

    test('an independent search of the snapshot finds none of the sentinel strings, in any case, in any file, binary or not', () => {
      const hits = spawnSync('git', ['grep', '-a', '-i', '-l', ...SENTINELS.flatMap((s) => ['-e', s]), `refs/heads/${BRANCH}`], {
        cwd: built?.mirror,
        encoding: 'utf8',
      });
      expect(hits.status, `unmasked text in: ${hits.stdout}`).toBe(1);
      expect(hits.stdout).toBe('');
    });

    test('the snapshot is one parentless commit', () => {
      expect(git(built?.mirror ?? '', ['rev-list', '--count', `refs/heads/${BRANCH}`]).trim()).toBe('1');
      expect(git(built?.mirror ?? '', ['log', '-1', '--format=%P', `refs/heads/${BRANCH}`]).trim()).toBe('');
    });

    test('leaves out every path in exclude.txt and drops nothing else', () => {
      const excludes = rulesLines('exclude.txt');
      expect(excludes.length).toBeGreaterThan(0);
      // The matcher is the one the docs link test uses (tests/unit/docs/doc-links-to-excluded-paths.test.ts), so this
      // comparison with what the real script left out is what keeps that test and the mirror in agreement.
      const expected = Object.keys(built?.sourceTree ?? {}).filter((file) => excludeRuleFor(file, excludes) === undefined).sort();
      expect(Object.keys(built?.mirrorTree ?? {}).sort()).toEqual(expected);
    });

    test('keeps what CI needs: the workflows, the sources, the tests, the scripts, the manifests and the submodule pointer', () => {
      const files = Object.keys(built?.mirrorTree ?? {});
      for (const needed of [
        'package.json',
        'package-lock.json',
        'tsconfig.json',
        'Dockerfile',
        '.gitmodules',
        '.github/workflows/ci.yml',
        '.github/workflows/mirror.yml',
        'scripts/mirror-to-ci-repo.sh',
        'scripts/post-mirror-ci-status.sh',
        'tests/unit/ci/mirror-to-ci-repo-script.test.ts',
        'vitest.unit.config.ts',
      ]) {
        expect(files, needed).toContain(needed);
      }
      expect(files.some((file) => file.startsWith('src/'))).toBe(true);
      expect(files.some((file) => file.startsWith('tests/'))).toBe(true);
      expect(files.some((file) => file.startsWith('charts/'))).toBe(true);
      expect(built?.mirrorTree['examples/knowledgebase/im']).toMatch(/^160000 commit /);
    });

    test('keeps the masked data files parseable: package.json, server.json, schema/openapi.json and charts/Chart.yaml', () => {
      const show = (file: string): string => git(built?.mirror ?? '', ['show', `refs/heads/${BRANCH}:${file}`]);
      for (const file of ['package.json', 'server.json', 'schema/openapi.json']) {
        expect(() => JSON.parse(show(file)), file).not.toThrow();
      }
      expect(() => yaml.load(show('charts/Chart.yaml'))).not.toThrow();
    });

    test('actually masks something: a real file that carried identifying text now carries the replacement', () => {
      const original = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
      const masked = git(built?.mirror ?? '', ['show', `refs/heads/${BRANCH}:package.json`]);
      expect(original.toLowerCase()).toContain(SENTINELS[0]);
      expect(masked).not.toBe(original);
      expect(masked.toLowerCase()).not.toContain(SENTINELS[0]);
    });
  });

  describe('Negative Cases (the rules files themselves)', () => {
    test('the deny list is not empty and names every sentinel', () => {
      const deny = rulesLines('denylist.txt').map((line) => line.toLowerCase());
      for (const sentinel of SENTINELS) expect(deny, sentinel).toContain(sentinel);
    });

    test('every redaction rule is LEFT=>RIGHT, and no RIGHT side contains a deny-listed string (a mask must not re-create the leak)', () => {
      const deny = rulesLines('denylist.txt').map((line) => line.toLowerCase());
      const rules = rulesLines('redactions.txt');
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        expect(rule, rule).toMatch(/^.+=>.+$/);
        const right = rule.slice(rule.indexOf('=>') + 2).toLowerCase();
        for (const word of deny) expect(right, `${rule} -> ${word}`).not.toContain(word);
      }
    });

    test('the rules directory and the real-tree test itself are not published (they hold the strings they hide)', () => {
      const excludes = rulesLines('exclude.txt');
      expect(excludes).toContain('scripts/mirror-rules/');
      expect(Object.keys(built?.mirrorTree ?? {}).some((file) => file.startsWith('scripts/mirror-rules/'))).toBe(false);
    });
  });
});
