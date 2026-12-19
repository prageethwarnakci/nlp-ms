/**
 * Helpers for the integration tests that call the agentic-tools plugin's `POST /execute` (GitHub #619).
 *
 * The plugin's Service is ClusterIP-only, so a test reaches `/execute` from a pod: by exec into the plugin's own pod (its
 * image has `node`; `runScriptInPluginPod`), or from a throwaway Job pod (plugin-auth.test.ts). The plugin authenticates
 * every `/execute` call with a bearer token (OpenSpec change authenticate-plugin-execute-calls). A token is never read
 * into the test process, never put in a kubectl argument and never printed:
 *  - the script a test passes to `runScriptInPluginPod` runs INSIDE the plugin pod and reads the pod's own
 *    `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN` there (they are the plugin's own configuration, so
 *    the pod always has the same values the plugin enforces);
 *  - the wrapper below replaces any occurrence of either value in each write of the script's output, stdout or stderr, with
 *    `[token]` before it leaves the pod, so even a bug in a test script cannot put one into a log, an assertion message or
 *    a report (a value that the script itself cuts in two writes is not found: the guard is against an accidental print);
 *  - the throwaway Job pods get the worker token from a `secretKeyRef`, which the cluster resolves.
 */

import { execSync } from 'node:child_process';
import { IntegrationTest } from './test-base.js';

export const NAMESPACE = 'nlp-ms';
export const PLUGIN_DEPLOYMENT = 'nlp-ms-agentic-tools';

/**
 * kubectl against the test cluster, from the test process. Unlike IntegrationTest#kubectl it throws when kubectl fails,
 * so a check such as "this ConfigMap does not exist" cannot pass because kubectl itself failed (it can be given stdin).
 * The error message holds the command line, which never holds a token.
 */
export function kubectl(args: string, input?: string): string {
  const kubeconfig = process.env.KUBECONFIG || './kubeconfig-test.yaml';
  try {
    return execSync(`kubectl --kubeconfig=${kubeconfig} ${args}`, {
      encoding: 'utf-8',
      input,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(`kubectl ${args.split(' ').slice(0, 4).join(' ')} failed: ${failure.stderr?.trim() || failure.message}`);
  }
}

/** The JSON a script prints when the plugin pod lacks the credential the script needs (see `runScriptInPluginPod`). */
interface MissingToken {
  missingToken: string;
}

/** The JSON the wrapper prints when the script's process ends having printed nothing (see `runScriptInPluginPod`). */
interface ScriptEnded {
  scriptEnded: number | null;
}

/**
 * Run a Node script inside the agentic-tools plugin pod and parse the JSON it prints. The script is base64-encoded so no
 * quote in it has to survive the host shell.
 *
 * The script runs with these constants, read from the pod's own environment (never from the test process):
 *  - `PLUGIN`: the URL of the plugin's `/execute` on the pod's own loopback;
 *  - `SERVER_TOKEN`: the server credential, `AGENTIC_TOOLS_SERVER_TOKEN` (every tool);
 *  - `WORKER_TOKEN`: the worker credential, `AGENTIC_TOOLS_WORKER_TOKEN` (seven tools, on the knowledge base only).
 * A script sends them as `Authorization: Bearer ...` and never prints them; the wrapper scrubs the output regardless.
 *
 * `options.tokens` names the credentials the script needs (default: the server's). When the pod lacks one of them the
 * call throws an error that names the variable: that is the signature of a cluster whose plugin Deployment does not
 * carry the credentials yet, not of a wrong test. A script that sends no credential (the 401 cases) passes `[]`.
 *
 * A script that leaves no output says why (GitHub #753), instead of one message for every cause. The exec runs through
 * `kubectlStrict`, so a non-zero exit rejects with its exit status and stderr: that covers an exec that failed and a
 * script that died, whose error the wrapper prints to stderr with both tokens replaced (Node's own report of an uncaught
 * error would not be scrubbed). A script whose promise never settles ends the process quietly with exit 0 and nothing
 * printed; the wrapper prints a marker for that, and the call rejects with the exit code. What a call that works returns
 * is unchanged.
 */
export async function runScriptInPluginPod<T>(
  integrationTest: IntegrationTest,
  script: string,
  caller: string,
  options: { tokens?: Array<'server' | 'worker'> } = {}
): Promise<T> {
  const needed = (options.tokens ?? ['server']).map((kind) => (kind === 'server' ? 'SERVER_TOKEN' : 'WORKER_TOKEN'));
  const wrapped = String.raw`
    const SERVER_TOKEN = process.env.AGENTIC_TOOLS_SERVER_TOKEN || '';
    const WORKER_TOKEN = process.env.AGENTIC_TOOLS_WORKER_TOKEN || '';
    const PLUGIN = 'http://127.0.0.1:' + (process.env.PORT || '8080') + '/execute';
    const scrub = (chunk) => [SERVER_TOKEN, WORKER_TOKEN].filter(Boolean).reduce((text, secret) => text.split(secret).join('[token]'), String(chunk));
    const writeOut = process.stdout.write.bind(process.stdout);
    const writeErr = process.stderr.write.bind(process.stderr);
    let printed = false;
    process.stdout.write = (chunk, ...rest) => { printed = true; return writeOut(scrub(chunk), ...rest); };
    process.stderr.write = (chunk, ...rest) => writeErr(scrub(chunk), ...rest);
    process.on('uncaughtException', (error) => {
      process.stderr.write(String((error && error.stack) || error) + '\n');
      process.exit(1);
    });
    process.on('exit', (code) => {
      if (!printed) writeOut(JSON.stringify({ scriptEnded: code }));
    });
    (async () => {
      const missing = { SERVER_TOKEN: 'AGENTIC_TOOLS_SERVER_TOKEN', WORKER_TOKEN: 'AGENTIC_TOOLS_WORKER_TOKEN' };
      for (const name of ${JSON.stringify(needed)}) {
        if (!(name === 'SERVER_TOKEN' ? SERVER_TOKEN : WORKER_TOKEN)) {
          process.stdout.write(JSON.stringify({ missingToken: missing[name] }));
          return;
        }
      }
      ${script}
    })();
  `;
  const encoded = Buffer.from(wrapped, 'utf8').toString('base64');
  let output: string;
  try {
    output = await integrationTest.kubectlStrict(
      `exec -n ${NAMESPACE} deploy/${PLUGIN_DEPLOYMENT} -- node -e "eval(Buffer.from('${encoded}', 'base64').toString('utf8'))"`
    );
  } catch (error) {
    throw new Error(`${caller}: ${(error as Error).message}`, { cause: error });
  }
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error(
      `${caller}: kubectl exec exited 0 and printed nothing, not even the wrapper's marker for a script that ended ` +
        `(the exec stream was cut, or the process was killed before it could write; the stderr of an exit 0 is not kept)`
    );
  }
  const parsed = JSON.parse(trimmed) as T | MissingToken | ScriptEnded;
  if (typeof parsed === 'object' && parsed !== null && 'scriptEnded' in parsed) {
    throw new Error(
      `${caller}: the script ended with exit code ${(parsed as ScriptEnded).scriptEnded} before it printed anything ` +
        `(no error was raised: a promise that never settles lets the process end quietly)`
    );
  }
  if (typeof parsed === 'object' && parsed !== null && 'missingToken' in parsed) {
    throw new Error(
      `${caller}: the plugin pod has no ${(parsed as MissingToken).missingToken} in its environment, so it cannot authenticate ` +
        `(GitHub #619: the chart wires it from the plugin-server-token and plugin-worker-token keys of the nlp-ms-secrets Secret)`
    );
  }
  return parsed as T;
}

/**
 * The URL the release calls the plugin by, as the server's Deployment holds it: `http://` by default, `https://` with
 * `plugins.agentic-tools.tls.enabled` (GitHub #646). A test that calls the plugin from another pod takes it from here
 * rather than writing a scheme itself. (The script of `runScriptInPluginPod` calls the pod's own loopback over HTTP, which
 * the plugin's certificate does not name: it is for installs without TLS.)
 */
export function releasePluginUrl(): string {
  const deployment = JSON.parse(kubectl(`get deployment/nlp-ms -n ${NAMESPACE} -o json`)) as {
    spec: { template: { spec: { containers: Array<{ env?: Array<{ name: string; value?: string }> }> } } };
  };
  const url = deployment.spec.template.spec.containers[0].env?.find((entry) => entry.name === 'KNOWLEDGE_INGESTION_PLUGIN_URL')?.value;
  if (!url) {
    throw new Error('the nlp-ms Deployment holds no KNOWLEDGE_INGESTION_PLUGIN_URL');
  }
  return url;
}

/** Resolves after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls a Job until its `Complete` or `Failed` condition is True and returns that type, so a wrong outcome fails an
 * assertion that can show the Job's log instead of the test timeout.
 */
export async function waitForJobOutcome(jobName: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = JSON.parse(kubectl(`get job/${jobName} -n ${NAMESPACE} -o json`)) as {
      status?: { conditions?: Array<{ type: string; status: string }> };
    };
    const outcome = job.status?.conditions?.find(
      (condition) => (condition.type === 'Complete' || condition.type === 'Failed') && condition.status === 'True'
    );
    if (outcome) return outcome.type;
    await sleep(2000);
  }
  return `neither Complete nor Failed after ${timeoutMs / 1000}s`;
}

/** The Job's pod log, or a note saying why there is none, for assertion messages. */
export function readJobLogs(jobName: string): string {
  try {
    return kubectl(`logs -n ${NAMESPACE} job/${jobName}`);
  } catch (error) {
    return `(no log: ${(error as Error).message})`;
  }
}
