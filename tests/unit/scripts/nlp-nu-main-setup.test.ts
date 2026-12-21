/**
 * Unit Test: `./nlp.nu setup` works on a clean checkout
 *
 * Two faults stopped it (seen on 2026-12-16):
 *  - it built the root package without installing its dependencies (`eslint: command not found`);
 *  - scripts/kyverno.nu installed the newest Kyverno chart, and Kyverno 1.20 (chart 3.10.0) refuses the
 *    `kyverno.io/v1 ClusterPolicy` files of examples/policies that setup applies next, so nlp-ms was never installed.
 *
 * The real scripts run in nushell with stub tools first on PATH; the tests read the calls the stubs recorded.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RECORDING_STUB } from '../ci/_helpers/bash-function';
import { nlpNuProject } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const REPO_ROOT = path.join(__dirname, '../../..');

/** A RECORDING_STUB that runs `exitLines` instead of its final `exit 0`. */
const stubEndingIn = (exitLines: string) => RECORDING_STUB.replace(/exit 0\n$/, `${exitLines}\n`);

const suite = nuSuite('nlp-nu-main-setup', {
  // `npm ci` exits with $NPM_CI_STATUS; every other npm call succeeds.
  npm: stubEndingIn('[ "$1" = ci ] && exit "${NPM_CI_STATUS:-0}"\nexit 0'),
  // The build tests stop at the first `docker build`, the others at `kind create cluster`: nothing later is under test.
  docker: stubEndingIn('exit 1'),
  kind: stubEndingIn('exit 1'),
  kubectl: RECORDING_STUB,
  // `helm list` prints $HELM_LIST_JSON (no release when unset); `helm upgrade` exits with $HELM_UPGRADE_STATUS.
  helm: stubEndingIn('[ "$1" = list ] && printf %s "${HELM_LIST_JSON:-[]}"\n[ "$1" = upgrade ] && exit "${HELM_UPGRADE_STATUS:-0}"\nexit 0'),
});

/** The npm and docker calls of a run, each as its first three words. */
const buildSteps = (calls: string[][]) =>
  calls.filter(([tool]) => tool === 'npm' || tool === 'docker').map((call) => call.slice(0, 3).join(' '));

const runnerSource = () => fs.readFileSync(path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh'), 'utf-8');

/** The integration runner's `helm upgrade --install kyverno` command, with its continuation lines. */
function runnerKyvernoInstall(): string {
  const call = /^\s*helm upgrade --install kyverno kyverno\/kyverno \\\n(?:.*\\\n)*.*$/m.exec(runnerSource());
  if (!call) throw new Error('run-integration-tests.sh: no `helm upgrade --install kyverno` call');
  return call[0];
}

/** The chart version the integration runner installs Kyverno with. */
function runnerKyvernoVersion(): string {
  const version = /\s--version (\d+\.\d+\.\d+) /.exec(runnerKyvernoInstall());
  if (!version) throw new Error('run-integration-tests.sh: no exact --version on the Kyverno install');
  return version[1];
}

/** A chart version as one number, so that versions compare part by part. */
const chartNumber = (version: string) => version.split('.').reduce((total, part) => total * 1000 + Number(part), 0);

/**
 * The first chart whose Kyverno (1.20) documents Kubernetes 1.36, the version Kind creates here (GitHub #608). It
 * no longer enforces `kyverno.io` policies and refuses to be installed over a release that still holds one.
 */
const FIRST_CHART_FOR_KUBERNETES_136 = '3.10.0';

/** Settings of that chart that switch its refusal off: with one of them, an upgrade would silently stop enforcement. */
const LEGACY_CHECK_OFF = /acknowledgeLegacyPoliciesNotEnforced|legacyPolicyCheck/;

describe.skipIf(!suite.nu)('nlp.nu setup: building the local images', () => {
  test('installs the root dependencies before it builds the image', () => {
    const run = suite.run('build', nlpNuProject(['setup']));

    expect(buildSteps(run.calls), run.output).toEqual(['npm ci', 'npm run build', 'npm pack', 'docker build --file']);
  });

  test('stops when the dependency install fails', () => {
    const run = suite.run('ci-fails', nlpNuProject(['setup']), { NPM_CI_STATUS: '1' });

    expect(run.status, run.output).not.toBe(0);
    expect(buildSteps(run.calls)).toEqual(['npm ci']);
  });

  test('installs and builds nothing with --build-local false', () => {
    const run = suite.run('published-image', nlpNuProject(['setup', '--build-local', 'false']));

    expect(run.calls.map((call) => call.slice(0, 3).join(' ')), run.output).toContain('kind create cluster');
    expect(buildSteps(run.calls)).toEqual([]);
  });
});

describe.skipIf(!suite.nu)('nlp.nu apply kyverno: the chart version', () => {
  /** The value of `--version` on the `helm upgrade` call, or undefined when there is none. */
  const installedVersion = (caseName: string): string | undefined => {
    const run = suite.run(caseName, nlpNuProject(['apply', 'kyverno']));
    const install = run.calls.find(([tool, verb]) => tool === 'helm' && verb === 'upgrade');
    expect(install, run.output).toBeDefined();
    const flag = install?.indexOf('--version') ?? -1;
    return flag < 0 ? undefined : install?.[flag + 1];
  };

  test('is exact, and the one the integration runner installs', () => {
    expect(installedVersion('kyverno-pin')).toBe(runnerKyvernoVersion());
  });

  test('is a release whose documentation lists the Kubernetes version Kind creates', () => {
    expect(chartNumber(installedVersion('kyverno-k8s') ?? '')).toBeGreaterThanOrEqual(chartNumber(FIRST_CHART_FOR_KUBERNETES_136));
  });

  test('still accepts the policy type the sample policies use', () => {
    const dir = path.join(REPO_ROOT, 'examples/policies');
    const legacy = fs.readdirSync(dir).filter((name) => /^apiVersion: kyverno\.io\//m.test(fs.readFileSync(path.join(dir, name), 'utf-8')));
    // Chart 3.10.0 is Kyverno 1.20, which refuses kyverno.io policies: none may come back to the sample policies.
    if (chartNumber(installedVersion('kyverno-legacy') ?? '') >= chartNumber(FIRST_CHART_FOR_KUBERNETES_136)) {
      expect(legacy, 'kyverno.io policies, which the pinned Kyverno refuses').toEqual([]);
    }
  });
});

describe.skipIf(!suite.nu)('nlp.nu apply kyverno: a release that is already installed', () => {
  const applyOver = (caseName: string, chart: string, env: Record<string, string> = {}) =>
    suite.run(caseName, nlpNuProject(['apply', 'kyverno']), { HELM_LIST_JSON: JSON.stringify([{ name: 'kyverno', chart }]), ...env });
  const upgraded = (calls: string[][]) => calls.some(([tool, verb]) => tool === 'helm' && verb === 'upgrade');

  // 3.9.2 sorts after 3.10.0 as text, so this also checks that the parts are compared as numbers.
  test.each(['kyverno-3.10.1', 'kyverno-3.11.0', 'kyverno-4.0.0'])('leaves the newer %s alone and says why', (chart) => {
    const run = applyOver(`newer-${chart}`, chart);

    expect(upgraded(run.calls), run.output).toBe(false);
    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toContain(chart.replace('kyverno-', ''));
  });

  test.each(['kyverno-3.7.2', 'kyverno-3.8.2', 'kyverno-3.9.2', 'kyverno-3.10.0'])('installs over %s', (chart) => {
    const run = applyOver(`not-newer-${chart}`, chart);

    expect(upgraded(run.calls), run.output).toBe(true);
    expect(run.status, run.output).toBe(0);
  });

  test('fails when helm refuses the upgrade, as the chart does over a kyverno.io policy', () => {
    const run = applyOver('refused', 'kyverno-3.8.2', { HELM_UPGRADE_STATUS: '1' });

    expect(upgraded(run.calls), run.output).toBe(true);
    expect(run.status, run.output).not.toBe(0);
  });

  test('neither installer switches off the chart\'s refusal over kyverno.io policies', () => {
    const install = applyOver('legacy-check', 'kyverno-3.8.2').calls.find(([tool, verb]) => tool === 'helm' && verb === 'upgrade');

    expect(install?.join(' ')).not.toMatch(LEGACY_CHECK_OFF);
    expect(runnerKyvernoInstall()).not.toMatch(LEGACY_CHECK_OFF);
  });
});
