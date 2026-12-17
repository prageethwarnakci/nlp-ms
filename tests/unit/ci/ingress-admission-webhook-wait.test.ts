/**
 * Unit Test: the runner waits for the ingress-nginx admission webhook before it installs the chart (GitHub #627)
 *
 * The API server calls the webhook that validates every Ingress through the Service ingress-nginx-controller-admission, so the chart's Ingress
 * can be refused with "connection refused" although the controller pod is Ready. The runner waited for the pod and then slept a fixed 10 s;
 * on the mirror run of PR #626 (and again on PR #742) `helm upgrade --install nlp-ms` was refused after that sleep and no test ran.
 *
 * wait_for_ingress_admission_webhook and its call line run here as they are in the runner (never a copy), under `set -e` like the runner, with
 * recording stubs of kubectl and sleep first on PATH: no cluster is touched and no time passes. The race itself cannot be made to happen on
 * demand, so these tests pin what the wait does: what it waits for, that it is bounded, that it stops the run when the bound is over and that
 * it does not wait out an error that is not the webhook being down. The Ingress dry run and the endpoint read are the stubs' own answers.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { extractBashFunction } from './_helpers/bash-function';
import { BASH, RUNNER_PATH, Sandbox, bashC } from './_helpers/cluster-identity-harness';

const RUNNER = fs.readFileSync(RUNNER_PATH, 'utf-8');
const WAIT = 'wait_for_ingress_admission_webhook';
const CALL_LINE = RUNNER.split('\n').find((line) => line.trim().startsWith(`${WAIT} ||`));
const HELM_MARKER = 'helm_install_nlp_ms would run now';
const SERVICE = 'ingress-nginx-controller-admission';

/** The API server's answer when the call to the webhook fails for `cause` (the causes below are the real answers of a Kind cluster). */
const refusedBecause = (cause: string) =>
  `Error from server (InternalError): error when creating "STDIN": Internal error occurred: failed calling webhook "validate.nginx.ingress.kubernetes.io": failed to call webhook: Post "https://${SERVICE}.ingress-nginx.svc:443/networking/v1/ingresses?timeout=10s": ${cause}`;

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('ingress-admission-webhook-wait-test');
  fs.copyFileSync(path.join(sandbox.bin, 'kubectl'), path.join(sandbox.bin, 'sleep'));
});
afterAll(() => sandbox.dispose());

/** What the stubs were called with, one entry per call: `sleep <seconds>`, or the tool, its verb and its second word. */
const summary = (call: string[]) => (call[0] === 'sleep' ? `sleep ${call[1]}` : call.slice(0, 3).join(' '));
const GET = 'kubectl get endpoints';
const PROBE = 'kubectl create --dry-run=server';

/** The runner's wait (and the probe it calls) and its call line, then a line standing for the Helm install that follows. */
function runWait(env: Record<string, string>) {
  expect(CALL_LINE, `the runner has no line that starts with "${WAIT} ||"`).toBeDefined();
  const script = [
    'log_info() { echo "[INFO] $1"; }; log_error() { echo "[ERROR] $1"; }',
    extractBashFunction(RUNNER, 'ingress_admission_probe', RUNNER_PATH),
    extractBashFunction(RUNNER, WAIT, RUNNER_PATH),
    CALL_LINE,
    `echo "${HELM_MARKER}"`,
  ].join('\n');
  const run = sandbox.newRun({ INGRESS_WEBHOOK_WAIT_ATTEMPTS: '4', INGRESS_WEBHOOK_POLL_SECONDS: '3', ...env });
  const { status, stdout, stderr } = spawnSync(BASH, bashC(script, ['-e']), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status, stdout, stderr, calls: run.calls(), steps: run.calls().map(summary) };
}

describe('the runner waits for the admission webhook, not for a fixed time', () => {
  test('waits for a ready endpoint, then for the webhook to answer, then lets the install run', () => {
    const r = runWait({ STUB_ENDPOINTS_EMPTY_POLLS: '2', STUB_PROBE_FAILURES: '2', INGRESS_WEBHOOK_WAIT_ATTEMPTS: '10' });

    expect(r.status, r.stderr).toBe(0);
    // Each failed poll sleeps the interval; the probe starts only once the Service has an endpoint.
    expect(r.steps).toEqual([GET, 'sleep 3', GET, 'sleep 3', GET, PROBE, 'sleep 3', PROBE, 'sleep 3', PROBE]);
    // Every kubectl request is cut after 30 s: kubectl's own default is no timeout, which the poll bound could not see through.
    expect(r.calls.find((call) => summary(call) === PROBE)).toEqual(['kubectl', 'create', '--dry-run=server', '--request-timeout=30s', '-n', 'nlp-ms', '-f', '-']);
    expect(r.calls[0].slice(0, 7)).toEqual(['kubectl', 'get', 'endpoints', SERVICE, '-n', 'ingress-nginx', '--request-timeout=30s']);
    // The stub prints kubectl's deprecation warning for the Endpoints API on stderr, as the real one does: it is not part of the address.
    expect(r.stdout).toContain(`[INFO] Service ${SERVICE} has a ready endpoint (10.244.0.7) at poll 3`);
    // Two identical refusals are logged once, when first seen, so one that does not clear shows at poll 1 and not only at the end.
    expect(r.stdout.match(/the webhook does not answer yet: .*connection refused/g)).toHaveLength(1);
    expect(r.stdout).toContain('[INFO] ✅ The ingress-nginx admission webhook answered');
    expect(r.stdout.indexOf('webhook answered')).toBeLessThan(r.stdout.indexOf(HELM_MARKER));
  });

  test('does not wait at all when the endpoint is there and the webhook answers at once', () => {
    const r = runWait({});

    expect(r.status, r.stderr).toBe(0);
    expect(r.steps).toEqual([GET, PROBE]);
    expect(r.stdout).toContain(HELM_MARKER);
  });

  test('stops the run when no endpoint is ready within the bound, and says so', () => {
    const r = runWait({ STUB_ENDPOINTS_EMPTY_POLLS: '1000' });

    expect(r.status).toBe(1);
    // The 4 polls, then a listing of the controller pods (Pending, crash-looping or Ready) for the log.
    expect(r.steps).toEqual([GET, 'sleep 3', GET, 'sleep 3', GET, 'sleep 3', GET, 'kubectl get pods']);
    expect(r.calls.at(-1)?.slice(3).join(' ')).toBe('-n ingress-nginx -l app.kubernetes.io/component=controller --request-timeout=30s');
    expect(r.stdout).toMatch(new RegExp(`\\[ERROR\\] .*${SERVICE}.* no ready endpoint.* 4 polls`));
    expect(r.stdout).not.toContain(HELM_MARKER);
  });

  test('stops the run when the webhook still refuses within the bound, and prints the last error', () => {
    const r = runWait({ STUB_PROBE_FAILURES: '1000' });

    expect(r.status).toBe(1);
    expect(r.steps).toEqual([GET, PROBE, 'sleep 3', PROBE, 'sleep 3', PROBE, 'sleep 3', PROBE]);
    expect(r.stdout).toMatch(/\[ERROR\] .*webhook.* did not answer.* 4 polls/);
    expect(r.stdout).toContain('dial tcp 10.96.37.11:443: connect: connection refused');
    expect(r.stdout).not.toContain(HELM_MARKER);
  });

  test('fails at once when the Endpoints cannot be read, and says why', () => {
    const error = 'Error from server (Forbidden): endpoints "ingress-nginx-controller-admission" is forbidden: User "x" cannot get resource "endpoints"';
    const r = runWait({ STUB_ENDPOINTS_ERROR: error });

    expect(r.status).toBe(1);
    expect(r.steps).toEqual([GET]);
    expect(r.stdout).toContain(`[ERROR] Could not read the Endpoints of Service ${SERVICE}`);
    expect(r.stdout).toContain(error);
    expect(r.stdout).not.toContain(HELM_MARKER);
  });

  // The pinned ingress-nginx manifest has no CA bundle in its webhook configuration: a Job nothing else waits for writes it, and until then the
  // API server's answer is an x509 error. That is the webhook not being ready, not a connection failure, and it clears by itself (checked on a
  // Kind cluster by removing the bundle).
  test('waits out a refusal that is not a connection failure, such as the CA bundle that is not written yet', () => {
    const x509 = refusedBecause('tls: failed to verify certificate: x509: certificate signed by unknown authority');
    const r = runWait({ STUB_PROBE_FAILURES: '2', STUB_PROBE_ERROR: x509 });

    expect(r.status, r.stderr).toBe(0);
    expect(r.steps).toEqual([GET, PROBE, 'sleep 3', PROBE, 'sleep 3', PROBE]);
    expect(r.stdout.match(/the webhook does not answer yet: .*x509: certificate signed by unknown authority/g)).toHaveLength(1);
    expect(r.stdout).toContain(HELM_MARKER);
  });

  // The webhook configuration names a Service port or a Service that is not there: that is not a state that clears, so it stops the run at
  // once although the API server words it as `failed calling webhook` like the refusals above (both answers produced on a Kind cluster by
  // editing the webhook configuration, then restored). Any other `failed calling webhook` answer is waited out within the bound.
  test.each([
    ['a Service port that does not exist', `no service port 9998 found for service "${SERVICE}"`],
    ['a Service that does not exist', 'service "no-such-service" not found'],
  ])('fails at once on a webhook configuration that names %s, without waiting', (_what, cause) => {
    const error = refusedBecause(cause);
    const r = runWait({ STUB_PROBE_FAILURES: '1000', STUB_PROBE_ERROR: error });

    expect(r.status).toBe(1);
    expect(r.steps).toEqual([GET, PROBE]);
    expect(r.stdout).toContain('[ERROR] The webhook configuration names a Service or a Service port that does not exist');
    expect(r.stdout).toContain(error);
    expect(r.stdout).not.toContain(HELM_MARKER);
  });

  // Not the webhook being down: waiting would hide a real error behind the bound, so the first one stops the run.
  test.each([
    ['a namespace that is missing', 'Error from server (NotFound): namespaces "nlp-ms" not found'],
    ['the webhook rejecting the Ingress', 'Error from server (BadRequest): admission webhook "validate.nginx.ingress.kubernetes.io" denied the request: host "x" is already defined'],
  ])('fails at once on %s, without waiting', (_what, error) => {
    const r = runWait({ STUB_PROBE_FAILURES: '1000', STUB_PROBE_ERROR: error });

    expect(r.status).toBe(1);
    expect(r.steps).toEqual([GET, PROBE]);
    expect(r.stdout).toContain(error);
    expect(r.stdout).not.toContain(HELM_MARKER);
  });
});

describe('the call in the runner', () => {
  test('comes after the wait for the controller pod and before the Helm install, with no fixed sleep between them', () => {
    const controller = RUNNER.indexOf('log_info "Waiting for nginx ingress controller..."');
    const call = RUNNER.indexOf(CALL_LINE ?? '<no call line>');
    const helm = RUNNER.indexOf('helm_install_nlp_ms || {');

    expect(controller).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(controller);
    expect(helm).toBeGreaterThan(call);
    expect(RUNNER.slice(controller, helm)).not.toMatch(/^\s*sleep\s/m);
  });
});
