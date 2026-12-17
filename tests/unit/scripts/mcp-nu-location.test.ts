/**
 * Unit Test: `--location` of `main apply mcp` in scripts/mcp.nu can be given from the command line, as `./nlp.nu apply mcp
 * --location <path>` (GitHub issue #598, found while fixing #576).
 *
 * The flag was typed `list<string>`. A command line hands nushell strings only, so every way of giving `--location` there
 * (`--location a.json`, `--location '[a.json]'`, `--location '[ a.json, b.json ]'`, `--location a.json b.json`) stopped at the
 * parser with "expected list<string>" before the script ran, and the usage lines in the header of scripts/mcp.nu never worked.
 * Only a call from nushell code, with a real list, reached the loop that writes several files.
 *
 * Now the flag is `oneof<list<string>, string>` (list first: with string first nushell takes a list literal in code as a string): a string (what the command line gives) is one path, or several separated by
 * commas (`--location a.json,b.json`; blanks around a path and empty entries are dropped); a list (nushell code) is used as it
 * is, as before. A string that is a nushell list literal (`'[a.json, b.json]'`), or one that names no path (`''`, `' , '`), is
 * refused before anything is written, as is an empty list: otherwise the first would write files called "[a.json" and "b.json]"
 * and the others nothing, with exit status 0.
 *
 * The real nlp.nu and every script under scripts/ run in nushell (see _helpers/nu-suite.ts) under umask 022, in a sandbox
 * project root, so the arguments take the way a script gets them from a shell: nushell rebuilds a command line from them and
 * parses it. The last group runs every usage line of the header of scripts/mcp.nu as it is written there. `apply mcp` calls no
 * other tool. Every key is a made-up fixture.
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

const ANTHROPIC_KEY = 'fake-anthropic-key-598/aaaa1111';

/** What `apply mcp` writes when no server is enabled. */
const EMPTY_CONFIG = JSON.stringify({ mcpServers: {} }, null, 2);
/** What it writes with the Anthropic key: one `taskmaster` entry that holds the key. */
const WITH_KEY = JSON.stringify(
  { mcpServers: { taskmaster: { command: 'npx', args: ['-y', '--package=task-master-ai', 'task-master-ai'], env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } } } },
  null,
  2
);
const KEY_FLAGS = ['--enable-taskmaster', 'true', '--anthropic-api-key', ANTHROPIC_KEY];

/** What the project root holds when a run left nothing of its own in it: the entry script and the copied scripts. */
const NOTHING_LEFT = ['nlp.nu', 'scripts'];
/** The sorted names of everything a run left in the project root: the files it wrote and `NOTHING_LEFT`. */
const left = (...written: string[]): string[] => [...written, ...NOTHING_LEFT].sort();

const suite = nuSuite('mcp-nu-location');

/** `./nlp.nu apply mcp <flags>`: each flag is one argument, as a shell passes it. */
const applyMcp = (name: string, flags: string[], extra: Partial<NuProject> = {}) => suite.run(name, nlpNuProject(['apply', 'mcp', ...flags], extra));

/** `main apply mcp <call>`, called from nushell code that is appended to nlp.nu. */
const applyMcpFromCode = (name: string, call: string) => suite.run(name, nlpNuProject([], { entry: `${NLP_NU}\nmain apply mcp ${call}\n` }));

describe.skipIf(!suite.nu)('scripts/mcp.nu: --location from the command line (GitHub issue #598)', () => {
  test('1. one path: the configuration is written there, and not to the default .mcp.json', () => {
    const run = applyMcp('one-path', ['--location', 'custom.json']);
    expect(run.status).toBe(0);
    expect(suite.file('one-path', 'custom.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('one-path')).toEqual(left('custom.json'));
    expect(run.output).toContain('MCP servers configuration file created at: custom.json');
  });

  test('2. --location=<path> works as --location <path> does', () => {
    const run = applyMcp('equals-form', ['--location=custom.json']);
    expect(run.status).toBe(0);
    expect(suite.names('equals-form')).toEqual(left('custom.json'));
  });

  test('3. a path in a directory that does not exist: the directory is created', () => {
    const run = applyMcp('missing-directory', ['--location', '.cursor/mcp.json']);
    expect(run.status).toBe(0);
    expect(suite.file('missing-directory', '.cursor/mcp.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('missing-directory')).toEqual(left('.cursor'));
  });

  test('4. two paths separated by a comma: both files are written with the same content, and not the default one', () => {
    const run = applyMcp('two-paths', ['--location', 'first.json,.roo/mcp.json']);
    expect(run.status).toBe(0);
    expect(suite.file('two-paths', 'first.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.file('two-paths', '.roo/mcp.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('two-paths')).toEqual(left('.roo', 'first.json'));
  });

  test('5. blanks around a path, a doubled comma and a trailing comma are dropped: the files are named without them', () => {
    const run = applyMcp('blanks', ['--location', ' first.json , second.json,, third.json,']);
    expect(run.status).toBe(0);
    expect(suite.names('blanks')).toEqual(left('first.json', 'second.json', 'third.json'));
  });

  test('6. a path with a blank inside it, and no comma, is one path', () => {
    const run = applyMcp('blank-inside', ['--location', 'my config.json']);
    expect(run.status).toBe(0);
    expect(suite.names('blank-inside')).toEqual(left('my config.json'));
  });

  test('7. a path under ~ is written in the home directory', () => {
    // HOME of the sandbox is the folder that holds the project root, so ../ from the project root is where ~ points.
    const run = applyMcp('tilde', ['--location', '~/home-mcp.json']);
    expect(run.status).toBe(0);
    expect(suite.file('tilde', '../home-mcp.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('tilde')).toEqual(NOTHING_LEFT);
  });

  test('8. a configuration that holds the Anthropic key goes to every location named, each at mode 0600 (#576 holds for each file)', () => {
    const run = applyMcp('key-two-paths', ['--location', 'first.json,.cursor/mcp.json', ...KEY_FLAGS]);
    expect(run.status).toBe(0);
    expect(suite.file('key-two-paths', 'first.json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(suite.file('key-two-paths', '.cursor/mcp.json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });

  test('9. a path that starts with [ is given as ./[name]: one file of that name is written, at mode 0600 when it holds the key (#598 review CR-001)', () => {
    const plain = applyMcp('bracket-path', ['--location', './[custom].json']);
    expect(plain.status).toBe(0);
    expect(suite.file('bracket-path', '[custom].json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('bracket-path')).toEqual(left('[custom].json'));
    const keyed = applyMcp('bracket-path-key', ['--location', './[custom].json', ...KEY_FLAGS]);
    expect(keyed.status).toBe(0);
    expect(suite.file('bracket-path-key', '[custom].json')).toEqual({ content: WITH_KEY, mode: '600' });
    expect(suite.names('bracket-path-key')).toEqual(left('[custom].json'));
  });

  test('10. with no --location the default, .mcp.json, is still the only file written', () => {
    const run = applyMcp('default', []);
    expect(run.status).toBe(0);
    expect(suite.file('default', '.mcp.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('default')).toEqual(left('.mcp.json'));
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: --location from nushell code keeps working, and takes a string too (GitHub issue #598)', () => {
  test('1. a list of two paths: both files are written', () => {
    const run = applyMcpFromCode('code-list', `--location ['first.json', '.cursor/mcp.json']`);
    expect(run.status).toBe(0);
    expect(suite.file('code-list', 'first.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.file('code-list', '.cursor/mcp.json')).toEqual({ content: EMPTY_CONFIG, mode: '644' });
    expect(suite.names('code-list')).toEqual(left('.cursor', 'first.json'));
  });

  test('2. a list of one path, with the nushell list syntax of the old header (blanks, commas)', () => {
    const run = applyMcpFromCode('code-list-header', `--location [ my-custom-path.json, another-path.json ]`);
    expect(run.status).toBe(0);
    expect(suite.names('code-list-header')).toEqual(left('another-path.json', 'my-custom-path.json'));
  });

  test('3. a string of comma separated paths is the same as it is from the command line', () => {
    const run = applyMcpFromCode('code-string', `--location 'first.json,second.json'`);
    expect(run.status).toBe(0);
    expect(suite.names('code-string')).toEqual(left('first.json', 'second.json'));
  });

  test('4. only a string is split: a comma inside an element of a list is part of that path', () => {
    const run = applyMcpFromCode('code-list-comma', `--location ['a,b.json']`);
    expect(run.status).toBe(0);
    expect(suite.names('code-list-comma')).toEqual(left('a,b.json'));
  });
});

describe.skipIf(!suite.nu)('scripts/mcp.nu: a --location that names no file, or is a list literal in a string, is refused before anything is written (GitHub issue #598)', () => {
  test.each([
    ['an empty string', ''],
    ['blanks only', '   '],
    ['commas and blanks only', ' , ,, '],
  ])('1. %s: the run fails, says that no file is named, and writes nothing (not even .mcp.json)', (label, location) => {
    const name = `empty-${label.replace(/\W+/g, '-')}`;
    const run = applyMcp(name, ['--location', location]);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('--location names no file');
    expect(suite.names(name)).toEqual(NOTHING_LEFT);
  });

  test('2. an empty list from nushell code is refused the same way', () => {
    const run = applyMcpFromCode('empty-list', '--location []');
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('--location names no file');
    expect(suite.names('empty-list')).toEqual(NOTHING_LEFT);
  });

  test.each([
    ['a list literal of one path', '[a.json]'],
    ['a list literal with blanks and a comma', '[ a.json, b.json ]'],
    ['a list literal of quoted paths', '["a.json", "b.json"]'],
    ['a list literal opened and not closed', '[a.json'],
    ['a list literal after a blank', ' [a.json]'],
  ])('3. %s: the run fails, names the form to use, and does not write files called "[a.json" or "b.json]"', (label, location) => {
    const name = `list-literal-${label.replace(/\W+/g, '-')}`;
    const run = applyMcp(name, ['--location', location]);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain('looks like a list');
    expect(run.output).toContain('--location a.json,b.json');
    expect(run.output).toContain('./[name]'); // the way to name a path that starts with [ (#598 review CR-001)
    expect(suite.names(name)).toEqual(NOTHING_LEFT);
  });

  test('4. the refusal comes before the key is looked at or written: a configuration with a key writes no file', () => {
    const run = applyMcp('refused-with-key', ['--location', '[a.json]', ...KEY_FLAGS]);
    expect(run.status).not.toBe(0);
    expect(suite.names('refused-with-key')).toEqual(NOTHING_LEFT);
    expect(run.output).not.toContain(ANTHROPIC_KEY);
  });
});

/** The usage lines of the header of scripts/mcp.nu (`# > <command>`), the comment block above `def --env "main apply mcp"`. */
const MCP_NU_LINES = fs.readFileSync(path.join(REPO_ROOT, 'scripts/mcp.nu'), 'utf-8').split('\n');
const USAGE_LINES = MCP_NU_LINES.slice(0, MCP_NU_LINES.findIndex((line) => line.startsWith('def --env "main apply mcp"')))
  .filter((line) => line.startsWith('# > '))
  .map((line) => line.slice('# > '.length));

/** The arguments of a command line as `/bin/sh` splits them (quotes and all). */
const shellWords = (text: string): string[] =>
  spawnSync('/bin/sh', ['-c', `set -- ${text}; for a in "$@"; do printf '%s\\0' "$a"; done`], { encoding: 'utf-8' }).stdout.split('\0').slice(0, -1);

/** The paths a usage line gives `--location` (a list literal, a quoted string or a word), or the default one. */
const locationsOf = (line: string): string[] => {
  const given = /--location\s+(?:\[([^\]]*)\]|'([^']*)'|(\S+))/.exec(line);
  return given ? (given[1] ?? given[2] ?? given[3]).split(/[,\s]+/).filter(Boolean) : ['.mcp.json'];
};

const COMMAND_LINE = './nlp.nu apply mcp';
const FROM_CODE = 'main apply mcp';

describe.skipIf(!suite.nu)('scripts/mcp.nu: every usage line in its header runs as it is written there (GitHub issue #598)', () => {
  test('1. the header has usage lines, for the command line and for nushell code, and none of another form', () => {
    expect(USAGE_LINES.length).toBeGreaterThanOrEqual(10);
    expect(USAGE_LINES.some((line) => line.startsWith(COMMAND_LINE) && line.includes('--location'))).toBe(true);
    expect(USAGE_LINES.some((line) => line.startsWith(FROM_CODE) && line.includes('--location ['))).toBe(true);
    expect(USAGE_LINES.filter((line) => !line.startsWith(COMMAND_LINE) && !line.startsWith(FROM_CODE))).toEqual([]);
  });

  test.each(USAGE_LINES.map((line, index) => [index, line] as const))('2. usage line %i, `%s`: the run succeeds and writes the files the line names', (index, line) => {
    const name = `usage-${index}`;
    const run = line.startsWith(COMMAND_LINE)
      ? applyMcp(name, shellWords(line.slice(COMMAND_LINE.length)))
      : suite.run(name, nlpNuProject([], { entry: `${NLP_NU}\n${line}\n` }));
    expect(run.output).not.toMatch(/Error:/);
    expect(run.status).toBe(0);
    const expected = locationsOf(line);
    expect([...run.output.matchAll(/configuration file created at: (.+)$/gm)].map((match) => match[1])).toEqual(expected);
    for (const file of expected) {
      expect(JSON.parse(suite.file(name, file)?.content ?? 'null')).toHaveProperty('mcpServers');
    }
  });
});
