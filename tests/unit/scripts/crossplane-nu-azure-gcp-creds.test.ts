/**
 * Unit Test: the credentials files `setup azure` and `setup google` in scripts/crossplane.nu (run by
 * `main apply crossplane --provider azure|google`) hand to kubectl (GitHub issue #553, found in the review of #548; #527 fixed
 * the same defects for `setup aws`, see crossplane-nu-aws-creds.test.ts).
 *
 * `setup azure` saved the output of `az ad sp create-for-rbac --sdk-auth`, which holds the service principal's clientSecret,
 * to azure-creds.json with the process umask (world-readable under the usual 022). `setup google` had gcloud write the
 * service account's private key to gcp-creds.json, a file whose mode was whatever gcloud made it. Neither file was removed
 * once kubectl had created the Secret from it, nor when az, gcloud or kubectl failed.
 *
 * Now each file is created empty and set to mode 0600 before az or gcloud writes into it (so the secret never exists in a
 * looser file; a file or symlink left at the path is replaced first, see crossplane-nu-credential-file-lifecycle.test.ts),
 * `setup google` sets 0600 again after gcloud returns (in case gcloud replaced the file instead of writing into it), and
 * the file is removed as soon as kubectl is done with it, whether az, gcloud or kubectl worked or not; the failure is still
 * reported. The `.env` lines these two functions append (AZURE_TENANT, PROJECT_ID) are identifiers, not credentials, and
 * are not changed.
 *
 * The real scripts/common.nu and scripts/crossplane.nu run in nushell (see _helpers/nu-suite.ts), copied byte for byte into
 * a sandbox project root next to an entry script that calls the function; `sleep` is shadowed (`setup google` waits 5 seconds).
 * Stub `az`, `gcloud` and `kubectl` record every call. The stubs save what they saw at call time: the mode of the file when az
 * and gcloud start (before they write), and kubectl a copy and the mode of each credentials file. Every key is a made-up fixture.
 */

import { describe, expect, test } from 'vitest';
import { RECORDING_STUB } from '../ci/_helpers/bash-function';
import type { NuRun } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const AZURE_CLIENT_SECRET = 'fake-azure-client-secret-553/aaaa1111';
const GCP_PRIVATE_KEY = 'fake-gcp-private-key-553/bbbb2222';
const SUBSCRIPTION_ID = '00000000-0000-0000-0000-000000000553';

/** Shell that saves the octal mode of `file` (nothing when there is no such file) to `$STUB_CALLS.<out>`; `stat -c` is GNU's, `stat -f` BSD's. */
const saveMode = (file: string, out: string): string => `(stat -c %a ${file} 2>/dev/null || stat -f %Lp ${file}) > "$STUB_CALLS.${out}" 2>/dev/null`;

/** The recording stub with `body` in place of its final `exit 0`. */
const withBody = (body: string): string => RECORDING_STUB.replace(/exit 0\n$/, `${body}\n`);

/**
 * kubectl saves a copy and the mode of each credentials file at call time (`$STUB_CALLS.<file>` and `.<file>.mode`) and fails
 * when STUB_KUBECTL_FAIL is set.
 */
const KUBECTL_STUB = RECORDING_STUB.replace(
  '\nline=',
  `\nfor f in azure-creds.json gcp-creds.json; do if [ -f "$f" ]; then cp "$f" "$STUB_CALLS.$f"; ${saveMode('"$f"', '$f.mode')}; fi; done\nline=`
).replace(/exit 0\n$/, '[ -n "$STUB_KUBECTL_FAIL" ] && exit 1\nexit 0\n');

/**
 * az answers `account show` with a subscription id and `ad sp create-for-rbac` with the service principal JSON, after saving
 * the mode azure-creds.json has at that moment. With STUB_AZ_FAIL set it prints half of the JSON and fails.
 */
const AZ_STUB = withBody(`case "$*" in
  "account show"*) echo ${SUBSCRIPTION_ID} ;;
  "ad sp create-for-rbac"*)
    ${saveMode('azure-creds.json', 'azure-before')}
    if [ -n "$STUB_AZ_FAIL" ]; then printf '{"clientId": "fake-client-553", "clientSecret": "%s' '${AZURE_CLIENT_SECRET}'; exit 1; fi
    printf '{"clientId": "fake-client-553", "clientSecret": "%s", "subscriptionId": "${SUBSCRIPTION_ID}"}\\n' '${AZURE_CLIENT_SECRET}' ;;
esac
exit 0`);

/**
 * gcloud writes the key file the way `gcloud iam service-accounts keys create <file>` does, after saving the mode that file
 * has at that moment. With STUB_GCLOUD_REPLACE set it removes the file first, so the key lands in a new file made with the
 * umask; with STUB_GCLOUD_FAIL set it writes half of the key and fails.
 */
const GCLOUD_STUB = withBody(`case "$*" in
  "iam service-accounts keys create "*)
    out="$5"
    ${saveMode('"$out"', 'gcp-before')}
    [ -n "$STUB_GCLOUD_REPLACE" ] && rm -f "$out"
    if [ -n "$STUB_GCLOUD_FAIL" ]; then printf '{"private_key": "%s' '${GCP_PRIVATE_KEY}' > "$out"; exit 1; fi
    printf '{"type": "service_account", "private_key": "%s"}\\n' '${GCP_PRIVATE_KEY}' > "$out" ;;
esac
exit 0`);

const suite = nuSuite('crossplane-nu-azure-gcp-creds', { az: AZ_STUB, gcloud: GCLOUD_STUB, kubectl: KUBECTL_STUB });

/** Run one call (`setup azure --skip-login true`, `setup google`) of scripts/crossplane.nu under umask 022, with `files` pre-seeded (world-readable). */
const setup = (name: string, call: string, env: Record<string, string>, files?: Record<string, string>): NuRun =>
  suite.run(
    name,
    { scripts: ['common.nu', 'crossplane.nu'], entryName: 'run.nu', entry: `def sleep [d: duration] {}\nsource scripts/common.nu\nsource scripts/crossplane.nu\n\n${call}\n`, umask: '022', files },
    env
  );
const setupAzure = (name: string, env: Record<string, string> = {}, files?: Record<string, string>) => setup(name, 'setup azure --skip-login true', { AZURE_TENANT: 'fake-tenant-553', ...env }, files);
const setupGoogle = (name: string, env: Record<string, string> = {}, files?: Record<string, string>) => setup(name, 'setup google', { PROJECT_ID: 'fake-project-553', ...env }, files);

/** What kubectl saw of `file` when it ran: its content and octal mode, or undefined when kubectl did not run or the file was not there. */
function seenByKubectl(name: string, file: string): { content: string; mode: string } | undefined {
  const content = suite.saved(name, file);
  return content === undefined ? undefined : { content, mode: (suite.saved(name, `${file}.mode`) ?? '').trim() };
}

/** The `kubectl ... create secret generic <secret>` calls of the run, after the tool name. */
const secretCalls = (run: NuRun, secret: string): string[][] => run.calls.filter(([tool, ...args]) => tool === 'kubectl' && args.includes('create') && args.includes(secret)).map((call) => call.slice(1));

describe.skipIf(!suite.nu)('scripts/crossplane.nu: `setup azure` keeps azure-creds.json private and removes it (GitHub issue #553)', () => {
  test('1. the file is mode 0600 before az writes to it and when kubectl reads it, holds the service principal, and is gone afterwards', () => {
    const run = setupAzure('ok');
    expect(run.status).toBe(0);
    expect(suite.saved('ok', 'azure-before')?.trim()).toBe('600');
    const seen = seenByKubectl('ok', 'azure-creds.json');
    expect(seen?.mode).toBe('600');
    expect(seen?.content).toContain(AZURE_CLIENT_SECRET);
    expect(suite.file('ok', 'azure-creds.json')).toBeUndefined();

    const [args] = secretCalls(run, 'azure-creds');
    expect(args).toEqual(expect.arrayContaining(['--namespace', 'crossplane-system', 'secret', 'generic', 'azure-creds', '--from-file', 'creds=./azure-creds.json']));
    expect(run.output).not.toContain(AZURE_CLIENT_SECRET);
  });

  test('2. a world-readable azure-creds.json from an earlier run is replaced by a new 0600 file', () => {
    const run = setupAzure('stale', {}, { 'azure-creds.json': 'stale-content-from-an-earlier-run' });
    expect(run.status).toBe(0);
    expect(suite.saved('stale', 'azure-before')?.trim()).toBe('600');
    const seen = seenByKubectl('stale', 'azure-creds.json');
    expect(seen?.mode).toBe('600');
    expect(seen?.content).toContain(AZURE_CLIENT_SECRET);
    expect(seen?.content).not.toContain('stale-content');
    expect(suite.file('stale', 'azure-creds.json')).toBeUndefined();
  });

  test('3. when kubectl fails the file is removed too and the failure is still reported', () => {
    const run = setupAzure('kubectl-fails', { STUB_KUBECTL_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(secretCalls(run, 'azure-creds')).toHaveLength(1);
    expect(suite.file('kubectl-fails', 'azure-creds.json')).toBeUndefined();
  });

  test('4. when az fails halfway the part of the secret it printed is removed, kubectl is never called and the failure is reported', () => {
    const run = setupAzure('az-fails', { STUB_AZ_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(secretCalls(run, 'azure-creds')).toEqual([]);
    expect(suite.file('az-fails', 'azure-creds.json')).toBeUndefined();
    expect(run.output).not.toContain(AZURE_CLIENT_SECRET);
  });
});

describe.skipIf(!suite.nu)('scripts/crossplane.nu: `setup google` keeps gcp-creds.json private and removes it (GitHub issue #553)', () => {
  test('1. the file is mode 0600 before gcloud writes to it and when kubectl reads it, holds the key, and is gone afterwards', () => {
    const run = setupGoogle('ok');
    expect(run.status).toBe(0);
    expect(suite.saved('ok', 'gcp-before')?.trim()).toBe('600');
    const seen = seenByKubectl('ok', 'gcp-creds.json');
    expect(seen?.mode).toBe('600');
    expect(seen?.content).toContain(GCP_PRIVATE_KEY);
    expect(suite.file('ok', 'gcp-creds.json')).toBeUndefined();

    const [args] = secretCalls(run, 'gcp-creds');
    expect(args).toEqual(expect.arrayContaining(['--namespace', 'crossplane-system', 'secret', 'generic', 'gcp-creds', '--from-file', 'creds=./gcp-creds.json']));
    expect(run.output).not.toContain(GCP_PRIVATE_KEY);
  });

  test('2. a world-readable gcp-creds.json from an earlier run is replaced by a new 0600 file before gcloud writes to it', () => {
    const run = setupGoogle('stale', {}, { 'gcp-creds.json': 'stale-content-from-an-earlier-run' });
    expect(run.status).toBe(0);
    expect(suite.saved('stale', 'gcp-before')?.trim()).toBe('600');
    const seen = seenByKubectl('stale', 'gcp-creds.json');
    expect(seen?.mode).toBe('600');
    expect(seen?.content).not.toContain('stale-content');
    expect(suite.file('stale', 'gcp-creds.json')).toBeUndefined();
  });

  test('3. when gcloud replaces the file instead of writing into it (a new file made with the umask), the file is still 0600 when kubectl reads it', () => {
    const run = setupGoogle('replaced', { STUB_GCLOUD_REPLACE: '1' });
    expect(run.status).toBe(0);
    const seen = seenByKubectl('replaced', 'gcp-creds.json');
    expect(seen?.mode).toBe('600');
    expect(seen?.content).toContain(GCP_PRIVATE_KEY);
    expect(suite.file('replaced', 'gcp-creds.json')).toBeUndefined();
  });

  test('4. when kubectl fails the file is removed too and the failure is still reported', () => {
    const run = setupGoogle('kubectl-fails', { STUB_KUBECTL_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(secretCalls(run, 'gcp-creds')).toHaveLength(1);
    expect(suite.file('kubectl-fails', 'gcp-creds.json')).toBeUndefined();
  });

  test('5. when gcloud fails halfway the part of the key it wrote is removed, kubectl is never called and the failure is reported', () => {
    const run = setupGoogle('gcloud-fails', { STUB_GCLOUD_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(secretCalls(run, 'gcp-creds')).toEqual([]);
    expect(suite.file('gcloud-fails', 'gcp-creds.json')).toBeUndefined();
    expect(run.output).not.toContain(GCP_PRIVATE_KEY);
  });
});
