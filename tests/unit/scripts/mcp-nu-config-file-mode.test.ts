/**
 * Unit Test: `main apply mcp` in scripts/mcp.nu (run by `./nlp.nu apply mcp`) writes a configuration that holds the Anthropic
 * API key or the GitHub token at mode 0600 (GitHub issue #576, found while fixing #553: the defect of #527 and #553, in a file
 * they do not cover).
 *
 * With `--enable-taskmaster` the configuration holds the key (`env.ANTHROPIC_API_KEY`) and with `--enable-github` the token
 * (`env.GITHUB_PERSONAL_ACCESS_TOKEN`). It was written with `save -f`, which creates a file with the process umask (mode 644
 * under the usual 022), keeps the mode of a file that is already there, writes through a symlink, and leaves a cut file when
 * the write fails halfway (a probe under a size limit left the first 1024 bytes of it, part of the key included).
 *
 * Now a configuration that holds a key or a token goes through `save-private` (scripts/common.nu): the content is written to
 * a temp file next to the target, created empty and set to mode 0600 before any of it is written, and the temp file is
 * renamed over the target. So the file is always a new regular file of mode 0600 (an existing one is tightened), a write that
 * fails leaves the old file as it was and no temp file, and a symlink at the path is replaced, so the key never reaches the
 * file it pointed to. A configuration that holds neither is written exactly as before: the same bytes, the mode the umask gives.
 * The content is written only after the temp file is 0600: a `chmod` that fails stops the run before any of it is written, which
 * the tests check with a `chmod` shadowed in front of nlp.nu (a nushell `def`) that fails for the temp file. No test covers the
 * one exception, a handle that another user opens in the instant before the chmod (`dotenv-set` has the same window). A run killed
 * before the rename leaves the temp file <path>.tmp-<uuid>: the last group checks that git ignores that name.
 *
 * The real nlp.nu and every script under scripts/ run in nushell (see _helpers/nu-suite.ts) under umask 022, copied byte for
 * byte into a sandbox project root, so the order in which nlp.nu sources the scripts is the real one (mcp.nu calls a helper of
 * common.nu, which must be sourced first). `apply mcp` calls no other tool. `--location` is a `list<string>`, which nu's
 * command line cannot carry (every argument arrives as a string), so the tests of other locations call `main apply mcp` from
 * nushell code appended to nlp.nu. Every key and token is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json); see _helpers/nu-suite.ts.
 */

import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { nlpNuProject, type NuProject } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const REPO_ROOT = path.join(__dirname, '../../..');
/** nlp.nu as it is: the tests that call `main apply mcp` from nushell code append the call to it. */
const NLP_NU = fs.readFileSync(path.join(REPO_ROOT, 'nlp.nu'), 'utf-8');

const ANTHROPIC_KEY = 'fake-anthropic-key-576/aaaa1111';
const GITHUB_TOKEN = 'fake-github-token-576/cccc3333';

/** The server entries `main apply mcp` writes, listed in the order it adds them to the file. */
const SERVERS = {
  memory: (file: string) => ({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: { MEMORY_FILE_PATH: file } }),
  context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
  taskmaster: (key: string) => ({ command: 'npx', args: ['-y', '--package=task-master-ai', 'task-master-ai'], env: { ANTHROPIC_API_KEY: key } }),
  github: (token: string) => ({
    command: 'docker',
    args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: token },
  }),
  playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
  git: { command: 'uvx', args: ['mcp-server-git'] },
  nlpMs: (kubeconfig: string) => ({
    command: 'npx',
    args: ['-y', '--package=@prageethw/nlp-ms@latest', 'nlp-ms-mcp'],
    env: { KUBECONFIG: kubeconfig, NLP_MS_SESSION_DIR: './tmp/sessions' },
  }),
};

/** The file content for these server entries: nu's `to json --indent 2` writes what JSON.stringify writes with two spaces. */
const configOf = (servers: Record<string, unknown>): string => JSON.stringify({ mcpServers: servers }, null, 2);

const WITH_KEY = configOf({ taskmaster: SERVERS.taskmaster(ANTHROPIC_KEY) });
const WITH_TOKEN = configOf({ github: SERVERS.github(GITHUB_TOKEN) });
const WITH_BOTH = configOf({ taskmaster: SERVERS.taskmaster(ANTHROPIC_KEY), github: SERVERS.github(GITHUB_TOKEN) });

/** The command-line flags that put the key (and the token) in the configuration, and the same as the arguments of a call made from nushell code. */
const KEY_FLAGS = ['--enable-taskmaster', 'true', '--anthropic-api-key', ANTHROPIC_KEY];
const BOTH_FLAGS = [...KEY_FLAGS, '--enable-github', 'true', '--github-token', GITHUB_TOKEN];
const KEY_CALL = `--enable-taskmaster true --anthropic-api-key '${ANTHROPIC_KEY}'`;
const BOTH_CALL = `${KEY_CALL} --enable-github true --github-token '${GITHUB_TOKEN}'`;

/** What the project root holds when a run left nothing of its own in it: the entry script and the copied scripts. */
const NOTHING_LEFT = ['nlp.nu', 'scripts'];

const suite = nuSuite('mcp-nu-config-file-mode');

/** `./nlp.nu apply mcp <flags>`, which writes the default location, .mcp.json. `extra` is more of the project; `prelude` goes in front of nlp.nu. */
const applyMcp = (name: string, flags: string[], extra: Partial<NuProject> = {}, env: Record<string, string> = {}, prelude = '') =>
  suite.run(name, nlpNuProject(['apply', 'mcp', ...flags], extra, prelude), env);

/** `main apply mcp <call>`, called from nushell code that is appended to nlp.nu after the statements `before`. */
const applyMcpFromCode = (name: string, before: string, call: string, extra: Partial<NuProject> = {}) =>
  suite.run(name, nlpNuProject([], { entry: `${NLP_NU}\n${before}\nmain apply mcp ${call}\n`, ...extra }));

describe.skipIf(!suite.nu)('scripts/mcp.nu: `apply mcp` writes a configuration that holds a key or token at mode 0600 (GitHub issue #576)', () => {
  test('1. both flags: a new .mcp.json is mode 0600 under umask 022, holds both values in the same content as before, and the run prints neither', () => {
    const run = applyMcp('both', BOTH_FLAGS);
    expect(run.status).toBe(0);
    expect(suite.file('both', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(run.output).not.toContain(ANTHROPIC_KEY);
    expect(run.output).not.toContain(GITHUB_TOKEN);
  });

  test('2. an existing world-readable .mcp.json is tightened to 0600, and its old content is replaced', () => {
    const run = applyMcp('existing', BOTH_FLAGS, { files: { '.mcp.json': '{"mcpServers": {"old": {"command": "old"}}}\n' } });
    expect(run.status).toBe(0);
    expect(suite.file('existing', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
  });

  test.each([
    ['only the Anthropic key', KEY_FLAGS, WITH_KEY],
    ['only the GitHub token', ['--enable-github', 'true', '--github-token', GITHUB_TOKEN], WITH_TOKEN],
  ])('3. %s: the file is mode 0600', (label, flags, content) => {
    const name = `one-secret-${label.replace(/\W+/g, '-')}`;
    expect(applyMcp(name, flags).status).toBe(0);
    expect(suite.file(name, '.mcp.json')).toEqual({ content, mode: '600' });
  });

  test('4. a key and a token read from ANTHROPIC_API_KEY and GITHUB_TOKEN, not given as flags, are written at mode 0600 too', () => {
    const run = applyMcp('from-environment', ['--enable-taskmaster', 'true', '--enable-github', 'true'], {}, { ANTHROPIC_API_KEY: ANTHROPIC_KEY, GITHUB_TOKEN });
    expect(run.status).toBe(0);
    expect(suite.file('from-environment', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
  });

  test('5. --location with two paths: both files are mode 0600 whether they existed or not, and the missing directory is created', () => {
    const run = applyMcpFromCode('two-locations', '', `--location ['first.json', '.cursor/mcp.json'] ${BOTH_CALL}`, { files: { 'first.json': 'old content\n' } });
    expect(run.status).toBe(0);
    expect(suite.file('two-locations', 'first.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(suite.file('two-locations', '.cursor/mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(run.output).not.toContain(ANTHROPIC_KEY);
    expect(run.output).not.toContain(GITHUB_TOKEN);
  });

  test('6. a location under ~ is written in the home directory, at mode 0600 (save expands ~, chmod and mv do not)', () => {
    // HOME of the sandbox is the folder that holds the project root, so ../ from the project root is where ~ points.
    const run = applyMcpFromCode('tilde', '', `--location ['~/home-mcp.json'] ${KEY_CALL}`);
    expect(run.status).toBe(0);
    expect(suite.file('tilde', '../home-mcp.json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(suite.names('tilde')).toEqual(NOTHING_LEFT);
  });

  test('7. the temp file is mode 0600 and still empty when chmod runs, so no part of a secret is ever written to it at a looser mode', () => {
    // `chmod` shadowed in front of nlp.nu: it logs the file, the mode and the file's size at the moment of the call, then runs the real one.
    const chmodLog = 'def chmod [mode: string, file: string] { $"($file) ($mode) (open --raw $file | into binary | bytes length)\\n" | save --append chmod.log; ^chmod $mode $file }\n';
    const run = applyMcp('chmod-before-write', BOTH_FLAGS, { readBack: 'chmod.log' }, {}, chmodLog);
    expect(run.status).toBe(0);
    expect(run.written).toMatch(/^.+\/\.mcp\.json\.tmp-[0-9a-f-]+ 600 0\n$/);
    expect(suite.file('chmod-before-write', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
  });

  test('8. a symlink at the location is replaced by a regular file of mode 0600: the key never reaches the file the link pointed to', () => {
    const run = applyMcpFromCode('symlink', '^ln -s target.json .mcp.json', KEY_CALL, { files: { 'target.json': 'content of the user\n' } });
    expect(run.status).toBe(0);
    expect(suite.file('symlink', 'target.json')).toEqual({ content: 'content of the user\n', mode: '644' });
    expect(suite.file('symlink', '.mcp.json')).toEqual({ content: WITH_KEY, mode: '600' });
  });

  test('9. the mode does not depend on the umask: 0600 under umask 002 too, and no temp file is left', () => {
    const run = applyMcp('umask-002', BOTH_FLAGS, { umask: '002' });
    expect(run.status).toBe(0);
    expect(suite.file('umask-002', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(suite.names('umask-002')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
  });

  test('10. an existing read-only (0444) .mcp.json is replaced by a regular file of mode 0600 with the new content, and the run succeeds', () => {
    // `files` writes every file at 0644, so nushell code that runs first makes this one, and prints that it is read-only.
    const before = `'old content' | save .mcp.json\n^chmod 444 .mcp.json\nprint $"read-only before: (ls --long .mcp.json | get 0.readonly)"`;
    const run = applyMcpFromCode('read-only', before, KEY_CALL);
    expect(suite.file('read-only', '.mcp.json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(run.status).toBe(0);
    expect(run.output).toContain('read-only before: true'); // the file really was 0444 when `apply mcp` ran
    expect(suite.names('read-only')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: a configuration that holds no key or token is written as it was (GitHub issue #576)', () => {
  test('1. no flag: the same content and the mode the umask gives (644 under 022)', () => {
    const run = applyMcp('no-flags', []);
    expect(run.status).toBe(0);
    expect(suite.file('no-flags', '.mcp.json')).toEqual({ content: configOf({}), mode: '644' });
  });

  test('2. the servers that carry no secret: the same content and mode 644, and an existing 644 file is rewritten in place', () => {
    const flags = ['--enable-memory', 'true', '--memory-file-path', '/custom/memory.json', '--enable-context7', 'true', '--enable-playwright', 'true', '--enable-git', 'true'];
    const expected = configOf({ memory: SERVERS.memory('/custom/memory.json'), context7: SERVERS.context7, playwright: SERVERS.playwright, git: SERVERS.git });
    const run = applyMcp('plain-servers', flags, { files: { '.mcp.json': 'old content\n' } });
    expect(run.status).toBe(0);
    expect(suite.file('plain-servers', '.mcp.json')).toEqual({ content: expected, mode: '644' });
    expect(suite.names('plain-servers')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
  });

  test('3. nlp-ms needs a key to be enabled but the file does not hold it, so the file is as before: mode 644, no key', () => {
    const run = applyMcp('nlp-ms', ['--enable-nlp-ms', 'true', '--anthropic-api-key', ANTHROPIC_KEY, '--kubeconfig', '/home/user/kubeconfig.yaml']);
    expect(run.status).toBe(0);
    const file = suite.file('nlp-ms', '.mcp.json');
    expect(file).toEqual({ content: configOf({ 'nlp-ms': SERVERS.nlpMs('/home/user/kubeconfig.yaml') }), mode: '644' });
    expect(file?.content).not.toContain(ANTHROPIC_KEY);
  });

  test.each([
    ['taskmaster', ['--enable-taskmaster', 'true']],
    ['github', ['--enable-github', 'true']],
  ])('4. %s enabled with no key or token: its entry is left out, as before, so the file holds none and its mode is the umask\'s', (label, flags) => {
    const name = `no-secret-${label}`;
    expect(applyMcp(name, flags).status).toBe(0);
    expect(suite.file(name, '.mcp.json')).toEqual({ content: configOf({}), mode: '644' });
  });

  test('5. the mode still follows the umask: 664 under umask 002 (a file with a key is 600 under it, see the first group)', () => {
    expect(applyMcp('umask-002-plain', ['--enable-git', 'true'], { umask: '002' }).status).toBe(0);
    expect(suite.file('umask-002-plain', '.mcp.json')).toEqual({ content: configOf({ git: SERVERS.git }), mode: '664' });
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: a run that fails leaves no file holding a key (GitHub issue #576)', () => {
  // More than one block of configuration (512 or 1024 bytes, see NuProject.fileSizeLimit), so `ulimit -f 1` cuts the write.
  const LONG_KEY = `${ANTHROPIC_KEY}-${'x'.repeat(3000)}`;
  const cutRun = (name: string, files?: Record<string, string>) => applyMcp(name, ['--enable-taskmaster', 'true', '--anthropic-api-key', LONG_KEY], { fileSizeLimit: 1, files });

  test('1. a write cut by the size limit fails with its own error and leaves neither .mcp.json nor a temp file', () => {
    const run = cutRun('cut-new');
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('File too large');
    expect(suite.names('cut-new')).toEqual(NOTHING_LEFT);
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });

  test('2. the same with an existing .mcp.json: it is exactly as it was, at the mode it had, and no temp file is left', () => {
    const existing = '{"mcpServers": {"old": {"command": "keep-me"}}}\n';
    const run = cutRun('cut-existing', { '.mcp.json': existing });
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('File too large');
    expect(suite.file('cut-existing', '.mcp.json')).toEqual({ content: existing, mode: '644' });
    expect(suite.names('cut-existing')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });

  test('3. a directory as the location is refused: the run fails and does not move the configuration into the directory', () => {
    const run = applyMcpFromCode('is-a-directory', 'mkdir cfgdir', `--location ['cfgdir'] ${KEY_CALL}`);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/is a directory/i);
    expect(suite.names('is-a-directory')).toEqual(['cfgdir', ...NOTHING_LEFT]);
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });

  // `chmod` shadowed in front of nlp.nu, the way failChmodOf does in crossplane-nu-credential-file-lifecycle.test.ts: it fails for the
  // temp file `save-private` makes (<path>/.mcp.json.tmp-<uuid>) and is the real one for every other file.
  const FAIL_CHMOD_OF_TEMP = `def chmod [mode: string, file: string] { if ($file | str contains '.mcp.json.tmp-') { error make { msg: 'simulated chmod failure' } } else { ^chmod $mode $file } }\n`;
  const chmodFails = (name: string, files?: Record<string, string>) => applyMcp(name, BOTH_FLAGS, { files }, {}, FAIL_CHMOD_OF_TEMP);

  test('4. when chmod fails for the temp file, the run stops before the key and the token are written: no .mcp.json, no temp file, the failure is reported, no value is printed', () => {
    const run = chmodFails('chmod-fails-new');
    // The files come first: if the failure were swallowed, the key and the token would be in a .mcp.json of mode 644.
    expect(suite.file('chmod-fails-new', '.mcp.json')).toBeUndefined();
    expect(suite.names('chmod-fails-new')).toEqual(NOTHING_LEFT);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('simulated chmod failure');
    expect(run.output).not.toContain(ANTHROPIC_KEY);
    expect(run.output).not.toContain(GITHUB_TOKEN);
  });

  test('5. when chmod fails and a .mcp.json exists: it keeps its content and its mode 644, and no temp file is left', () => {
    const existing = '{"mcpServers": {"old": {"command": "keep-me"}}}\n';
    const run = chmodFails('chmod-fails-existing', { '.mcp.json': existing });
    expect(suite.file('chmod-fails-existing', '.mcp.json')).toEqual({ content: existing, mode: '644' });
    expect(suite.names('chmod-fails-existing')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('simulated chmod failure');
    expect(run.output).not.toContain(ANTHROPIC_KEY);
    expect(run.output).not.toContain(GITHUB_TOKEN);
  });

  test('6. a symlink to a directory as the location is refused too: the run fails, and no temp file is left next to the link', () => {
    const run = applyMcpFromCode('is-a-directory-link', 'mkdir realdir\n^ln -s realdir cfglink', `--location ['cfglink'] ${KEY_CALL}`);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/is a directory/i);
    expect(suite.names('is-a-directory-link')).toEqual(['cfglink', 'nlp.nu', 'realdir', 'scripts']);
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });
});

/** Whether git ignores `file`, a path in the repository (it need not exist). A developer's own global excludes file must not decide it. */
const gitIgnores = (file: string): boolean =>
  spawnSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--quiet', '--no-index', file], { cwd: REPO_ROOT }).status === 0;

describe('.gitignore: the temp file save-private leaves when a run is killed is not committed by `git add -A` (GitHub issue #576)', () => {
  // `save-private` makes <path>.tmp-<uuid> next to the file it writes. A run killed before the rename leaves it: mode 0600, but it holds the key.
  // The locations are the default one and the ones scripts/mcp.nu lists for --location (.vscode/ is ignored as a whole already).
  test.each(['.mcp.json.tmp-0123', 'mcp.json.tmp-0123', '.cursor/mcp.json.tmp-0123', '.roo/mcp.json.tmp-0123'])(
    '1. %s, the temp file of a configuration file, is ignored',
    (file) => {
      expect(gitIgnores(file)).toBe(true);
    }
  );

  test.each(['.mcp.json', '.mcp-kubernetes.json', '.mcp-test.json', 'mcp.json', '.cursor/mcp.json'])('2. %s, a configuration file itself, is not ignored: only the temp name is', (file) => {
    expect(gitIgnores(file)).toBe(false);
  });
});
