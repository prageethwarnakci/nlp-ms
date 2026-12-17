/**
 * Unit Test: `dotenv-set` in scripts/common.nu, which writes `export KEY=value` into .env (GitHub issue #552, found in
 * the review of #548).
 *
 * It used to read .env, drop the lines that started with exactly `export KEY=`, and `save --force` the rest over .env.
 * That truncates .env before it writes it, so a write that fails halfway (disk full, a size limit: a probe cut a
 * 1182-byte .env to 1024 bytes, ending mid-line) loses the lines after the cut. And a bare `KEY=old` line or one written
 * `export  KEY=old` (two spaces) was kept, so the key ended up twice in the file.
 *
 * Now the new content goes to a temp file in the same directory (mode 0600, so the secrets are never readable by others,
 * even for a moment), which is renamed over .env: a failed write leaves the old .env as it was, and no temp file. The
 * line for the key is replaced where it is (a later duplicate is dropped), the other lines keep their order, and the
 * file ends with exactly one newline, also when it ended with none or with blank lines.
 *
 * The real scripts/common.nu runs in nushell, copied byte for byte into a sandbox project root next to an entry script
 * that sources it and calls `dotenv-set`. Every value is a made-up fixture. The "failing writer" tests run nushell under
 * a file size limit (`ulimit -f`), which makes any write of more than the limit fail with "File too large".
 *
 * nushell comes from devbox (devbox.json). The test finds `nu` on PATH or in this checkout's devbox profile; CI's unit
 * job runs after "Install Devbox". Without nushell the suite is skipped locally and fails in CI (CI is set).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, removeSuiteDir } from '../ci/_helpers/bash-function';
import { findNu, runNu, type NuRun } from './_helpers/nlp-ms-nu';

const REPO_ROOT = path.join(__dirname, '../../..');
const NU = findNu();
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'common-nu-dotenv-set-tests'); // tmp/ is git-ignored
let suiteDir: string;

/** What one run left in the sandbox project root: the file names there, and .env's content and octal mode (undefined when absent). */
interface Sandbox {
  run: NuRun;
  files: string[];
  env?: { content: string; mode: string };
}

/** Run `dotenv-set <key> <value>` for each pair in order (umask 022, the usual default) on a project whose .env is `existing` (none when undefined). */
function setKeys(name: string, pairs: [string, string][], existing?: string, fileSizeLimit?: number): Sandbox {
  const entry = `source scripts/common.nu\n\n${pairs.map(([key, value]) => `dotenv-set ${key} '${value}'`).join('\n')}\n`;
  const files = existing === undefined ? undefined : { '.env': existing };
  const run = runNu(NU as string, suiteDir, name, { scripts: ['common.nu'], entryName: 'run.nu', entry, files, umask: '022', fileSizeLimit }, {});
  const root = path.join(suiteDir, `case-${name}`, 'project');
  const envFile = path.join(root, '.env');
  return {
    run,
    files: fs.readdirSync(root).sort(),
    env: fs.existsSync(envFile) ? { content: fs.readFileSync(envFile, 'utf-8'), mode: (fs.statSync(envFile).mode & 0o777).toString(8) } : undefined,
  };
}

/** The project's files when nothing but the script, its sources and .env is there (no leftover temp file). */
const CLEAN = ['.env', 'run.nu', 'scripts'];

beforeAll(() => {
  if (NU) suiteDir = createSuiteDir(BASE_DIR);
});

afterAll(() => {
  if (suiteDir) removeSuiteDir(suiteDir, BASE_DIR);
});

// Locally, without nushell, this and the suite below are skipped; in CI (CI is set) this fails instead.
test.skipIf(!NU && !process.env.CI)('nushell is available to run scripts/common.nu (required in CI)', () => {
  expect(NU, 'nu not found on PATH or in .devbox/nix/profile/default/bin (devbox install)').toBeDefined();
});

describe.skipIf(!NU)('scripts/common.nu: dotenv-set writes .env atomically, privately and without duplicate keys (GitHub issue #552)', () => {
  test('1. no .env yet: it is created with the one line, mode 0600 under umask 022, and no temp file is left', () => {
    const { run, env, files } = setKeys('creates', [['KEY', 'v1']]);
    expect(run.status).toBe(0);
    expect(env).toEqual({ content: 'export KEY=v1\n', mode: '600' });
    expect(files).toEqual(CLEAN);
  });

  test('2. an existing world-readable .env is tightened to 0600, and the other lines (blank and comment ones too) keep their content and order', () => {
    const existing = '# managed by hand\nexport FIRST=1\n\nexport SECOND=two words\n';
    const { run, env } = setKeys('keeps-others', [['KEY', 'v1']], existing);
    expect(run.status).toBe(0);
    expect(env).toEqual({ content: `${existing}export KEY=v1\n`, mode: '600' });
  });

  test.each([
    ['export KEY=old', 'the usual spelling'],
    ['KEY=old', 'a bare assignment'],
    ['export  KEY=old', 'two spaces after export'],
    ['export\tKEY=old', 'a tab after export'],
    ['  export KEY=old', 'indented'],
    ['export KEY = old', 'spaces around ='],
    ['KEY =old', 'a bare assignment with a space before ='],
  ])('3. the line %j (%s) is replaced in place by one `export KEY=new`', (line) => {
    const name = `spelling-${Buffer.from(line).toString('hex')}`;
    const { run, env } = setKeys(name, [['KEY', 'new']], `export BEFORE=1\n${line}\nexport AFTER=2\n`);
    expect(run.status).toBe(0);
    expect(env?.content).toBe('export BEFORE=1\nexport KEY=new\nexport AFTER=2\n');
  });

  test('4. every other copy of the key (the duplicates a bare or double-spaced line made) collapses into the first one\'s place', () => {
    const { run, env } = setKeys('collapses', [['KEY', 'new']], 'KEY=a\nexport OTHER=1\nexport  KEY=b\nexport KEY=c\n');
    expect(run.status).toBe(0);
    expect(env?.content).toBe('export KEY=new\nexport OTHER=1\n');
  });

  test('5. lines of other keys that merely look alike stay: a longer or shorter name, a comment, the key inside a value', () => {
    const existing = 'export KEY2=a\nKEY_X=b\nexport MYKEY=c\n# export KEY=d\n#KEY=e\nexport OTHER=KEY=f\nexport=KEY\n';
    const { run, env } = setKeys('look-alikes', [['KEY', 'new']], existing);
    expect(run.status).toBe(0);
    expect(env?.content).toBe(`${existing}export KEY=new\n`);
  });

  test('6. a .env that does not end with a newline gets one: the result ends with one newline', () => {
    const { run, env } = setKeys('no-trailing-newline', [['KEY', 'v1']], 'export OTHER=1');
    expect(run.status).toBe(0);
    expect(env?.content).toBe('export OTHER=1\nexport KEY=v1\n');
    const replaced = setKeys('no-trailing-newline-replaced', [['KEY', 'v2']], 'export KEY=old');
    expect(replaced.env?.content).toBe('export KEY=v2\n');
  });

  test.each([
    ['export KEY=a\n\n', 'export KEY=new\n', 'the key\'s line is the last one, then a blank line'],
    ['export KEY=a\n\n\n\n', 'export KEY=new\n', 'several blank lines at the end'],
    ['export OTHER=1\n\n', 'export OTHER=1\n\nexport KEY=new\n', 'the key is appended after the trailing blank line, which then is a middle one'],
    ['export KEY=a\n\nexport OTHER=1\n\n', 'export KEY=new\n\nexport OTHER=1\n', 'a blank line in the middle stays, the trailing one goes'],
  ])('6b. a .env that ends with blank lines still ends with exactly one newline (%j: %s)', (existing, expected) => {
    const { run, env } = setKeys(`trailing-blank-${Buffer.from(existing).toString('hex')}`, [['KEY', 'new']], existing);
    expect(run.status).toBe(0);
    expect(env?.content).toBe(expected);
  });

  test.each(['022', '000'])('6c. the temp file is already rw------- and still empty when chmod runs, under umask %s: no other user can open it at a looser mode, and a secret is never written to it first', (umask) => {
    // `chmod` here shadows the external one in the sourced script: it logs the temp file's name, the mode it is asked to set, the
    // file's size and the file's own mode (`ls --long`, as nushell prints it) at the moment of the call, then runs the real chmod.
    // Moving `chmod 600` after the write makes that size non-zero, and creating the file at the umask's mode makes that mode
    // rw-r--r-- (022) or rw-rw-rw- (000) (GitHub issue #604). The name may be relative or absolute: only the mode and the size are pinned.
    const entry = [
      'def chmod [mode: string, file: string] {',
      '    $"($file) ($mode) (open --raw $file | into binary | bytes length) (ls --long $file | get 0.mode)\n" | save --append chmod.log',
      '    ^chmod $mode $file',
      '}',
      'source scripts/common.nu',
      '',
      "dotenv-set KEY 'secret-value'",
      '',
    ].join('\n');
    const run = runNu(NU as string, suiteDir, `chmod-before-write-${umask}`, { scripts: ['common.nu'], entryName: 'run.nu', entry, files: { '.env': 'export OTHER=1\n' }, readBack: 'chmod.log', umask }, {});
    expect(run.status).toBe(0);
    expect(run.written).toMatch(/^(?:.+\/)?\.env\.tmp-[0-9a-f-]+ 600 0 rw-------\n$/);
  });

  test('7. a value with spaces, quotes, $ and = is written verbatim, and calling twice keeps one line per key', () => {
    const value = 'a b "c" $d =e';
    const { run, env } = setKeys('verbatim-twice', [['KEY', value], ['OTHER', 'x'], ['KEY', value]]);
    expect(run.status).toBe(0);
    expect(env?.content).toBe(`export KEY=${value}\nexport OTHER=x\n`);
  });

  describe('a writer that fails (the new content is more than the file size limit)', () => {
    // 60 whole lines, about 3000 bytes: more than the one block (512 or 1024 bytes) that `ulimit -f 1` allows.
    const existing = Array.from({ length: 60 }, (_, i) => `export VAR_${String(i).padStart(2, '0')}=${'x'.repeat(38)}\n`).join('');

    test('8. the script fails, .env is exactly as it was (all lines) and no temp file is left', () => {
      expect(existing.length).toBeGreaterThan(2500);
      const { run, env, files } = setKeys('failing-writer', [['VAR_00', 'new']], existing, 1);
      expect(run.status).not.toBe(0);
      expect(run.output).toContain('File too large');
      expect(env?.content).toBe(existing);
      expect(files).toEqual(CLEAN);
    });

    test('9. a failure in the second of two calls keeps the first call\'s result', () => {
      const { run, env, files } = setKeys('failing-second', [['B', '2'], ['C', 'y'.repeat(2000)]], 'export A=1\n', 1);
      expect(run.status).not.toBe(0);
      expect(env?.content).toBe('export A=1\nexport B=2\n');
      expect(files).toEqual(CLEAN);
    });
  });
});
