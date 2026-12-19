/**
 * Unit tests for the argument checks of the `kubectl_logs` and `kubectl_get_resource_json` plugin tools (GitHub issue
 * #707, OpenSpec change restrict-kubectl-plugin-flags).
 *
 * Both put caller strings into kubectl's argument list: `kubectl_logs` appends `args` after `logs <resource> -n
 * <namespace>`, and both take `resource` as an argument of its own, so a value that starts with `-` was read by kubectl
 * as a flag (`--server`, `--kubeconfig`, `--token`). `executeKubectl` is mocked: a refused call is not passed to the
 * runner, and an allowed call is passed with exactly its arguments.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as base from '../../src/tools/base';
import { kubectlLogs } from '../../src/tools/kubectl-logs';
import { kubectlGetResourceJson } from '../../src/tools/kubectl-get-resource-json';

vi.mock('../../src/tools/base', async () => {
  const actual = await vi.importActual<typeof base>('../../src/tools/base');
  return {
    ...actual,
    executeKubectl: vi.fn(),
  };
});

const mockExecuteKubectl = vi.mocked(base.executeKubectl);

beforeEach(() => {
  mockExecuteKubectl.mockReset();
  mockExecuteKubectl.mockResolvedValue('{"kind":"Pod"}');
});

const logs = (args: unknown) => kubectlLogs.handler({ resource: 'pod/x', namespace: 'ns', args });

/** The call reaches the (mocked) runner once, with exactly the arguments of the tool followed by `args`. */
async function expectLogsPassed(args: string[]): Promise<void> {
  const result = await logs(args);
  expect(result.error, 'the refusal, when the tool refused the call').toBeUndefined();
  expect(mockExecuteKubectl).toHaveBeenCalledTimes(1);
  expect(mockExecuteKubectl).toHaveBeenCalledWith(['logs', 'pod/x', '-n', 'ns', ...args]);
}

/** The call is refused for the element of `args` at `position`, with `error`, and kubectl is not run. */
async function expectLogsRefused(args: string[], position: number, error: string): Promise<void> {
  expect(await logs(args)).toMatchObject({
    success: false,
    error,
    message:
      `kubectl_logs did not run kubectl: argument ${position} of args is not allowed. The only flag the tool allows is --tail.`,
  });
  expect(mockExecuteKubectl).not.toHaveBeenCalled();
}

// The server passes `--tail` and no other flag (the owner's decision of 2026-12-16 on GitHub issue #707).
describe('kubectl_logs: args take no flag but --tail', () => {
  it.each([[[]], [['--tail=200']], [['--tail', '5']], [['app']], [['app', '--tail=5']]])('runs with %j', async (args) => {
    await expectLogsPassed(args);
  });

  it('passes the call of the ingestion job runner, and no args at all', async () => {
    await expectLogsPassed(['--tail=200']);
    mockExecuteKubectl.mockClear();
    expect(await kubectlLogs.handler({ resource: 'pod/x', namespace: 'ns' })).toMatchObject({ success: true });
    expect(mockExecuteKubectl).toHaveBeenCalledWith(['logs', 'pod/x', '-n', 'ns']);
  });

  const refusedLong = [
    '--previous', '--since', '--since-time', '--container', '--timestamps', '--server', '--kubeconfig', '--token', '--as', '--certificate-authority', '--client-certificate', '--cache-dir',
    '--profile-output', '--cluster', '--context', '--user', '--namespace', '--selector', '--follow', '--all-containers',
    '--all-pods', '--insecure-skip-tls-verify', '--insecure-skip-tls-verify-backend', '--help', '--v',
  ];

  it.each(refusedLong)('refuses %s, with its value apart or after =', async (flag) => {
    await expectLogsRefused([flag, 'x'], 0, `Flag '${flag}' is not allowed`);
    await expectLogsRefused(['--tail=5', `${flag}=x`], 1, `Flag '${flag}=...' is not allowed`);
  });

  it.each(['-s', '-n', '-c', '-f', '-l', '-p', '-v', '-h'])('refuses %s, with its value apart or attached', async (flag) => {
    await expectLogsRefused([flag, 'x'], 0, `Flag '${flag}' is not allowed`);
    await expectLogsRefused(['app', `${flag}x`], 1, `Flag '${flag}...' is not allowed`);
  });

  it('refuses a refused flag that follows --tail and its value', async () => {
    await expectLogsRefused(['--tail', '5', '--server=x'], 2, "Flag '--server=...' is not allowed");
  });

  it('refuses a --', async () => {
    await expectLogsRefused(['--', '--server=x'], 0, "Argument 0 is '--', which is not allowed");
  });

  it('refuses --tail as the last argument, because it needs a value', async () => {
    await expectLogsRefused(['--tail'], 0, "Flag '--tail' needs a value");
  });

  it('takes the argument after a flag that takes a value as that value, as kubectl does', async () => {
    await expectLogsPassed(['--tail', '--server=x']);
  });

  it('never repeats a value in a refusal', async () => {
    const result = await logs(['--token=s3cr3t-value']);

    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).not.toContain('s3cr3t-value');
  });

  it.each([['--server=http://x'], [{ 0: '--previous' }], [5]])('refuses args that is not an array (%j)', async (args) => {
    expect(await logs(args)).toMatchObject({
      success: false,
      error: 'Invalid args parameter',
      message: 'kubectl_logs requires args to be an array of strings',
    });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it.each([[5], [null], [['--server=x']]])('refuses an element of args that is not a string (%j)', async (value) => {
    expect(await logs(['app', value])).toMatchObject({ success: false, error: 'Argument 1 is not a string' });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it('describes no flag it refuses', () => {
    const { description, inputSchema } = kubectlLogs.definition;
    const argsDescription = String((inputSchema.properties as Record<string, { description?: string }>).args?.description);

    expect(argsDescription).toContain('--tail');
    expect(argsDescription).toContain('any other flag is refused');
    for (const text of [description, argsDescription]) expect(text).not.toMatch(/--previous|--since|\s-c\b|--container/);
  });
});

/** The two tools that take a resource, each with a call for one. */
const RESOURCE_TOOLS: Array<[string, (resource: unknown) => ReturnType<typeof kubectlLogs.handler>]> = [
  ['kubectl_logs', (resource) => kubectlLogs.handler({ resource, namespace: 'ns' })],
  ['kubectl_get_resource_json', (resource) => kubectlGetResourceJson.handler({ resource, namespace: 'ns' })],
];

describe.each(RESOURCE_TOOLS)('%s: the resource is not a flag', (tool, call) => {
  const refused: unknown[] = [
    '--server=http://127.0.0.1:8099', '--kubeconfig=/dev/stdin', '--token=x', '-s', '-shttp://x',
    '-o=jsonpath-file=/x', '--all-namespaces', '-A', '-', '--', 5, {}, ['pod/x'], true,
  ];

  it.each(refused.map((resource) => [resource]))('refuses %j and does not run kubectl', async (resource) => {
    expect(await call(resource)).toEqual({
      success: false,
      error: 'Invalid resource parameter',
      message: `${tool} did not run kubectl: resource must be a string that does not start with '-', because kubectl would read it as a flag`,
    });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it.each(['my-pod', 'pod/my-pod', 'deployment/my-app', 'cluster.postgresql.cnpg.io/my-db'])('runs for %s', async (resource) => {
    expect(await call(resource)).toMatchObject({ success: true });
    expect(mockExecuteKubectl).toHaveBeenCalledTimes(1);
    expect(mockExecuteKubectl.mock.calls[0]?.[0][1]).toBe(resource);
  });
});

describe('a namespace that starts with - stays the value of -n', () => {
  it('is passed after -n, where kubectl reads it as the namespace', async () => {
    await kubectlGetResourceJson.handler({ resource: 'pod/x', namespace: '--server=x' });

    expect(mockExecuteKubectl).toHaveBeenCalledWith(['get', 'pod/x', '-o', 'json', '-n', '--server=x']);
  });
});
