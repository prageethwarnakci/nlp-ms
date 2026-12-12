/**
 * Unit Test: the life of the credentials file that `setup aws`, `setup azure` and `setup google` in scripts/crossplane.nu
 * (run by `main apply crossplane --provider aws|azure|google`) hand to kubectl (GitHub issue #553; findings CR-002, CR-003 and
 * CR-005 of the review of PR #580). aws-creds.conf, azure-creds.json and gcp-creds.json are all made and removed by the
 * `remove-after` helper, so the same promises are tested for each of them from one table of cases. The modes and the content
 * of each file are in crossplane-nu-aws-creds.test.ts and crossplane-nu-azure-gcp-creds.test.ts.
 *
 * - A step that fails inside the helper's body (here `chmod`, the step that makes the file private, which runs once the file
 *   exists) leaves no file behind, nothing that needs the file runs (neither the tool that writes the secret into it, az or
 *   gcloud, nor `kubectl create secret`), and the failure reported is the step's own.
 * - The failure the helper raises again is the original one: `nu` exits with the failing tool's exit code. It used to exit 1
 *   whatever the tool returned, and to point at the helper instead of at the step that failed.
 * - A symlink at the path is replaced by a new regular file of mode 0600. The secret is never written through it, so it
 *   cannot survive at the link's target (a file of the user's own, or a new file where the link pointed to), and the link
 *   and the file are gone afterwards.
 *
 * The real scripts/common.nu and scripts/crossplane.nu run in nushell (see _helpers/nu-suite.ts) under umask 022, copied
 * byte for byte into a sandbox project root next to an entry script that calls the function; `sleep` is shadowed (`setup
 * google` waits 5 seconds). Stub `az`, `gcloud` and `kubectl` record every call, and kubectl saves what it saw of each
 * credentials file when it ran. Every secret is a made-up fixture.
 */

import { describe, expect, test } from 'vitest';
import { RECORDING_STUB } from '../ci/_helpers/bash-function';
import type { NuRun } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const SECRET = 'fake-credential-553/aaaa1111bbbb2222';
const FILES = ['aws-creds.conf', 'azure-creds.json', 'gcp-creds.json'];

/** The recording stub with `body` in place of its final `exit 0`. */
const withBody = (body: string): string => RECORDING_STUB.replace(/exit 0\n$/, `${body}\n`);

/**
 * kubectl saves what each credentials file was when it ran, next to the calls file: a copy of what it would read
 * (`$STUB_CALLS.<file>`), the octal mode of that (`.mode`) and whether the path is a symlink or a file (`.type`). It exits
 * with $STUB_KUBECTL_EXIT (default 0), so a test can make it fail. `stat -L -c` is GNU's, `stat -L -f` BSD's.
 */
const KUBECTL_STUB = RECORDING_STUB.replace(
  '\nline=',
  `\nfor f in ${FILES.join(' ')}; do if [ -e "$f" ]; then cp "$f" "$STUB_CALLS.$f"; (stat -L -c %a "$f" 2>/dev/null || stat -L -f %Lp "$f") > "$STUB_CALLS.$f.mode"; if [ -L "$f" ]; then echo link; else echo file; fi > "$STUB_CALLS.$f.type"; fi; done\nline=`
).replace(/exit 0\n$/, 'exit "${STUB_KUBECTL_EXIT:-0}"\n');

/** az answers `account show` with a subscription id and `ad sp create-for-rbac` with a service principal that holds the secret. */
const AZ_STUB = withBody(`case "$*" in
  "account show"*) echo 00000000-0000-0000-0000-000000000553 ;;
  "ad sp create-for-rbac"*) echo '{"clientSecret": "${SECRET}"}' ;;
esac
exit 0`);

/** gcloud writes a key that holds the secret into the file named by the 5th argument of `iam service-accounts keys create`. */
const GCLOUD_STUB = withBody(`case "$*" in
  "iam service-accounts keys create "*) echo '{"private_key": "${SECRET}"}' > "$5" ;;
esac
exit 0`);

const suite = nuSuite('crossplane-nu-credential-file-lifecycle', { az: AZ_STUB, gcloud: GCLOUD_STUB, kubectl: KUBECTL_STUB });

interface Case {
  /** The credentials file the function makes. */
  file: string;
  /** The call (of scripts/crossplane.nu) that makes it. */
  call: string;
  /** The environment that call needs to run without a prompt. */
  env: Record<string, string>;
  /** The start of the call of the tool that writes the secret into the file, when that is not kubectl (az, gcloud). */
  writer?: string[];
}

const CASES: Case[] = [
  { file: 'aws-creds.conf', call: 'setup aws', env: { AWS_ACCESS_KEY_ID: 'AKIAFAKEFIXTURE553X', AWS_SECRET_ACCESS_KEY: SECRET } },
  { file: 'azure-creds.json', call: 'setup azure --skip-login true', env: { AZURE_TENANT: 'fake-tenant-553' }, writer: ['az', 'ad', 'sp', 'create-for-rbac'] },
  { file: 'gcp-creds.json', call: 'setup google', env: { PROJECT_ID: 'fake-project-553' }, writer: ['gcloud', 'iam', 'service-accounts', 'keys', 'create'] },
];

/**
 * Runs `c.call` under umask 022 with `c.env` and `env`. `prelude` goes in front of the `source` lines (a `def` there shadows
 * a command for the scripts), `before` runs just before the call, `files` are seeded into the project root (world-readable).
 */
function run(name: string, c: Case, opts: { prelude?: string; before?: string; env?: Record<string, string>; files?: Record<string, string> } = {}): NuRun {
  const entry = `def sleep [d: duration] {}\n${opts.prelude ?? ''}source scripts/common.nu\nsource scripts/crossplane.nu\n\n${opts.before ?? ''}${c.call}\n`;
  return suite.run(name, { scripts: ['common.nu', 'crossplane.nu'], entryName: 'run.nu', entry, umask: '022', files: opts.files }, { ...c.env, ...opts.env });
}

/** A `chmod` that fails for `file` and is the real one for every other, to be used as a `prelude`. */
const failChmodOf = (file: string): string =>
  `def chmod [mode: string, file: string] { if $file == '${file}' { error make { msg: 'simulated chmod failure' } } else { ^chmod $mode $file } }\n`;

/** What kubectl saw of `file` when it ran: its content, octal mode and type (file or link), or undefined when it did not run or saw nothing. */
function seenByKubectl(name: string, file: string): { content: string; mode: string; type: string } | undefined {
  const content = suite.saved(name, file);
  return content === undefined ? undefined : { content, mode: (suite.saved(name, `${file}.mode`) ?? '').trim(), type: (suite.saved(name, `${file}.type`) ?? '').trim() };
}

/** The `kubectl ... create ...` calls of the run. */
const kubectlCreates = (r: NuRun): string[][] => r.calls.filter(([tool, ...args]) => tool === 'kubectl' && args.includes('create'));

/** The calls of the run that start with `prefix`. */
const callsStartingWith = (r: NuRun, prefix: string[]): string[][] => r.calls.filter((call) => prefix.every((part, i) => call[i] === part));

describe.skipIf(!suite.nu).each(CASES)('scripts/crossplane.nu: `$call` keeps $file for as long as kubectl needs it and no longer (GitHub issue #553)', (c) => {
  test('1. the file kubectl reads is a regular file of mode 0600 that holds the secret, and it is gone afterwards', () => {
    const name = `${c.file}-ok`;
    const r = run(name, c);
    expect(r.status).toBe(0);
    expect(seenByKubectl(name, c.file)).toEqual({ content: expect.stringContaining(SECRET), mode: '600', type: 'file' });
    expect(suite.names(name)).not.toContain(c.file);
    expect(kubectlCreates(r)).toHaveLength(1);
  });

  test('2. when `chmod` fails for the file once it exists, it is removed, nothing writes the secret into it or creates the Secret, and the step\'s own failure is reported', () => {
    const name = `${c.file}-chmod-fails`;
    const r = run(name, c, { prelude: failChmodOf(c.file) });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('simulated chmod failure');
    expect(suite.names(name)).not.toContain(c.file);
    expect(kubectlCreates(r)).toEqual([]);
    expect(c.writer ? callsStartingWith(r, c.writer) : []).toEqual([]);
  });

  test('3. when kubectl fails, `nu` exits with kubectl\'s own exit code, and the file is removed all the same', () => {
    const name = `${c.file}-exit-code`;
    const r = run(name, c, { env: { STUB_KUBECTL_EXIT: '3' } });
    expect(r.status).toBe(3);
    expect(kubectlCreates(r)).toHaveLength(1);
    expect(suite.names(name)).not.toContain(c.file);
  });

  test.each([
    ['a file of the user', { 'target.json': 'content of the user' }],
    ['nothing (a dangling link)', undefined],
  ])('4. a symlink to %s is replaced by a regular 0600 file: the secret never reaches the link\'s target, and link and file are gone afterwards', (_target, files) => {
    const name = `${c.file}-symlink-${files ? 'file' : 'dangling'}`;
    const r = run(name, c, { before: `^ln -s target.json ${c.file}\n`, files });
    expect(r.status).toBe(0);
    expect(suite.file(name, 'target.json')).toEqual(files ? { content: 'content of the user', mode: '644' } : undefined); // untouched, or never created
    expect(seenByKubectl(name, c.file)).toEqual({ content: expect.stringContaining(SECRET), mode: '600', type: 'file' });
    expect(suite.names(name)).not.toContain(c.file);
  });
});
