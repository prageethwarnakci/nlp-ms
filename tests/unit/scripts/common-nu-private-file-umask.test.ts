/**
 * Unit Test: `save-private` in scripts/common.nu creates its temp file under a restrictive umask and gives the caller's umask
 * back, and so does `dotenv-set`, which writes .env through it (GitHub issue #604, finding CR-001 in the review of #601, the fix
 * of #576).
 *
 * Both made the temp file with `"" | save $tmp`, which creates it with the process umask (mode 644 under the usual 022, 666
 * under 000), and ran `chmod 600` on it a few milliseconds later. In that window a handle that another user opened stayed
 * valid: a read handle opened under 022 read the whole secret that was written after the chmod, and a read-write handle opened
 * under 000 rewrote the start of the final 0600 file after the rename.
 *
 * Now `save-private` sets the umask to rwx------ for the one `save` that creates the empty temp file, so the file is mode 0600
 * from the moment it exists, and puts the caller's umask back right after, and when the call fails. `chmod 600` stays as a
 * second line. The umask is a setting of the whole process, so a restrictive one that is not given back would make every file
 * that the script creates later private, which is what the first group tests.
 *
 * What is pinned where:
 * - The mode the temp file has when `chmod` runs (rw-------, under umask 022 and under 000) is checked with the other `chmod`
 *   tests: mcp-nu-config-file-mode.test.ts (7) for `save-private` and common-nu-dotenv-set.test.ts (6c) for `dotenv-set`.
 * - Here, group 1: after a call, whether it worked or not, a file that the same nushell process creates next has the mode its
 *   own umask gives (644 under 022, 666 under 000), so the restrictive umask did not leak out, and what is given back is the
 *   caller's umask, not a fixed one. The failures are a `chmod` that fails, a directory that is refused before the umask is set,
 *   and a temp file that cannot be created (the one failure that happens while the restrictive umask is set, so the one that
 *   needs the restore in the catch block). `dotenv-set` is one successful call: it is `save-private` and the lines it builds, so
 *   its failures are the helper's.
 * - Here, group 2: `chmod 600` is not redundant. With `umask` shadowed by a command that does nothing, the temp file has the
 *   shell's umask mode when `chmod` runs, and it is `chmod` that makes it rw-------.
 *
 * The real scripts/common.nu runs in nushell (see _helpers/nu-suite.ts), copied byte for byte into a sandbox project root next
 * to an entry script that sources it. The entry catches the error of the call, so the script goes on to create the file whose
 * mode is looked at. Every value is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json); see _helpers/nu-suite.ts.
 */

import { describe, expect, test } from 'vitest';
import { nuSuite } from './_helpers/nu-suite';

const suite = nuSuite('common-nu-private-file-umask');

/** The umasks the cases run under, each with the mode a file that nushell creates afterwards gets under it (666 minus the umask). */
const UMASKS: [umask: string, probeMode: string][] = [
  ['022', '644'], // the usual default: a handle opened in the window read the secret
  ['000', '666'], // no mask at all: a handle opened in the window could rewrite the final file
];

/** One call of a helper under test, the code around it, and what must be true afterwards. */
interface Case {
  /** What happens in this case, for the title. */
  label: string;
  /** nushell code in front of `source scripts/common.nu`, such as a `def` that shadows a command. */
  prelude?: string;
  /** nushell code that sets the project root up before the call. */
  before?: string;
  call: string;
  /** What the error of the call contains. Undefined when the call must succeed. */
  fails?: string;
  /** The file a successful call leaves, at mode 0600. */
  leaves?: { file: string; content: string };
}

const CASES: Case[] = [
  { label: 'save-private succeeds', call: "save-private out.json 'content-1'", leaves: { file: 'out.json', content: 'content-1' } },
  { label: 'dotenv-set succeeds', call: 'dotenv-set KEY v1', leaves: { file: '.env', content: 'export KEY=v1\n' } },
  // `chmod` is shadowed by a command that fails. The failure comes after the umask was given back, so the catch block gives it back a second time.
  { label: 'save-private fails because chmod fails', prelude: "def chmod [mode: string, file: string] { error make { msg: 'simulated chmod failure' } }\n", call: "save-private out.json 'content-1'", fails: 'simulated chmod failure' },
  // The refusal comes before the helper sets the umask: a mask set above it would stay.
  { label: 'save-private refuses a directory', before: 'mkdir out.json', call: "save-private out.json 'content-1'", fails: 'is a directory' },
  // The one failure with the restrictive umask still set: only the restore in the catch block gives the caller's umask back.
  { label: 'save-private cannot create the temp file (its directory is missing)', call: "save-private no-such-dir/out.json 'content-1'", fails: 'Directory not found' },
];

describe.skipIf(!suite.nu)('scripts/common.nu: after save-private or dotenv-set, whether it worked or not, the process has its own umask again (GitHub issue #604)', () => {
  for (const c of CASES) {
    test.each(UMASKS)(`1. ${c.label}: a file created next gets the mode its umask gives (umask %s, so %s)`, (umask, probeMode) => {
      const name = `${c.label.replace(/\W+/g, '-')}-${umask}`;
      // The entry catches the error of the call, and then does what any later code of the process does: it creates a file.
      const entry = [c.prelude ?? '', 'source scripts/common.nu', c.before ?? '', `try { ${c.call} } catch {|err| print $"call failed: ($err.json)" }`, "'probe' | save probe.txt", ''].join('\n');
      const run = suite.run(name, { scripts: ['common.nu'], entryName: 'run.nu', entry, umask }, {});
      expect(run.status).toBe(0); // the entry catches the error of the call and goes on
      if (c.fails === undefined) {
        expect(run.output).not.toContain('call failed');
      } else {
        expect(run.output).toContain('call failed');
        expect(run.output).toContain(c.fails);
      }
      expect(suite.file(name, 'probe.txt')).toEqual({ content: 'probe', mode: probeMode });
      if (c.leaves) expect(suite.file(name, c.leaves.file)).toEqual({ content: c.leaves.content, mode: '600' });
    });
  }
});

describe.skipIf(!suite.nu)('scripts/common.nu: chmod 600 is kept as a second line behind the umask (GitHub issue #604)', () => {
  // `umask` is shadowed by a command that changes nothing, so the temp file is made with the umask the shell gave the process (022), and
  // `chmod` is shadowed to log the file's size and mode when it runs. The file then is rw-r--r-- and empty when chmod runs, and the
  // result is rw-------: it is `chmod` that makes the file private here.
  const NO_UMASK = 'def umask [permissions?: string] { "rwxr-xr-x" }\n';
  const CHMOD_LOG =
    'def chmod [mode: string, file: string] { $"($file) ($mode) (open --raw $file | into binary | bytes length) (ls --long $file | get 0.mode)\\n" | save --append chmod.log; ^chmod $mode $file }\n';

  test('2. save-private: when the umask has no effect, the temp file is rw-r--r-- and still empty when chmod runs, and the file ends up rw-------', () => {
    const entry = `${NO_UMASK}${CHMOD_LOG}source scripts/common.nu\nsave-private out.json 'content-1'\n`;
    const run = suite.run('chmod-second-line', { scripts: ['common.nu'], entryName: 'run.nu', entry, umask: '022', readBack: 'chmod.log' }, {});
    expect(run.status).toBe(0);
    expect(run.written).toMatch(/^(?:.+\/)?out\.json\.tmp-[0-9a-f-]+ 600 0 rw-r--r--\n$/);
    expect(suite.file('chmod-second-line', 'out.json')).toEqual({ content: 'content-1', mode: '600' });
  });
});
