/**
 * Unit Test: `main apply mcp` in scripts/mcp.nu (run by `./nlp.nu apply mcp`) does not write the Anthropic API key or the
 * GitHub token into a file that git tracks (GitHub issue #599, the other half of #576).
 *
 * The default `--location` is `.mcp.json`, which this repository tracks, so a default run with `--enable-taskmaster` or
 * `--enable-github` put a live key into a tracked file, and the next `git add -A` or `git commit -a` committed it. Mode 0600
 * (#576) does not stop that: git stores only the executable bit.
 *
 * Now such a run fails before anything is written when a location it names is tracked by git, or when it lies in a repository
 * and git cannot say whether it is (git missing, "dubious ownership"). `--allow-tracked-file true` writes it anyway. A location
 * that git neither tracks nor ignores is written, with a warning that `git add -A` would commit it. A configuration that holds
 * no key and no token is written as before, to a tracked file too.
 *
 * The real nlp.nu and every script under scripts/ run in nushell (see _helpers/nu-suite.ts). A case makes the sandbox project
 * root a git repository of its own with statements put in front of nlp.nu, which run before the command does. The stub `git`
 * passes every call to the real one, unless STUB_GIT_FAIL is set (then `ls-files` fails as git does for a repository that
 * another user owns) or STUB_GIT_FAIL_IGNORE is (then `check-ignore` fails). Every key and token is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json); see _helpers/nu-suite.ts.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { nlpNuProject, type NuProject } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const REPO_ROOT = path.join(__dirname, '../../..');
/** nlp.nu as it is: the tests that call `main apply mcp` from nushell code append the call to it. */
const NLP_NU = fs.readFileSync(path.join(REPO_ROOT, 'nlp.nu'), 'utf-8');

const ANTHROPIC_KEY = 'fake-anthropic-key-599/aaaa1111';
const GITHUB_TOKEN = 'fake-github-token-599/cccc3333';
const KEY_FLAGS = ['--enable-taskmaster', 'true', '--anthropic-api-key', ANTHROPIC_KEY];
const TOKEN_FLAGS = ['--enable-github', 'true', '--github-token', GITHUB_TOKEN];
const ALLOW = ['--allow-tracked-file', 'true'];

/** What a tracked configuration file holds before the run: no key, as the one this repository tracks. */
const OLD = '{"mcpServers": {"old": {"command": "old"}}}\n';

const GIT_STUB = `#!/bin/sh
if [ -n "$STUB_GIT_FAIL" ]; then
  case " $* " in *" ls-files "*) echo "fatal: detected dubious ownership in repository at '/sandbox'" >&2; exit 128 ;; esac
fi
if [ -n "$STUB_GIT_FAIL_IGNORE" ]; then
  case " $* " in *" check-ignore "*) echo "fatal: made-up check-ignore failure" >&2; exit 128 ;; esac
fi
PATH=/usr/bin:/bin exec git "$@"
`;

const suite = nuSuite('mcp-nu-tracked-target', { git: GIT_STUB });

/** A folder that no git repository holds: the sandboxes are inside this checkout, so they cannot stand for that. */
let outside = '';
beforeAll(() => {
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-nu-599-'));
});
afterAll(() => {
  if (outside) fs.rmSync(outside, { recursive: true, force: true });
});

/** The statements that make the project root a git repository that tracks `tracked`, after the statements `before`. */
const repository = (tracked: string[] = ['.mcp.json'], before = ''): string =>
  `^git init --quiet\n${before}${tracked.length ? `^git add --force -- ${tracked.map((file) => `'${file}'`).join(' ')}\n` : ''}`;

/** `./nlp.nu apply mcp <flags>` in a project root that `prelude` set up. */
const applyMcp = (name: string, prelude: string, flags: string[], extra: Partial<NuProject> = {}, env: Record<string, string> = {}) =>
  suite.run(name, nlpNuProject(['apply', 'mcp', ...flags], extra, prelude), env);

const TRACKED = { files: { '.mcp.json': OLD } };

/** The variables that change how git reads the paths it is given: a shell or a tool can leave one of them set. */
const PATHSPEC_VARIABLES = ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];

/** `text` without the line wrapping of nushell's error renderer. */
const flat = (text: string): string => text.replace(/[\s|]+/g, '');

/**
 * What a refusal says, and that it names no part of a key or token. `reason` carries the location, which only the rendered message
 * has: nushell also prints the lines of the script around the `error make`.
 */
const expectRefused = (run: { status: number | null; output: string }, reason: string): void => {
  expect(run.status).not.toBe(0);
  expect(flat(run.output)).toContain(flat(reason));
  expect(flat(run.output)).toContain(flat('Nothing was written'));
  expect(flat(run.output)).toContain(flat('--allow-tracked-file true'));
  expect(flat(run.output)).toContain(flat('--location .mcp.local.json'));
  for (const secret of [ANTHROPIC_KEY, GITHUB_TOKEN]) expect(flat(run.output)).not.toContain(secret.slice(0, 20));
};

/** The mode and content of a file written with the key or token. */
const expectKeyed = (file: { content: string; mode: string } | undefined, secret = ANTHROPIC_KEY): void => {
  expect(file?.mode).toBe('600');
  expect(file?.content).toContain(secret);
};

describe.skipIf(!suite.nu)('scripts/mcp.nu: a configuration with a key or token is not written into a file git tracks (GitHub issue #599)', () => {
  test.each([
    ['the Anthropic key', 'key', KEY_FLAGS],
    ['the GitHub token', 'token', TOKEN_FLAGS],
  ])('1. %s and the default location, a tracked .mcp.json: the run fails and the file is as it was', (_label, id, flags) => {
    const name = `default-${id}`;
    const run = applyMcp(name, repository(), flags, TRACKED);
    expectRefused(run, '.mcp.json: git tracks it');
    expect(suite.file(name, '.mcp.json')).toEqual({ content: OLD, mode: '644' });
    expect(suite.names(name)).toEqual(['.git', '.mcp.json', 'nlp.nu', 'scripts']);
  });

  test('2. a tracked file that was deleted with its folder is still tracked: the run fails and creates neither', () => {
    const setup = `mkdir .cursor\n'{}' | save .cursor/mcp.json\n`;
    const run = applyMcp('deleted', `${repository(['.cursor/mcp.json'], setup)}rm --recursive .cursor\n`, ['--location', '.cursor/mcp.json', ...KEY_FLAGS]);
    expectRefused(run, '.cursor/mcp.json: git tracks it');
    expect(suite.names('deleted')).toEqual(['.git', 'nlp.nu', 'scripts']);
  });

  test('3. several locations of which one is tracked: nothing is written, not to the others either, and no folder is created', () => {
    const run = applyMcp('one-of-two', repository(), ['--location', 'fresh/mcp.json,.mcp.json', ...KEY_FLAGS], TRACKED);
    expectRefused(run, '.mcp.json: git tracks it');
    expect(flat(run.output)).not.toContain('fresh/mcp.json:');
    expect(suite.file('one-of-two', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
    expect(suite.names('one-of-two')).toEqual(['.git', '.mcp.json', 'nlp.nu', 'scripts']);
  });

  test('4. GIT_DIR in the environment, as a git hook sets it, does not hide a tracked file in a sub folder', () => {
    const setup = `mkdir sub\n'{}' | save sub/mcp.json\n`;
    const prelude = `${repository(['sub/mcp.json'], setup)}$env.GIT_DIR = ($env.PWD | path join '.git')\n`;
    const run = applyMcp('git-dir', prelude, ['--location', 'sub/mcp.json', ...KEY_FLAGS]);
    expectRefused(run, 'sub/mcp.json: git tracks it');
    expect(suite.file('git-dir', 'sub/mcp.json')?.content).toBe('{}');
  });

  test('5. a link from a folder outside every repository to a folder of one: the tracked file behind it is refused', () => {
    const setup = `mkdir sub\n'{}' | save sub/mcp.json\n`;
    const link = path.join(outside, 'link-to-sub');
    const prelude = `${repository(['sub/mcp.json'], setup)}^ln -s ($env.PWD | path join 'sub') '${link}'\n`;
    const run = applyMcp('link-folder', prelude, ['--location', `${link}/mcp.json`, ...KEY_FLAGS]);
    expectRefused(run, `${link}/mcp.json: git tracks it`);
    expect(suite.file('link-folder', 'sub/mcp.json')?.content).toBe('{}');
  });

  test('6. a tracked symlink at the location (save-private would replace it with a file) is refused and left a link', () => {
    const prelude = `^ln -s elsewhere.json .mcp.json\n${repository(['.mcp.json'])}`;
    const run = applyMcp('tracked-link', prelude, KEY_FLAGS, { files: { 'elsewhere.json': OLD } });
    expectRefused(run, '.mcp.json: git tracks it');
    expect(suite.file('tracked-link', 'elsewhere.json')).toEqual({ content: OLD, mode: '644' });
    expect(suite.names('tracked-link')).toEqual(['.git', '.mcp.json', 'elsewhere.json', 'nlp.nu', 'scripts']);
  });

  test('7. a path under ~ is checked where it points', () => {
    // HOME of the sandbox is the folder that holds the project root, which is called "project".
    const run = applyMcp('tilde', repository(), ['--location', '~/project/.mcp.json', ...KEY_FLAGS], TRACKED);
    expectRefused(run, '~/project/.mcp.json: git tracks it');
    expect(suite.file('tilde', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('8. a call from nushell code with a list is refused the same way', () => {
    const call = `main apply mcp --location ['.mcp.json'] --enable-taskmaster true --anthropic-api-key '${ANTHROPIC_KEY}'`;
    const run = suite.run('from-code', nlpNuProject([], { entry: `${repository()}${NLP_NU}\n${call}\n`, ...TRACKED }));
    expectRefused(run, '.mcp.json: git tracks it');
    expect(suite.file('from-code', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('9. git cannot say whether the file is tracked (another user owns the repository): the run fails and says why', () => {
    const run = applyMcp('dubious', repository(), KEY_FLAGS, TRACKED, { STUB_GIT_FAIL: '1' });
    expectRefused(run, ".mcp.json: git cannot say whether it tracks it (fatal: detected dubious ownership in repository at '/sandbox')");
    expect(suite.file('dubious', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('10. git cannot be run at all, in a repository: the run fails', () => {
    const run = applyMcp('no-git', `${repository()}$env.PATH = []\n`, KEY_FLAGS, TRACKED);
    expectRefused(run, '.mcp.json: git cannot say whether it tracks it (git could not be run');
    expect(suite.file('no-git', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  // Git is not asked whether it ignores case: its configuration can say otherwise from the environment, and then .MCP.json would
  // replace the tracked .mcp.json on macOS. So a name that differs from a tracked one only in case counts as tracked everywhere.
  test.each([
    ['core.ignorecase true, the default on macOS', 'true', {}],
    ['core.ignorecase false', 'false', {}],
    ['GIT_CONFIG_COUNT overriding core.ignorecase', 'true', { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.ignorecase', GIT_CONFIG_VALUE_0: 'false' }],
    ['GIT_CONFIG_PARAMETERS overriding core.ignorecase, as git -c does', 'true', { GIT_CONFIG_PARAMETERS: "'core.ignorecase=false'" }],
  ])('11. %s: .MCP.json is taken for the tracked .mcp.json', (label, ignoreCase, env) => {
    const name = `ignorecase-${label.replace(/\W+/g, '-')}`;
    const run = applyMcp(name, `${repository()}^git config core.ignorecase ${ignoreCase}\n`, ['--location', '.MCP.json', ...KEY_FLAGS], TRACKED, env);
    expectRefused(run, '.MCP.json: git tracks it');
    expect(suite.file(name, '.mcp.json')).toEqual({ content: OLD, mode: '644' });
    expect(suite.names(name)).toEqual(['.git', '.mcp.json', 'nlp.nu', 'scripts']);
  });

  test.each(PATHSPEC_VARIABLES)('12. %s in the environment does not hide the tracked file', (variable) => {
    const name = `pathspec-${variable.toLowerCase()}`;
    const run = applyMcp(name, repository(), KEY_FLAGS, TRACKED, { [variable]: '1' });
    expectRefused(run, '.mcp.json: git tracks it');
    expect(suite.file(name, '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('13. GIT_INDEX_FILE naming another index, as git commit does for its hooks, does not hide the tracked file', () => {
    const prelude = `${repository()}$env.GIT_INDEX_FILE = ($env.PWD | path join 'other-index')\n`;
    const run = applyMcp('index-file', prelude, KEY_FLAGS, TRACKED);
    expectRefused(run, '.mcp.json: git tracks it');
    expect(suite.file('index-file', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('14. git cannot say whether an untracked file is ignored: the run fails', () => {
    const run = applyMcp('ignore-fails', repository(), ['--location', 'mcp.json', ...KEY_FLAGS], TRACKED, { STUB_GIT_FAIL_IGNORE: '1' });
    expectRefused(run, 'mcp.json: git cannot say whether it tracks it (fatal: made-up check-ignore failure)');
    expect(suite.file('ignore-fails', 'mcp.json')).toBeUndefined();
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: what is still written, and when a warning is printed (GitHub issue #599)', () => {
  test('1. a configuration without a key or token is written to a tracked file as before, with no warning', () => {
    const run = applyMcp('keyless', repository(), ['--enable-git', 'true'], TRACKED);
    expect(run.status).toBe(0);
    expect(suite.file('keyless', '.mcp.json')?.content).toContain('mcp-server-git');
    expect(suite.file('keyless', '.mcp.json')?.mode).toBe('644');
    expect(run.output).not.toContain('Warning');
  });

  test('2. --enable-taskmaster and --enable-github with no key and no token to write: the tracked file is written', () => {
    const run = applyMcp('no-values', repository(), ['--enable-taskmaster', 'true', '--enable-github', 'true'], TRACKED);
    expect(run.status).toBe(0);
    expect(suite.file('no-values', '.mcp.json')?.content).toBe(JSON.stringify({ mcpServers: {} }, null, 2));
  });

  test('3. --allow-tracked-file true: the key is written into the tracked file at mode 0600, with a warning not to commit it', () => {
    const run = applyMcp('allowed', repository(), [...KEY_FLAGS, ...ALLOW], TRACKED);
    expect(run.status).toBe(0);
    expectKeyed(suite.file('allowed', '.mcp.json'));
    expect(run.output).toContain('Warning: .mcp.json holds a key or token and git tracks it');
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });

  test('4. --allow-tracked-file true also writes when git cannot say', () => {
    const run = applyMcp('allowed-dubious', repository(), [...KEY_FLAGS, ...ALLOW], TRACKED, { STUB_GIT_FAIL: '1' });
    expect(run.status).toBe(0);
    expectKeyed(suite.file('allowed-dubious', '.mcp.json'));
    expect(run.output).toContain('Warning: .mcp.json holds a key or token');
  });

  test('5. a file git ignores: written at mode 0600, with no warning', () => {
    const run = applyMcp('ignored', repository(), ['--location', '.mcp.local.json', ...KEY_FLAGS], {
      files: { '.mcp.json': OLD, '.gitignore': '.mcp.local.json\n' },
    });
    expect(run.status).toBe(0);
    expectKeyed(suite.file('ignored', '.mcp.local.json'));
    expect(run.output).not.toContain('Warning');
    expect(suite.file('ignored', '.mcp.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('6. a file git neither tracks nor ignores: written, with a warning that `git add -A` would commit it', () => {
    const run = applyMcp('committable', repository(), ['--location', 'mcp.json', ...TOKEN_FLAGS], TRACKED);
    expect(run.status).toBe(0);
    expectKeyed(suite.file('committable', 'mcp.json'), GITHUB_TOKEN);
    expect(run.output).toContain('Warning: mcp.json holds a key or token and git does not ignore it');
    expect(run.output).toContain('git add -A');
    expect(run.output).not.toContain(GITHUB_TOKEN);
  });

  test('7. a name with [ ] is that name, not a pattern: the tracked a.json does not stand for ./[a].json', () => {
    const run = applyMcp('brackets', repository(['a.json']), ['--location', './[a].json', ...KEY_FLAGS], { files: { 'a.json': OLD } });
    expect(run.status).toBe(0);
    expectKeyed(suite.file('brackets', '[a].json'));
    expect(suite.file('brackets', 'a.json')).toEqual({ content: OLD, mode: '644' });
  });

  test('8. outside every git repository: written with no warning, and git is not asked', () => {
    const target = path.join(outside, 'plain', 'mcp.json');
    const run = applyMcp('no-repository', '', ['--location', target, ...KEY_FLAGS], {}, { STUB_GIT_FAIL: '1' });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(target, 'utf-8')).toContain(ANTHROPIC_KEY);
    expect((fs.statSync(target).mode & 0o777).toString(8)).toBe('600');
    expect(run.output).not.toContain('Warning');
  });

  test('9. a folder as the location, even one with a tracked file in it, is refused as a folder, as before', () => {
    const setup = `mkdir sub\n'{}' | save sub/mcp.json\n`;
    const run = applyMcp('folder', repository(['sub/mcp.json'], setup), ['--location', 'sub', ...KEY_FLAGS]);
    expect(run.status).not.toBe(0);
    expect(flat(run.output)).toContain(flat('is a directory, not a file'));
  });

  test.each(PATHSPEC_VARIABLES)('10. %s in the environment: an ignored file is still written with no warning', (variable) => {
    const name = `ignored-${variable.toLowerCase()}`;
    const run = applyMcp(
      name,
      repository(),
      ['--location', '.mcp.local.json', ...KEY_FLAGS],
      { files: { '.mcp.json': OLD, '.gitignore': '.mcp.local.json\n' } },
      { [variable]: '1' }
    );
    expect(run.status).toBe(0);
    expectKeyed(suite.file(name, '.mcp.local.json'));
    expect(run.output).not.toContain('Warning');
  });
});

/** The header of `apply mcp` in scripts/mcp.nu (the comment block above the command), as one line of text. */
const MCP_NU_LINES = fs.readFileSync(path.join(REPO_ROOT, 'scripts/mcp.nu'), 'utf-8').split('\n');
const HEADER = MCP_NU_LINES.slice(MCP_NU_LINES.findIndex((line) => line === '# Creates the MCP servers configuration file.'), MCP_NU_LINES.findIndex((line) => line.startsWith('def --env "main apply mcp"')))
  .filter((line) => line.startsWith('#'))
  .map((line) => line.replace(/^#\s?/, ''))
  .join(' ')
  .replace(/\s+/g, ' ');

describe.skipIf(!suite.nu)('scripts/mcp.nu: a repository whose git directory is elsewhere is not seen, and the header says so (GitHub issue #706)', () => {
  /** git as a user of a dotfiles repository runs it: the git directory and the work tree are given, nothing is discovered. */
  const dotfiles = (bare: string, tree: string, ...args: string[]) =>
    spawnSync('git', [`--git-dir=${bare}`, `--work-tree=${tree}`, ...args], { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '' } });

  test.each([
    ['a', 'no variable set', false],
    ['b', 'GIT_DIR and GIT_WORK_TREE set, as a shell or alias can leave them', true],
  ])('1. a file tracked by a bare repository with a separate work tree is written with no refusal and no warning (%s: %s)', (id, _label, setVariables) => {
    const bare = path.join(outside, `dotfiles-${id}.git`);
    const tree = path.join(outside, `home-${id}`);
    const target = path.join(tree, 'mcp.json');
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(target, OLD);
    expect(spawnSync('git', ['init', '--quiet', '--bare', bare]).status).toBe(0);
    expect(dotfiles(bare, tree, 'add', 'mcp.json').status).toBe(0);
    expect(dotfiles(bare, tree, 'ls-files').stdout.trim()).toBe('mcp.json'); // git does track it, for a user who gives it the directories
    const run = applyMcp(`dotfiles-${id}`, '', ['--location', target, ...KEY_FLAGS], {}, setVariables ? { GIT_DIR: bare, GIT_WORK_TREE: tree } : {});
    expect(run.status).toBe(0);
    expect(fs.readFileSync(target, 'utf-8')).toContain(ANTHROPIC_KEY);
    expect(run.output).not.toContain('Warning');
    expect(run.output).not.toContain('Nothing was written');
  });

  // The same file in a repository with a .git in its folder is refused: group 1 of the first describe (and its case 4, with GIT_DIR set).

  test('2. the header says what is not seen, what to do, and why GIT_DIR and GIT_WORK_TREE are not read', () => {
    expect(HEADER).toMatch(/a \.git in the target's folder or above it/);
    expect(HEADER).toMatch(/bare repository with a separate work tree/);
    expect(HEADER).toMatch(/whatever GIT_DIR and GIT_WORK_TREE say/);
    expect(HEADER).toMatch(/no refusal and no warning/);
    expect(HEADER).toMatch(/--location at a file outside it/);
    expect(HEADER).toMatch(/a git hook sets them for another repository/);
  });
});

/** Whether git ignores `file`, a path in the repository (it need not exist). A developer's own global excludes file must not decide it. */
const gitIgnores = (file: string): boolean =>
  spawnSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--quiet', '--no-index', file], { cwd: REPO_ROOT }).status === 0;

describe('.gitignore: the file the refusal suggests is not committed by `git add -A` (GitHub issue #599)', () => {
  test.each(['.mcp.local.json', '.mcp.local.json.tmp-0123'])('1. %s is ignored', (file) => {
    expect(gitIgnores(file)).toBe(true);
  });
});
