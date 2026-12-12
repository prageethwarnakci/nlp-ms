import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const SCRIPT_PATH = resolve(__dirname, '../../../scripts/export-to-gitlab.sh');

const ALLOWLIST_DIRS = [
  'src', 'packages', 'charts', 'scripts', 'prompts', 'shared-prompts', 'schema', 'assets',
  'catalogue', 'migrations',
];
const ALLOWLIST_FILES = [
  'package.json', 'package-lock.json', 'server.json', 'Dockerfile', 'Dockerfile-qdrant',
  'docker-compose-nlp-ms.yaml', 'tsconfig.json', 'eslint.config.js', '.eslintrc.json',
  '.prettierrc.json', '.dockerignore', '.gitignore', '.npmrc', '.nsprc', 'README.md',
];
const GITLAB_CI_SOURCE = join('gitlab', 'gitlab-ci.yml');
const GITLAB_CI_COMMITTED = 'stages: [build]\n# committed pipeline\n';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(dir: string): void {
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
}

function commitAll(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

interface FixtureOptions {
  submodule?: 'full' | 'uninitialized' | 'missing-kb' | 'absent';
  gitlabRemote?: boolean;
  dirty?: boolean;
  extraUnlisted?: boolean;
  ignoredFiles?: boolean;
  // 'missing': never committed. 'edited-uncommitted': committed, then edited on disk with the edit
  // hidden from `git status` (assume-unchanged), so only reading HEAD keeps it out of the export.
  // 'symlink' / 'directory': committed, but not a regular file (CR-005).
  gitlabCi?: 'present' | 'missing' | 'edited-uncommitted' | 'symlink' | 'directory';
  // Another committed file under gitlab/ that the export does not publish (CR-006).
  gitlabExtraFile?: boolean;
  // Files already on the gitlab remote's main before the export runs (path -> content).
  gitlabSeed?: Record<string, string>;
  // Seeded paths committed executable (mode 100755).
  gitlabSeedExecutable?: string[];
  gitlabBare?: string; // set by the fixture: the local bare repo behind the 'gitlab' remote
  cleanupDirs: string[];
}

const FAKE_TOKEN = 'FAKE-TEST-TOKEN-0000-NOT-REAL';

function seedGitlab(bare: string, files: Record<string, string>, executable: string[], cleanupDirs: string[]): void {
  const clone = mkdtempSync(join(tmpdir(), 'export-to-gitlab-seed-'));
  cleanupDirs.push(clone);
  initRepo(clone);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(clone, path, '..'), { recursive: true });
    writeFileSync(join(clone, path), content);
    if (executable.includes(path)) chmodSync(join(clone, path), 0o755);
  }
  commitAll(clone, 'seed gitlab');
  git(clone, ['push', '-q', bare, 'HEAD:refs/heads/main']);
}

function buildSourceFixture(root: string, opts: FixtureOptions): void {
  initRepo(root);

  for (const dir of ALLOWLIST_DIRS) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, '.keep'), 'placeholder\n');
  }
  for (const file of ALLOWLIST_FILES) {
    writeFileSync(join(root, file), `placeholder: ${file}\n`);
  }

  // Exclusions that must never survive even though they sit inside an
  // allowlisted path.
  mkdirSync(join(root, 'assets', 'project-setup'), { recursive: true });
  writeFileSync(join(root, 'assets', 'project-setup', 'FUNDING.yml.hbs'), 'oss template\n');
  mkdirSync(join(root, 'assets', 'images'), { recursive: true });
  writeFileSync(join(root, 'assets', 'images', 'logo.jpeg'), 'logo\n');
  writeFileSync(join(root, 'assets', 'images', 'logo-orig.jpeg'), 'logo-orig\n');
  writeFileSync(join(root, 'assets', 'images', 'keep.png'), 'keep\n');
  writeFileSync(join(root, 'scripts', 'check-codex-reviews.sh'), '#!/bin/bash\necho codex\n');
  writeFileSync(join(root, 'scripts', 'link-agent-reviews.sh'), '#!/bin/bash\necho link\n');
  writeFileSync(join(root, 'scripts', 'deploy-dev-complete.sh'), '#!/bin/bash\necho deploy\n');
  mkdirSync(join(root, 'charts', 'nlp-ms-stack'), { recursive: true });
  writeFileSync(join(root, 'charts', 'nlp-ms-stack', 'LICENSE'), 'chart license\n');
  writeFileSync(join(root, 'charts', 'nlp-ms-stack', 'Chart.yaml'), 'apiVersion: v2\n');

  // Never exported, and not on the allowlist either -- must survive an
  // allowlist edit mistake, which this fixture can't simulate directly, but
  // must at minimum never appear in the current output.
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'tests', 'sample.test.ts'), 'test\n');
  mkdirSync(join(root, 'eval'), { recursive: true });
  writeFileSync(join(root, 'eval', 'sample.json'), '{}\n');

  if (opts.gitlabCi !== 'missing') {
    mkdirSync(join(root, 'gitlab'), { recursive: true });
    if (opts.gitlabCi === 'symlink') {
      symlinkSync('../package.json', join(root, GITLAB_CI_SOURCE));
    } else if (opts.gitlabCi === 'directory') {
      mkdirSync(join(root, GITLAB_CI_SOURCE));
      writeFileSync(join(root, GITLAB_CI_SOURCE, 'inner.yml'), GITLAB_CI_COMMITTED);
    } else {
      writeFileSync(join(root, GITLAB_CI_SOURCE), GITLAB_CI_COMMITTED);
    }
    if (opts.gitlabExtraFile) writeFileSync(join(root, 'gitlab', 'template.yml'), '.t: {}\n');
  }

  if (opts.extraUnlisted !== false) {
    writeFileSync(join(root, 'AGENTS.md'), '# agents\n');
  }

  // Ignored files sitting under an allowlisted path -- `git status
  // --porcelain` reports none of this, so the clean-tree preflight alone
  // must not be what keeps it out of the export (CR-001). Ignored via
  // `.git/info/exclude` rather than a tracked `.gitignore`, so the
  // exported bundle's own (placeholder) .gitignore content can't
  // incidentally re-exclude the leak again during the `--push` step's
  // `git add -A` and mask the very bug this test exists to catch.
  if (opts.ignoredFiles) {
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'node_modules/\ndist/\n', { flag: 'a' });
    mkdirSync(join(root, 'packages', 'thing', 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'packages', 'thing', 'node_modules', '.npmrc'), `//registry.example.invalid/:_authToken=${FAKE_TOKEN}\n`);
    mkdirSync(join(root, 'packages', 'thing', 'dist'), { recursive: true });
    writeFileSync(join(root, 'packages', 'thing', 'dist', 'bundle.js'), 'console.log("built");\n');
  }

  if (opts.submodule !== 'absent') {
    const submoduleSrc = mkdtempSync(join(tmpdir(), 'export-to-gitlab-submodule-'));
    opts.cleanupDirs.push(submoduleSrc);
    initRepo(submoduleSrc);
    mkdirSync(join(submoduleSrc, 'baseline', 'intent', 'nlp-ms'), { recursive: true });
    writeFileSync(join(submoduleSrc, 'baseline', 'intent', 'nlp-ms', 'README.md'), '# nlp-ms docs\n');
    if (opts.submodule !== 'missing-kb') {
      mkdirSync(join(submoduleSrc, 'baseline', 'nlp-kb'), { recursive: true });
      writeFileSync(join(submoduleSrc, 'baseline', 'nlp-kb', 'domain.md'), '# kb\n');
    }
    commitAll(submoduleSrc, 'seed kb');

    git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submoduleSrc, 'examples/knowledgebase/im']);

    if (opts.submodule === 'uninitialized') {
      git(root, ['submodule', 'deinit', '-f', '-q', 'examples/knowledgebase/im']);
    }
  }

  commitAll(root, 'initial commit');

  if (opts.gitlabRemote !== false) {
    const gitlabBare = mkdtempSync(join(tmpdir(), 'export-to-gitlab-remote-'));
    opts.cleanupDirs.push(gitlabBare);
    git(gitlabBare, ['init', '-q', '--bare']);
    git(root, ['remote', 'add', 'gitlab', gitlabBare]);
    opts.gitlabBare = gitlabBare;
    if (opts.gitlabSeed) seedGitlab(gitlabBare, opts.gitlabSeed, opts.gitlabSeedExecutable ?? [], opts.cleanupDirs);
  }

  if (opts.gitlabCi === 'edited-uncommitted') {
    git(root, ['update-index', '--assume-unchanged', GITLAB_CI_SOURCE]);
    writeFileSync(join(root, GITLAB_CI_SOURCE), 'stages: [uncommitted]\n# NOT committed\n');
  }

  if (opts.dirty) {
    writeFileSync(join(root, 'README.md'), 'dirty change\n');
  }
}

function run(cwd: string, args: string[] = []): { stdout: string; stderr: string; status: number } {
  const res = spawnSync('bash', [SCRIPT_PATH, ...args], { cwd, encoding: 'utf8' });
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status ?? -1 };
}

describe('scripts/export-to-gitlab.sh', () => {
  const cleanupDirs: string[] = [];
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup(opts: Omit<FixtureOptions, 'cleanupDirs'> = {}): FixtureOptions {
    root = mkdtempSync(join(tmpdir(), 'export-to-gitlab-src-'));
    const fullOpts: FixtureOptions = { ...opts, cleanupDirs };
    buildSourceFixture(root, fullOpts);
    return fullOpts;
  }

  it('exports allowlisted paths to codebases/nlp-ms/ and the submodule dirs to nlp-kb/ and nlp-ms/', () => {
    setup();

    const result = run(root);

    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export');
    const files = git(root, ['ls-files']); // sanity: git works in fixture
    expect(files).toContain('package.json');

    const codebasesFiles = execFileSync('find', [join(staging, 'codebases', 'nlp-ms'), '-type', 'f'], { encoding: 'utf8' });
    expect(codebasesFiles).toContain('package.json');
    expect(codebasesFiles).toContain(join('src', '.keep'));
    expect(codebasesFiles).toContain('README.md');

    const kbFiles = execFileSync('find', [join(staging, 'nlp-kb'), '-type', 'f'], { encoding: 'utf8' });
    expect(kbFiles).toContain('domain.md');

    const nlpMsFiles = execFileSync('find', [join(staging, 'nlp-ms'), '-type', 'f'], { encoding: 'utf8' });
    expect(nlpMsFiles).toContain('README.md');
  });

  it('excludes assets/project-setup from the export', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export', 'codebases', 'nlp-ms');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain('project-setup');
  });

  it('excludes assets/images/logo.jpeg and logo-orig.jpeg but keeps other images', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export', 'codebases', 'nlp-ms');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain('logo.jpeg');
    expect(listing).not.toContain('logo-orig.jpeg');
    expect(listing).toContain('keep.png');
  });

  it('excludes scripts/check-codex-reviews.sh and scripts/link-agent-reviews.sh but keeps other scripts', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export', 'codebases', 'nlp-ms');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain('check-codex-reviews.sh');
    expect(listing).not.toContain('link-agent-reviews.sh');
    expect(listing).toContain('deploy-dev-complete.sh');
  });

  it('excludes charts/nlp-ms-stack/LICENSE but keeps other chart content', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export', 'codebases', 'nlp-ms');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain(join('charts', 'nlp-ms-stack', 'LICENSE'));
    expect(listing).toContain('Chart.yaml');
  });

  it('never exports tests/ or eval/', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    const staging = join(root, 'tmp', 'gitlab-export');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toMatch(/\/tests(\/|$)/);
    expect(listing).not.toMatch(/\/eval(\/|$)/);
  });

  it('reports an unlisted top-level path instead of silently exporting or dropping it', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AGENTS.md');
    const staging = join(root, 'tmp', 'gitlab-export');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain('AGENTS.md');
  });

  it('fails loudly when the submodule is not initialized', () => {
    setup({ submodule: 'uninitialized' });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/submodule/i);
    expect(result.stdout + result.stderr).toMatch(/git submodule update --init/);
  });

  it('fails loudly when the submodule is missing the nlp-kb content', () => {
    setup({ submodule: 'missing-kb' });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/nlp-kb/i);
  });

  it('fails loudly when the submodule is entirely absent from .gitmodules', () => {
    setup({ submodule: 'absent' });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/submodule/i);
  });

  it('fails loudly on a dirty working tree', () => {
    setup({ dirty: true });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/(clean|dirty|working tree)/i);
  });

  it('fails loudly when the gitlab remote is missing', () => {
    setup({ gitlabRemote: false });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/gitlab.*remote|remote.*gitlab/i);
  });

  it('does not touch the gitlab remote without --push', () => {
    const opts = setup();
    const gitlabBare = opts.gitlabBare as string;

    const result = run(root);
    expect(result.status).toBe(0);

    const refs = spawnSync('git', ['-C', gitlabBare, 'for-each-ref'], { encoding: 'utf8' });
    expect(refs.stdout.trim()).toBe('');
    expect(() => git(gitlabBare, ['rev-parse', '--verify', 'refs/heads/main'])).toThrow();
  });

  it('--push commits and pushes exactly one squashed commit recording the source sha, and excludes the pinned paths', () => {
    const opts = setup();
    const gitlabBare = opts.gitlabBare as string;
    const sourceSha = git(root, ['rev-parse', '--short', 'HEAD']).trim();

    const result = run(root, ['--push']);
    expect(result.status).toBe(0);

    const log = git(gitlabBare, ['log', '--format=%s', 'refs/heads/main']);
    const commits = log.trim().split('\n').filter(Boolean);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toBe(`Export from nlp-ms @ ${sourceSha}`);

    const files = git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']);
    expect(files).toContain('codebases/nlp-ms/package.json');
    expect(files).toContain('nlp-kb/domain.md');
    expect(files).toContain('nlp-ms/README.md');
    expect(files).not.toMatch(/project-setup/);
    expect(files).not.toMatch(/logo(-orig)?\.jpeg/);
    expect(files).not.toContain('scripts/check-codex-reviews.sh');
  });

  it('does not stage ignored files that live under an allowlisted path (CR-001)', () => {
    setup({ ignoredFiles: true });
    const result = run(root);
    expect(result.status).toBe(0);

    const staging = join(root, 'tmp', 'gitlab-export');
    const listing = execFileSync('find', [staging], { encoding: 'utf8' });
    expect(listing).not.toContain('node_modules');
    expect(listing).not.toContain(join('packages', 'thing', 'dist'));

    const grep = spawnSync('grep', ['-rl', FAKE_TOKEN, staging], { encoding: 'utf8' });
    expect(grep.status).not.toBe(0);
    expect(grep.stdout.trim()).toBe('');
  });

  it('does not push ignored files that live under an allowlisted path (CR-001)', () => {
    const opts = setup({ ignoredFiles: true });
    const gitlabBare = opts.gitlabBare as string;

    const result = run(root, ['--push']);
    expect(result.status).toBe(0);

    const files = git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']);
    expect(files).not.toContain('node_modules');
    expect(files).not.toContain(join('packages', 'thing', 'dist', 'bundle.js'));

    const grep = spawnSync('git', ['-C', gitlabBare, 'grep', '-I', '-q', FAKE_TOKEN, 'refs/heads/main'], { encoding: 'utf8' });
    expect(grep.status).not.toBe(0);
  });

  it('places the committed gitlab/gitlab-ci.yml at the export root as .gitlab-ci.yml and reports it', () => {
    setup();
    const result = run(root);
    expect(result.status).toBe(0);

    const staging = join(root, 'tmp', 'gitlab-export');
    expect(readFileSync(join(staging, '.gitlab-ci.yml'), 'utf8')).toBe(GITLAB_CI_COMMITTED);
    expect(existsSync(join(staging, 'gitlab'))).toBe(false);
    expect(existsSync(join(staging, 'codebases', 'nlp-ms', 'gitlab'))).toBe(false);
    expect(result.stdout).toMatch(/\.gitlab-ci\.yml.*gitlab\/gitlab-ci\.yml/);
    // The source directory is exported (to the root), so it is not reported as an unexported path.
    expect(result.stdout).not.toMatch(/^\s+gitlab$/m);
  });

  it('ships .nsprc to codebases/nlp-ms/ so the audit exception policy travels with the pipeline', () => {
    setup();
    expect(run(root).status).toBe(0);
    expect(existsSync(join(root, 'tmp', 'gitlab-export', 'codebases', 'nlp-ms', '.nsprc'))).toBe(true);
  });

  it('--push publishes .gitlab-ci.yml at the gitlab root and not its source path', () => {
    const opts = setup();
    const gitlabBare = opts.gitlabBare as string;

    expect(run(root, ['--push']).status).toBe(0);

    const files = git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n');
    expect(files).toContain('.gitlab-ci.yml');
    expect(files.filter((f) => f.includes('gitlab/gitlab-ci.yml'))).toEqual([]);
    expect(git(gitlabBare, ['show', 'refs/heads/main:.gitlab-ci.yml'])).toBe(GITLAB_CI_COMMITTED);
  });

  it('exports the committed gitlab-ci.yml, never an uncommitted edit of it (HEAD only)', () => {
    const opts = setup({ gitlabCi: 'edited-uncommitted' });
    const gitlabBare = opts.gitlabBare as string;
    // The edit is on disk, and `git status` cannot see it, so the clean-tree preflight does not trip.
    expect(readFileSync(join(root, GITLAB_CI_SOURCE), 'utf8')).toContain('NOT committed');

    expect(run(root, ['--push']).status).toBe(0);

    expect(readFileSync(join(root, 'tmp', 'gitlab-export', '.gitlab-ci.yml'), 'utf8')).toBe(GITLAB_CI_COMMITTED);
    expect(git(gitlabBare, ['show', 'refs/heads/main:.gitlab-ci.yml'])).toBe(GITLAB_CI_COMMITTED);
  });

  it('fails early, before building anything, when gitlab/gitlab-ci.yml is not committed', () => {
    setup({ gitlabCi: 'missing' });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('gitlab/gitlab-ci.yml');
    expect(existsSync(join(root, 'tmp', 'gitlab-export'))).toBe(false);
  });

  it('--push mirrors exactly: every root file it does not own is removed, as before the pipeline was added', () => {
    const opts = setup({
      gitlabSeed: {
        '.gitlab-ci.yml': 'old: pipeline\n',
        'CODEOWNERS': '* @someone\n',
        'README.md': '# hand written\n',
        'docs/extra.md': 'hand written\n',
      },
    });
    const gitlabBare = opts.gitlabBare as string;

    expect(run(root, ['--push']).status).toBe(0);

    expect(git(gitlabBare, ['show', 'refs/heads/main:.gitlab-ci.yml'])).toBe(GITLAB_CI_COMMITTED);
    const files = git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n').filter(Boolean);
    expect(files).not.toContain('CODEOWNERS');
    expect(files).not.toContain('README.md');
    expect(files).not.toContain('docs/extra.md');
    expect(files).toContain('codebases/nlp-ms/package.json');
    // Only the three managed directories and the one root file the export owns remain at the root.
    expect([...new Set(files.map((f) => f.split('/')[0]))].sort()).toEqual(['.gitlab-ci.yml', 'codebases', 'nlp-kb', 'nlp-ms']);
  });

  it('--push removes a file deleted upstream from codebases/nlp-ms/, nlp-kb/ and nlp-ms/ (CR-004)', () => {
    const opts = setup({
      gitlabSeed: {
        'codebases/nlp-ms/stale.txt': 'removed upstream\n',
        'nlp-kb/stale.md': 'removed upstream\n',
        'nlp-ms/stale.md': 'removed upstream\n',
      },
    });
    const gitlabBare = opts.gitlabBare as string;

    expect(run(root, ['--push']).status).toBe(0);

    const files = git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n');
    expect(files).not.toContain('codebases/nlp-ms/stale.txt');
    expect(files).not.toContain('nlp-kb/stale.md');
    expect(files).not.toContain('nlp-ms/stale.md');
    expect(files).toContain('nlp-kb/domain.md');
    expect(files).toContain('nlp-ms/README.md');
  });

  it('--push gives an existing root .gitlab-ci.yml our file mode, not its old one (CR-003)', () => {
    const opts = setup({
      gitlabSeed: { '.gitlab-ci.yml': 'old: pipeline\n' },
      gitlabSeedExecutable: ['.gitlab-ci.yml'],
    });
    const gitlabBare = opts.gitlabBare as string;
    expect(git(gitlabBare, ['ls-tree', 'refs/heads/main', '.gitlab-ci.yml'])).toMatch(/^100755 /);

    expect(run(root, ['--push']).status).toBe(0);

    expect(git(gitlabBare, ['ls-tree', 'refs/heads/main', '.gitlab-ci.yml'])).toMatch(/^100644 blob \S+\t\.gitlab-ci\.yml/);
  });

  it('the preview diff shows a root file that --push will remove, so preview and push agree (CR-002)', () => {
    const opts = setup({ gitlabSeed: { 'README.md': '# hand written\n' } });
    const gitlabBare = opts.gitlabBare as string;
    git(root, ['fetch', '-q', 'gitlab', 'main']); // the fixture's local bare repo, never a real remote

    // The preview diff runs before the push in the same invocation (a second run would see the first's tmp/ as dirty).
    const result = run(root, ['--push']);
    expect(result.status).toBe(0);

    // The diff shows a root file that --push removes as present only on gitlab, and the push does remove it.
    expect(result.stdout).toMatch(/Only in .*: README\.md/);
    expect(git(gitlabBare, ['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n')).not.toContain('README.md');
  });

  it('fails early when gitlab/gitlab-ci.yml is a committed symlink instead of a regular file (CR-005)', () => {
    setup({ gitlabCi: 'symlink' });
    const result = run(root, ['--push']);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/regular file/);
    expect(result.stdout + result.stderr).toContain('gitlab/gitlab-ci.yml');
    expect(existsSync(join(root, 'tmp', 'gitlab-export'))).toBe(false);
  });

  it('fails early when gitlab/gitlab-ci.yml is a committed directory (CR-005)', () => {
    setup({ gitlabCi: 'directory' });
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/regular file/);
    expect(existsSync(join(root, 'tmp', 'gitlab-export'))).toBe(false);
  });

  it('reports any other file under gitlab/ as not exported instead of hiding it (CR-006)', () => {
    setup({ gitlabExtraFile: true });
    const result = run(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\s+gitlab\/template\.yml$/m);
    // The published pipeline file itself is not reported as unexported.
    expect(result.stdout).not.toMatch(/^\s+gitlab\/gitlab-ci\.yml$/m);
    expect(existsSync(join(root, 'tmp', 'gitlab-export', 'template.yml'))).toBe(false);
    expect(readFileSync(join(root, 'tmp', 'gitlab-export', '.gitlab-ci.yml'), 'utf8')).toBe(GITLAB_CI_COMMITTED);
  });

  it('--help prints usage and exits 0 without requiring a git repository', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'export-to-gitlab-help-'));
    try {
      const result = run(scratch, ['--help']);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Usage/);
      expect(result.stdout).toContain('--push');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
