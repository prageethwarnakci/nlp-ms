/**
 * Integration Test Base Class
 *
 * Provides common functionality for integration tests including:
 * - Automatic namespace lifecycle management
 * - Kubernetes client setup
 * - HTTP client for REST API calls
 * - Common utilities and wait conditions
 */

import { HttpRestApiClient } from './http-client.js';
import * as k8s from '@kubernetes/client-node';

// kubectlStrict() puts the command and kubectl's stderr in the message of the Error it rejects with, cut to these lengths:
// a `kubectl exec` command carries a base64 script, and stderr can be long.
const MAX_COMMAND_CHARS_IN_FAILURE = 500;
const MAX_STDERR_CHARS_IN_FAILURE = 2000;

/**
 * The fields of the error that execSync throws which a failed kubectlStrict() reads. Nothing is known about a thrown value, so
 * every field is `unknown` and is checked before it is used.
 */
interface ExecSyncFailure {
  status?: unknown;
  signal?: unknown;
  code?: unknown;
  stderr?: unknown;
  stdout?: unknown;
}

/**
 * What a failed kubectlStrict() keeps of the error that execSync threw, on the `cause` of the Error it rejects with. It is a
 * summary and not that error, because a test runner prints a `cause` in full, with the whole command, stderr and stdout. The
 * text of stdout is not kept (it can be large or hold a secret, as `get secret -o yaml` does), only its length.
 */
interface KubectlFailureCause {
  status: number | undefined;
  signal: string | undefined;
  code: string | number | undefined;
  /** kubectl's stderr, trimmed and cut as in the message. */
  stderr: string;
  /** The characters that kubectl wrote to stdout before it failed. */
  stdoutLength: number;
}

/** `text` as it is, or its first `maxChars` characters and an ellipsis when it is longer. */
function clip(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/**
 * The message and the `cause` of the Error that kubectlStrict() rejects with. The message names the command as its caller wrote
 * it, why execSync threw (`exit status N`, `signal S` and `error code C`, each when the error has it, joined with ", ": an
 * output overflow has no status, signal SIGTERM and code ENOBUFS) and kubectl's stderr. Stdout's text is in neither.
 */
function describeKubectlFailure(command: string, error: unknown): { message: string; cause: KubectlFailureCause } {
  const { status, signal, code, stderr, stdout }: ExecSyncFailure = typeof error === 'object' && error !== null ? error : {};

  const cause: KubectlFailureCause = {
    status: typeof status === 'number' ? status : undefined,
    signal: typeof signal === 'string' && signal !== '' ? signal : undefined,
    code: typeof code === 'number' || (typeof code === 'string' && code !== '') ? code : undefined,
    stderr: typeof stderr === 'string' ? clip(stderr.trim(), MAX_STDERR_CHARS_IN_FAILURE) : '',
    stdoutLength: typeof stdout === 'string' ? stdout.length : 0,
  };

  const reasons: string[] = [];
  if (cause.status !== undefined) reasons.push(`exit status ${cause.status}`);
  if (cause.signal !== undefined) reasons.push(`signal ${cause.signal}`);
  if (cause.code !== undefined) reasons.push(`error code ${cause.code}`);

  return {
    message:
      `kubectl failed (${reasons.length > 0 ? reasons.join(', ') : `reason unknown: ${clip(String(error), MAX_COMMAND_CHARS_IN_FAILURE)}`}): ` +
      `${clip(command, MAX_COMMAND_CHARS_IN_FAILURE)}\n` +
      `stderr: ${cause.stderr === '' ? '(empty)' : cause.stderr}`,
    cause,
  };
}

/**
 * Run `kubectl --kubeconfig=<KUBECONFIG, or ./kubeconfig-test.yaml> <command>` through the shell and return its stdout.
 * The error that execSync throws (a non-zero exit, a signal, a failure to start, output over the 1 MiB buffer) goes through
 * unchanged. IntegrationTest#kubectl() and #kubectlStrict() both call this, so they cannot differ in kubeconfig, shell or
 * buffer: only in what they do with that error. It does not use `this`, so a method taken off the object and called alone
 * works as it did before this function existed.
 */
async function execKubectl(command: string): Promise<string> {
  const { execSync } = await import('child_process');
  const kubeconfig = process.env.KUBECONFIG || './kubeconfig-test.yaml';

  return execSync(`kubectl --kubeconfig=${kubeconfig} ${command}`, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

export class IntegrationTest {
  public namespace: string = '';
  protected k8sApi: k8s.CoreV1Api;
  public httpClient: HttpRestApiClient;
  private kc: k8s.KubeConfig;

  constructor() {
    // Initialize Kubernetes client with test kubeconfig
    this.kc = new k8s.KubeConfig();
    this.kc.loadFromDefault();
    this.k8sApi = this.kc.makeApiClient(k8s.CoreV1Api);

    // Initialize HTTP client for REST API calls with auth header if configured
    const authToken = process.env.NLP_MS_AUTH_TOKEN;
    const headers: Record<string, string> = {};
    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`;
    }
    this.httpClient = new HttpRestApiClient({ headers });
  }

  /**
   * Create a pod in the test namespace
   */
  async createPod(name: string, spec: k8s.V1PodSpec): Promise<k8s.V1Pod> {
    const pod: k8s.V1Pod = {
      metadata: {
        name,
        namespace: this.namespace,
      },
      spec,
    };

    const response = await this.k8sApi.createNamespacedPod({
      namespace: this.namespace,
      body: pod
    });
    return response;
  }

  /**
   * Wait for a pod to reach a specific condition
   */
  async waitForPodCondition(
    podName: string,
    condition: 'Running' | 'Failed' | 'Succeeded',
    timeoutMs: number = 30000
  ): Promise<k8s.V1Pod> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      try {
        const pod = await this.k8sApi.readNamespacedPod({
          name: podName,
          namespace: this.namespace
        });

        if (pod.status?.phase === condition) {
          return pod;
        }

        // Check for CrashLoopBackOff condition
        if (condition === 'Failed' && pod.status?.containerStatuses) {
          const crashLooping = pod.status.containerStatuses.some(
            (status: any) => status.state?.waiting?.reason === 'CrashLoopBackOff'
          );
          if (crashLooping) {
            return pod;
          }
        }
      } catch (error) {
        // Pod might not exist yet, continue waiting
      }

      await this.sleep(1000); // Wait 1 second before next check
    }

    throw new Error(`Timeout waiting for pod ${podName} to reach condition ${condition}`);
  }

  /**
   * Wait for a deployment to be ready
   */
  async waitForDeploymentReady(deploymentName: string, timeoutMs: number = 60000): Promise<void> {
    const appsV1Api = this.kc.makeApiClient(k8s.AppsV1Api);
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      try {
        const deployment = await appsV1Api.readNamespacedDeployment({
          name: deploymentName,
          namespace: this.namespace
        });

        if (deployment.status?.readyReplicas && deployment.status.readyReplicas > 0) {
          return;
        }
      } catch (error) {
        // Deployment might not exist yet, continue waiting
      }

      await this.sleep(2000); // Wait 2 seconds before next check
    }

    throw new Error(`Timeout waiting for deployment ${deploymentName} to be ready`);
  }

  /**
   * Create a pod with missing ConfigMap dependency for testing
   */
  async createPodWithMissingConfigMap(podName: string): Promise<k8s.V1Pod> {
    const spec: k8s.V1PodSpec = {
      containers: [
        {
          name: 'test-container',
          image: 'nginx:alpine',
          env: [
            {
              name: 'CONFIG_VALUE',
              valueFrom: {
                configMapKeyRef: {
                  name: 'missing-configmap',
                  key: 'config-key',
                },
              },
            },
          ],
        },
      ],
      restartPolicy: 'Always',
    };

    return this.createPod(podName, spec);
  }

  /**
   * Get all pods in the test namespace
   */
  async getPods(): Promise<k8s.V1Pod[]> {
    const response = await this.k8sApi.listNamespacedPod({
      namespace: this.namespace
    });
    return response.items || [];
  }

  /**
   * kubectl with its words as a list (no shell), run without blocking. kubectl() and kubectlStrict() run execSync, which
   * stops every concurrent test of the file until kubectl exits, so each of them spends its own timeout on the others'
   * calls: use this where concurrent tests call kubectl often. Like kubectl() it never throws: it resolves with stdout,
   * and when kubectl failed with what it wrote there before that ('' when nothing).
   * @param words - the kubectl command line without "kubectl" and --kubeconfig
   */
  async kubectlNonBlocking(words: string[]): Promise<string> {
    const { execFile } = await import('child_process');
    const kubeconfig = process.env.KUBECONFIG || './kubeconfig-test.yaml';

    return new Promise((resolve) => {
      execFile('kubectl', [`--kubeconfig=${kubeconfig}`, ...words], { encoding: 'utf8' }, (_error, stdout) =>
        resolve(stdout)
      );
    });
  }

  /**
   * Execute kubectl command using the test kubeconfig
   *
   * Never throws. When kubectl fails (a wrong kubeconfig, an API server that cannot be reached, a denied request, a typo in
   * the command, a missing kubectl binary) it returns what kubectl wrote to stdout before it failed, usually '', and for
   * output over the 1 MiB buffer the text cut off at the buffer, with no error. `--ignore-not-found` does not change that: it
   * only turns "the resource does not exist" into an empty success, and every other failure still comes back as the same ''.
   * So an absence check on the result (`toBe('')`, `toHaveLength(0)`, `toEqual([])`) also passes when kubectl failed, and must
   * use kubectlStrict() instead. Some callers depend on the swallowing (GitHub #634), which is why it is kept.
   * @param command - kubectl command without the "kubectl" prefix
   * @returns stdout from the kubectl command; when it failed, what it wrote to stdout before that ('' when nothing)
   */
  async kubectl(command: string): Promise<string> {
    try {
      // await, so that a rejection of the runner lands in the catch below
      return await execKubectl(command);
    } catch (error: any) {
      // Not only "the resource does not exist": a wrong kubeconfig, an unreachable API server, a denied request, a typo and
      // a missing binary end here too, and --ignore-not-found does not change that. What kubectl wrote to stdout before it
      // failed (usually '') is returned and nothing is raised, which some callers rely on (see the docblock).
      return error.stdout || '';
    }
  }

  /**
   * Execute kubectl command using the test kubeconfig, and reject when kubectl fails
   *
   * Runs the same command line as kubectl() (same kubeconfig, same shell, same 1 MiB output buffer) and resolves with its
   * stdout, which is '' for `--ignore-not-found` on a resource that does not exist. It rejects on a non-zero exit (a missing
   * kubectl binary is exit 127, from the shell), a signal, a failure to start and output over the buffer, so for a read of one
   * resource with `--ignore-not-found` a '' from here means that the API server answered "none". Use it for any assertion
   * whose pass condition is an empty or absent result (`toBe('')`, `toHaveLength(0)`, `toEqual([])`): kubectl() would pass it
   * when kubectl failed (GitHub #634).
   *
   * What "failed" means is the exit status of the shell that runs the command line, and that is kubectl's only when kubectl is
   * the last command the shell runs. If something must follow it, use `&& echo <marker>` or a redirect, never a pipe, `;` or
   * `||`: `logs ... | grep x` and `get ... || true` resolve when kubectl failed. Also, a '' is "kubectl answered with nothing",
   * and for a selector (`logs -l <selector>`) that includes "the selector matches no pod" (exit 0): a read that asserts
   * absence on a selector needs a presence check over the same selector too.
   *
   * The Error's message names the command, the reason (`exit status N`, `signal S`, `error code C`) and kubectl's stderr. Its
   * `cause` is a summary (`status`, `signal`, `code`, the stderr as cut for the message, `stdoutLength`) and not the error that
   * execSync threw: the text of stdout is in neither, because it can be large or hold a secret, and a test runner prints a
   * `cause` in full.
   * @param command - kubectl command without the "kubectl" prefix
   * @returns stdout from the kubectl command
   */
  async kubectlStrict(command: string): Promise<string> {
    try {
      // await, so that a rejection of the runner lands in the catch below
      return await execKubectl(command);
    } catch (error) {
      const { message, cause } = describeKubectlFailure(command, error);
      throw new Error(message, { cause });
    }
  }

  /**
   * Helper to sleep for specified milliseconds
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Sanitize test name for use in Kubernetes resource names
   */
  private sanitizeName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 20); // Limit length for namespace constraints
  }

}