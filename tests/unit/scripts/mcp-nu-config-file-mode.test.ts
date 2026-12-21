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
 * a temp file next to the target, created empty and already mode 0600 (the helper sets the umask to rwx------ for the one `save`
 * that creates it, GitHub issue #604) before any of it is written, and the temp file is renamed over the target. So the file is
 * always a new regular file of mode 0600 (an existing one is tightened), a write that fails leaves the old file as it was and no
 * temp file, and a symlink at the path is replaced, so the key never reaches the file it pointed to. A configuration that holds
 * neither is written exactly as before: the same bytes, the mode the umask gives.
 * The content is written only after the temp file is 0600: a `chmod` that fails stops the run before any of it is written, which
 * the tests check with a stub `chmod` (CHMOD_STUB), a real external command that exits 1 for the temp file, as chmod does when it
 * is refused. The same stub saves, at the moment of each call, where the file is, how big it is and its own mode. That pins that
 * the temp file is made next to its target (so the rename is atomic and stays on one filesystem), is still empty when it is set to
 * 0600, and (test 7, under umask 022 and under 000) is already rw------- by then: a file made at the umask's mode (644 or 666) and
 * made private only by that chmod is open to other users for the moment between the two, and a handle that one of them opens in it
 * stays valid. That the caller's umask is back after the call is tested in common-nu-private-file-umask.test.ts. A run killed
 * before the rename leaves the temp file <path>.tmp-<uuid>: the last group checks that git ignores that name.
 *
 * GitHub issue #605 (findings CR-002 to CR-004 of the review of PR #601) hardened what these tests can catch: the temp file's place
 * is pinned for every location; every check that a run printed no key or token compares against the output with the line wrapping
 * of nushell's error renderer removed (a value can be split across lines there), and looks for any part of the value, not only its
 * start; and the last-but-one group takes its cases from the `--enable-*` flags of scripts/mcp.nu, so a server entry that carries
 * the key or the token without `holds_secret` set (scripts/mcp.nu) fails a test, whatever expectation was edited with it.
 *
 * The real nlp.nu and every script under scripts/ run in nushell (see _helpers/nu-suite.ts) under umask 022 (002 or 000 where a
 * test says so), copied byte for byte into a sandbox project root, so the order in which nlp.nu sources the scripts is the real
 * one (mcp.nu calls a helper of common.nu, which must be sourced first). `apply mcp` calls no other tool. The tests of other
 * locations call `main apply mcp` from nushell code appended to nlp.nu, with a list; `--location` takes a comma separated string
 * from the command line too (GitHub issue #598, tested in mcp-nu-location.test.ts). Every key and token is a made-up fixture.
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
const MCP_NU = fs.readFileSync(path.join(REPO_ROOT, 'scripts/mcp.nu'), 'utf-8');
/** Every server `main apply mcp` declares a flag for (`--enable-<server>`, whatever follows the name), read from the script. */
const DECLARED_FLAGS = [...MCP_NU.matchAll(/^\s+--enable-([a-z0-9-]+)/gm)].map((match) => match[1]);
/** The servers whose flag is a bool flag with a default (`--enable-nlp-ms = false,`), the form these tests give `true`: the holds_secret group below runs each of them. */
const ENABLE_FLAGS = [...MCP_NU.matchAll(/^\s+--enable-([a-z0-9-]+)\s*=/gm)].map((match) => match[1]);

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

/**
 * The `chmod` that sits first on the PATH of every run: a real external command, which is what `save-private` calls (a nushell `def`
 * that shadows it would not be). At the moment of each call it appends one tab-separated line to `$STUB_CALLS.chmod`: the directory
 * the run is in, the mode asked for, the file, the file's size in bytes, and the file's own mode as `ls -l` prints it (nine
 * characters, such as rw-------). When STUB_CHMOD_FAIL is set it fails for a temp file of `save-private` (<path>.tmp-<uuid>) as
 * chmod does when it is refused: a message on stderr and exit status 1. Otherwise it is the real one.
 */
const CHMOD_STUB = `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$(pwd -P)" "$1" "$2" "$(wc -c < "$2" 2>/dev/null | tr -d ' ')" "$(ls -ld "$2" 2>/dev/null | cut -c2-10)" >> "$STUB_CALLS.chmod"
case "$2" in *.tmp-*) [ -n "$STUB_CHMOD_FAIL" ] && { echo "chmod: changing permissions of '$2': Operation not permitted" >&2; exit 1; } ;; esac
PATH=/usr/bin:/bin chmod "$@"
`;

const suite = nuSuite('mcp-nu-config-file-mode', { chmod: CHMOD_STUB });

/** `./nlp.nu apply mcp <flags>`, which writes the default location, .mcp.json. `extra` is more of the project. */
const applyMcp = (name: string, flags: string[], extra: Partial<NuProject> = {}, env: Record<string, string> = {}) =>
  suite.run(name, nlpNuProject(['apply', 'mcp', ...flags], extra), env);

/** `main apply mcp <call>`, called from nushell code that is appended to nlp.nu after the statements `before`. */
const applyMcpFromCode = (name: string, before: string, call: string, extra: Partial<NuProject> = {}, env: Record<string, string> = {}) =>
  suite.run(name, nlpNuProject([], { entry: `${NLP_NU}\n${before}\nmain apply mcp ${call}\n`, ...extra }), env);

/**
 * The calls of the stub `chmod` in the run of case `name`, in order. `file` is the file's place relative to the directory the run was in
 * (with its uuid written `<uuid>`), so a temp file made anywhere but next to its target shows as it is; `size` is its size in bytes when chmod was called.
 */
const chmodCalls = (name: string): { file: string; mode: string; size: number }[] =>
  (suite.saved(name, 'chmod') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [cwd, mode, file, size] = line.split('\t');
      const inDirectory = path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); // a link in the path of the sandbox must not matter
      const relative = path.relative(fs.realpathSync(cwd), inDirectory).replace(/\.tmp-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, '.tmp-<uuid>');
      return { file: relative, mode, size: Number(size) };
    });

/** The mode the file had (as `ls -l` prints it, such as `rw-------`) at each call of the stub `chmod` in the run of case `name`, in order. */
const chmodFileModes = (name: string): string[] =>
  (suite.saved(name, 'chmod') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t')[4]);

/**
 * `text` with the line wrapping of nushell's error renderer removed. It wraps a long message at 80 columns, at a space or after a `-` or a
 * `/`, so a value in a message can be split across lines ("fake-", then "anthropic-key-576/aaaa1111" after "\n  | "; the continuation of a
 * `help:` line is indented 8 spaces instead). No fixture here holds whitespace or a `|`, so removing every one of them joins the pieces
 * whatever the indent.
 */
const unwrapped = (text: string): string => text.replace(/[\s|]+/g, '');

/** A part of a key or token this long, anywhere in the output, is a leak: the end of a long key, or the half of it that the wrapping left in one line. */
const LEAK_LENGTH = 16;

/** The values of `secrets` (each as its first 24 characters) of which `output` shows a part of LEAK_LENGTH characters in a row, whatever the wrapping did to it. */
const shownIn = (output: string, ...secrets: string[]): string[] => {
  const shown = unwrapped(output);
  return secrets
    .filter((secret) => {
      const value = unwrapped(secret);
      const parts = Array.from({ length: Math.max(1, value.length - LEAK_LENGTH + 1) }, (_, start) => value.slice(start, start + LEAK_LENGTH));
      return parts.some((part) => shown.includes(part));
    })
    .map((secret) => secret.slice(0, 24));
};

/** Fails when `output` shows any part of one of `secrets`: the whole, its start, its end, or a piece the renderer split across lines. */
const expectNoneShown = (output: string, ...secrets: string[]): void => {
  expect(shownIn(output, ...secrets), 'the output shows a part of a key or token').toEqual([]);
};

describe.skipIf(!suite.nu)('scripts/mcp.nu: `apply mcp` writes a configuration that holds a key or token at mode 0600 (GitHub issue #576)', () => {
  test('1. both flags: a new .mcp.json is mode 0600 under umask 022, holds both values in the same content as before, and the run prints neither', () => {
    const run = applyMcp('both', BOTH_FLAGS);
    expect(run.status).toBe(0);
    expect(suite.file('both', '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expectNoneShown(run.output, ANTHROPIC_KEY, GITHUB_TOKEN);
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

  test('5. --location with two paths: both files are mode 0600 whether they existed or not, the missing directory is created, and each temp file is made next to its target', () => {
    const run = applyMcpFromCode('two-locations', '', `--location ['first.json', '.cursor/mcp.json'] ${BOTH_CALL}`, { files: { 'first.json': 'old content\n' } });
    expect(run.status).toBe(0);
    expect(suite.file('two-locations', 'first.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(suite.file('two-locations', '.cursor/mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
    expect(suite.names('two-locations', '.cursor')).toEqual(['mcp.json']); // the temp file of this one was made in .cursor/ and renamed there
    expect(chmodCalls('two-locations')).toEqual([
      { file: 'first.json.tmp-<uuid>', mode: '600', size: 0 },
      { file: '.cursor/mcp.json.tmp-<uuid>', mode: '600', size: 0 },
    ]);
    expectNoneShown(run.output, ANTHROPIC_KEY, GITHUB_TOKEN);
  });

  test('6. a location under ~ is written in the home directory, at mode 0600 (save expands ~, chmod and mv do not), with its temp file next to it', () => {
    // HOME of the sandbox is the folder that holds the project root, so ../ from the project root is where ~ points.
    const run = applyMcpFromCode('tilde', '', `--location ['~/home-mcp.json'] ${KEY_CALL}`);
    expect(run.status).toBe(0);
    expect(suite.file('tilde', '../home-mcp.json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(suite.names('tilde')).toEqual(NOTHING_LEFT);
    expect(chmodCalls('tilde')).toEqual([{ file: '../home-mcp.json.tmp-<uuid>', mode: '600', size: 0 }]);
  });

  test.each(['022', '000'])('7. chmod 600 is called on the temp file, which is next to the target, still empty and already rw------- under umask %s, so no part of a secret is written to it before it is mode 0600 and no other user can open it at a looser mode', (umask) => {
    // The stub chmod saved, when it was called: where the file is (relative to the project root), the mode asked for, the file's size in bytes
    // and the file's own mode. A file made at the process umask is rw-r--r-- under 022 and rw-rw-rw- under 000 at that moment (GitHub issue #604).
    const name = `chmod-before-write-${umask}`;
    const run = applyMcp(name, BOTH_FLAGS, { umask });
    expect(run.status).toBe(0);
    expect(chmodCalls(name)).toEqual([{ file: '.mcp.json.tmp-<uuid>', mode: '600', size: 0 }]);
    expect(chmodFileModes(name)).toEqual(['rw-------']);
    expect(suite.file(name, '.mcp.json')).toEqual({ content: WITH_BOTH, mode: '600' });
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
    expectNoneShown(run.output, LONG_KEY); // the whole key, its start and its end alike
  });

  test('2. the same with an existing .mcp.json: it is exactly as it was, at the mode it had, and no temp file is left', () => {
    const existing = '{"mcpServers": {"old": {"command": "keep-me"}}}\n';
    const run = cutRun('cut-existing', { '.mcp.json': existing });
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('File too large');
    expect(suite.file('cut-existing', '.mcp.json')).toEqual({ content: existing, mode: '644' });
    expect(suite.names('cut-existing')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
    expectNoneShown(run.output, LONG_KEY);
  });

  test('3. a directory as the location is refused: the run fails and does not move the configuration into the directory', () => {
    const run = applyMcpFromCode('is-a-directory', 'mkdir cfgdir', `--location ['cfgdir'] ${KEY_CALL}`);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/is a directory/i);
    expect(suite.names('is-a-directory')).toEqual(['cfgdir', ...NOTHING_LEFT]);
    expect(suite.names('is-a-directory', 'cfgdir')).toEqual([]); // neither the configuration nor its temp file went into the directory
    expectNoneShown(run.output, ANTHROPIC_KEY);
  });

  // The stub chmod (CHMOD_STUB) fails for the temp file `save-private` makes (<path>/.mcp.json.tmp-<uuid>) when STUB_CHMOD_FAIL is set
  // and is the real one for every other file: a real external command that exits 1, not a nushell `def` that raises an error.
  const chmodFails = (name: string, files?: Record<string, string>) => applyMcp(name, BOTH_FLAGS, { files }, { STUB_CHMOD_FAIL: '1' });

  test('4. when chmod fails for the temp file, the run stops before the key and the token are written: no .mcp.json, no temp file, the failure is reported, no value is printed', () => {
    const run = chmodFails('chmod-fails-new');
    // The files come first: if the failure were swallowed, the key and the token would be in a .mcp.json of mode 644.
    expect(suite.file('chmod-fails-new', '.mcp.json')).toBeUndefined();
    expect(suite.names('chmod-fails-new')).toEqual(NOTHING_LEFT);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('Operation not permitted'); // chmod's own message
    expect(chmodCalls('chmod-fails-new')).toEqual([{ file: '.mcp.json.tmp-<uuid>', mode: '600', size: 0 }]); // it failed on the empty temp file: nothing had been written
    expectNoneShown(run.output, ANTHROPIC_KEY, GITHUB_TOKEN);
  });

  test('5. when chmod fails and a .mcp.json exists: it keeps its content and its mode 644, and no temp file is left', () => {
    const existing = '{"mcpServers": {"old": {"command": "keep-me"}}}\n';
    const run = chmodFails('chmod-fails-existing', { '.mcp.json': existing });
    expect(suite.file('chmod-fails-existing', '.mcp.json')).toEqual({ content: existing, mode: '644' });
    expect(suite.names('chmod-fails-existing')).toEqual(['.mcp.json', ...NOTHING_LEFT]);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('Operation not permitted');
    expectNoneShown(run.output, ANTHROPIC_KEY, GITHUB_TOKEN);
  });

  test('6. a symlink to a directory as the location is refused too: the run fails, and no temp file is left next to the link or in the directory', () => {
    const run = applyMcpFromCode('is-a-directory-link', 'mkdir realdir\n^ln -s realdir cfglink', `--location ['cfglink'] ${KEY_CALL}`);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/is a directory/i);
    expect(suite.names('is-a-directory-link')).toEqual(['cfglink', 'nlp.nu', 'realdir', 'scripts']);
    expect(suite.names('is-a-directory-link', 'realdir')).toEqual([]);
    expectNoneShown(run.output, ANTHROPIC_KEY);
  });
});

describe.skipIf(!suite.nu)("the leak check of these tests: it sees a value that nushell's error renderer split across lines, and one of which only a part is shown (GitHub issue #605)", () => {
  // The renderer breaks a line after a `-` or a `/` when the next piece would pass column 80: with 52 characters in front of it, the fixture
  // is cut after "key-" in a message (the continuation starts with "  | ") and after "anthropic-" in a help line (it starts with 8 spaces).
  const PADDING = `(('' | fill --character p --width 52))`;
  // The value comes from the environment: the renderer prints the line of the script that failed, which must not hold it.
  const failsWith = (name: string, fields: string) => suite.run(name, { scripts: [], entryName: 'wrap.nu', entry: `error make { ${fields} }\n`, nuArgs: [] }, { SECRET: ANTHROPIC_KEY });

  test.each([
    ['a message', `msg: $"${PADDING} ($env.SECRET)"`, /fake-anthropic-key-\n {2}\| 576\/aaaa1111/],
    ['a help line', `msg: 'simulated failure', help: $"${PADDING} ($env.SECRET)"`, /fake-anthropic-\n {8}key-576\/aaaa1111/],
  ])('1. a key in %s that the renderer split across two lines: a plain check misses it, shownIn finds it', (label, fields, split) => {
    const run = failsWith(`wrapped-${label.replace(/\W+/g, '-')}`, fields);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(split); // the premise: a line break, and the renderer's continuation ("  | " or 8 spaces), is in the middle of the fixture
    expect(run.output).not.toContain(ANTHROPIC_KEY); // so `expect(output).not.toContain(key)` passes for it
    expect(shownIn(run.output, ANTHROPIC_KEY)).toEqual([ANTHROPIC_KEY.slice(0, 24)]);
    expect(shownIn(run.output, GITHUB_TOKEN)).toEqual([]); // a value that is not there is not found
  });

  test('2. only a part of a long key shown, such as its end, is found; a short piece of it or an unrelated line is not', () => {
    const longKey = `${ANTHROPIC_KEY}-${'x'.repeat(3000)}`;
    expect(shownIn(`failed to write ${'x'.repeat(LEAK_LENGTH)}`, longKey)).toEqual([longKey.slice(0, 24)]);
    expect(shownIn(`failed to write ${'x'.repeat(LEAK_LENGTH - 1)} (os error 27)`, longKey)).toEqual([]);
    expect(shownIn('File too large: the error occurred at /tmp/.mcp.json.tmp-0123', longKey, GITHUB_TOKEN)).toEqual([]);
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: `holds_secret` follows what the entries hold: a file with the key or the token is mode 0600, whichever server carries it (GitHub issue #605)', () => {
  // Every server alone, with all the values an entry could take (the key, the token, a kubeconfig) at hand. The mode is then checked against
  // what the file holds, not against an expectation written by hand next to the entry: a server entry that carries the key or the token
  // without setting `holds_secret` is a file of mode 644 with the key in it (the nlp-ms entry is the likeliest next place for the key).
  const INPUTS = ['--anthropic-api-key', ANTHROPIC_KEY, '--github-token', GITHUB_TOKEN, '--kubeconfig', '/home/user/kubeconfig.yaml'];
  const holdsSecret = (content: string): boolean => [ANTHROPIC_KEY, GITHUB_TOKEN].some((value) => content.includes(value));
  const enable = (servers: string[]): string[] => servers.flatMap((server) => [`--enable-${server}`, 'true']);

  test('1. the servers are read from the --enable-* flags of scripts/mcp.nu, they include the ones this file knows, and every one of them is a bool flag these tests can run', () => {
    expect(ENABLE_FLAGS).toEqual(expect.arrayContaining(['memory', 'context7', 'taskmaster', 'github', 'playwright', 'git', 'nlp-ms']));
    // A flag declared another way (a switch, `--enable-new,`) is not run below: it needs its own case here, not a silent pass.
    expect(ENABLE_FLAGS, 'a --enable-* flag is not declared as `--enable-<server> = false`').toEqual(DECLARED_FLAGS);
  });

  test.each(ENABLE_FLAGS)('2. only --enable-%s: its entry is written, and the file is mode 0600 if it holds the key or the token and the mode of the umask (644) if it holds neither', (server) => {
    const name = `holds-secret-${server}`;
    const run = applyMcp(name, [...enable([server]), ...INPUTS]);
    expect(run.status).toBe(0);
    const file = suite.file(name, '.mcp.json');
    expect(file, '.mcp.json is written').toBeDefined();
    expect(Object.keys(JSON.parse(file?.content ?? '{}').mcpServers), 'the flag writes an entry, so there is one to check').toHaveLength(1);
    expect(file?.mode, `.mcp.json ${holdsSecret(file?.content ?? '') ? 'holds' : 'holds neither'} the key or the token`).toBe(holdsSecret(file?.content ?? '') ? '600' : '644');
  });

  test('3. every server enabled at once: the file holds the key and the token, and is mode 0600', () => {
    const run = applyMcp('holds-secret-all', [...enable(ENABLE_FLAGS), ...INPUTS]);
    expect(run.status).toBe(0);
    const file = suite.file('holds-secret-all', '.mcp.json');
    expect(Object.keys(JSON.parse(file?.content ?? '{}').mcpServers)).toHaveLength(ENABLE_FLAGS.length);
    expect(holdsSecret(file?.content ?? '')).toBe(true);
    expect(file?.mode).toBe('600');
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
