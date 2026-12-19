/**
 * Unit Test: the runner loads the stub servers' public image into the Kind node before it applies the stubs (GitHub #631)
 *
 * The node pulled node:20-alpine anonymously from Docker Hub, which can answer 429 to a shared CI runner address: the stub
 * pod sat in ErrImagePull and the job failed before any test. load_stub_images_into_kind runs here as it is in the runner
 * (never a copy), under `set -e` like the runner, against the real stub manifests, with recording stubs of docker, kind and
 * sleep first on PATH: nothing is pulled, no cluster is touched and no time passes.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { extractBashFunction } from './_helpers/bash-function';
import { BASH, REPO_ROOT, RUNNER_PATH, Sandbox, bashC, copyCheckout } from './_helpers/cluster-identity-harness';

const RUNNER = fs.readFileSync(RUNNER_PATH, 'utf-8');
const LOAD = 'load_stub_images_into_kind';
const HELM_DIR = 'tests/integration/infrastructure/helm';
const MANIFESTS = fs.readdirSync(path.join(REPO_ROOT, HELM_DIR)).filter((name) => /^stub-.*\.yaml$/.test(name)).map((name) => `${HELM_DIR}/${name}`);
const MARKER = 'the stubs would be applied now';

type Manifest = { spec?: { template?: { spec: { containers: Array<{ image: string }> } } } } | null;
/** The images the stub Deployments run, read with a YAML parser (not with the runner's own reading of them). */
const IMAGES = [
  ...new Set(
    MANIFESTS.flatMap((file) => yaml.loadAll(fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8')) as Manifest[]).flatMap(
      (doc) => doc?.spec?.template?.spec.containers.map((container) => container.image) ?? []
    )
  ),
];
const IMAGE = IMAGES[0];

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('stub-image-preload-test');
  fs.copyFileSync(path.join(sandbox.bin, 'kubectl'), path.join(sandbox.bin, 'sleep'));
});
afterAll(() => sandbox.dispose());

function load(env: Record<string, string>) {
  const script = [
    'log_info() { echo "[INFO] $1"; }; log_warn() { echo "[WARN] $1"; }',
    extractBashFunction(RUNNER, LOAD, RUNNER_PATH),
    LOAD,
    `echo "${MARKER}"`,
  ].join('\n');
  const run = sandbox.newRun({ NLP_MS_TEST_CLUSTER: 'nlp-ms-test', ...env });
  copyCheckout(run.cwd, MANIFESTS);
  const { status, stdout, stderr } = spawnSync(BASH, bashC(script, ['-e']), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status, stdout, stderr, steps: run.calls().map((call) => call.join(' ')) };
}

const INSPECT = `docker image inspect ${IMAGE}`;
const PULL = `docker pull ${IMAGE}`;
const LOAD_IMAGE = `kind load docker-image ${IMAGE} --name nlp-ms-test`;
const ARCHIVE = './tmp/nlp-ms-test/stub-image.tar';
const ABSENT = { STUB_DOCKER_IMAGE_STATUS: '1' };
const PLAIN_LOAD_FAILS = { STUB_KIND_LOAD_IMAGE_STATUS: '1', STUB_DOCKER_ARCH: 'arm64' };
const FALLBACK = ['docker version --format {{.Server.Arch}}', `docker save --platform linux/arm64 -o ${ARCHIVE} ${IMAGE}`, `kind load image-archive ${ARCHIVE} --name nlp-ms-test`];

describe('the runner loads the stub image into the Kind node', () => {
  test('the stub manifests run one public image', () => {
    expect(MANIFESTS).toHaveLength(3);
    expect(IMAGES).toEqual(['node:20-alpine']);
  });

  test.each([
    ['an image already on the host is loaded without a pull', {}, [INSPECT, LOAD_IMAGE], true],
    ['a missing image is pulled, again after a pause when the pull fails', { ...ABSENT, STUB_DOCKER_PULL_FAILURES: '1' }, [INSPECT, PULL, 'sleep 5', PULL, LOAD_IMAGE], true],
    ['a pull that keeps failing is given up after 3 attempts', { ...ABSENT, STUB_DOCKER_PULL_FAILURES: '99' }, [INSPECT, PULL, 'sleep 5', PULL, 'sleep 10', PULL], false],
    ['an image kind cannot load directly is loaded as an archive of this platform', PLAIN_LOAD_FAILS, [INSPECT, LOAD_IMAGE, ...FALLBACK], true],
    ['an image that cannot be saved is not loaded', { ...PLAIN_LOAD_FAILS, STUB_DOCKER_SAVE_STATUS: '1' }, [INSPECT, LOAD_IMAGE, ...FALLBACK.slice(0, 2)], false],
    ['an archive kind cannot load is given up', { ...PLAIN_LOAD_FAILS, STUB_KIND_LOAD_ARCHIVE_STATUS: '1' }, [INSPECT, LOAD_IMAGE, ...FALLBACK], false],
  ])('%s, and the run goes on', (_what, env: Record<string, string>, steps, loaded) => {
    const r = load(env);

    expect(r.status, r.stderr).toBe(0);
    expect(r.steps).toEqual(steps);
    expect(r.stdout).toContain(MARKER);
    // Either the node has the image, or the log says that the node pulls it itself, as before.
    expect(r.stdout.includes(`[INFO] ✅ Stub image ${IMAGE} is in the Kind node`)).toBe(loaded);
    expect(r.stdout.includes('the Kind node pulls it itself')).toBe(!loaded);
  });

  test('the runner calls it on a fresh cluster, before it applies any stub', () => {
    const lines = RUNNER.split('\n');
    const call = lines.findIndex((line) => line.trim() === LOAD);
    const freshCluster = lines.findIndex((line, i) => line === 'if [[ "$SKIP_CLUSTER" != "true" ]]; then' && i < call);
    const reuseCluster = lines.findIndex((line, i) => i > freshCluster && line === 'else');
    const applies = lines.flatMap((line, i) => (line.includes(`kubectl apply -f ${HELM_DIR}/stub-`) ? [i] : []));

    expect(call).toBeGreaterThan(freshCluster);
    expect(freshCluster).toBeGreaterThan(-1);
    expect(reuseCluster).toBeGreaterThan(call);
    expect(applies).toHaveLength(MANIFESTS.length);
    expect(Math.min(...applies)).toBeGreaterThan(call);
  });
});
