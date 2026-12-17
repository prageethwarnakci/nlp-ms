/**
 * Keeps the log of the nlp-ms pod a test is about to replace (GitHub issue #305, OpenSpec change
 * keep-kb-failure-evidence-across-ttl-and-redeploy, design D2).
 *
 * A test that redeploys nlp-ms mid-run (kb-deduplication.test.ts's redeployWithDedupEnv) deletes the pod that served
 * every request before it, and that pod's log goes with it, so a later failure's capture (capture_nlp_ms_pod_log in
 * run-integration-tests.sh) reads only the new pod. Call saveOutgoingPodLogs() before the redeploy and finish() after
 * the rollout: every nlp-ms pod that existed before is followed (`kubectl logs -f`) into
 * `<ISO time>-<pod>.log` in the runner's directory (NLP_MS_REPLACED_POD_LOG_DIR) until it stops, so the requests it
 * served during the rollout are kept too. A pod the rollout did not replace leaves no file: its log is still in the
 * cluster. Step 3b's capture copies the files into the pod-log artifact after its credential screen; the runner
 * removes the directory after that, whatever the result.
 *
 * Evidence only: nothing here throws, prints, or changes what the test does or asserts. Without the runner's
 * directory (a direct vitest run) it does nothing.
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** The directory the integration test runner creates for the run and exports before the tests. */
export const REPLACED_POD_LOG_DIR_ENV = 'NLP_MS_REPLACED_POD_LOG_DIR';

export interface OutgoingPodLogOptions {
  kubeconfig: string;
  namespace?: string;
  /** Label selector of the pods to follow; the nlp-ms server pod by default. */
  selector?: string;
  /** Where to save; NLP_MS_REPLACED_POD_LOG_DIR by default. Nothing is saved unless it is an existing directory. */
  dir?: string;
  kubectl?: string;
  /** How long finish() waits for a replaced pod's follower to end on its own before it stops it. */
  endTimeoutMs?: number;
  /** How long a pod listing may run before it is stopped and reported as timed out. */
  listingTimeoutMs?: number;
}

export interface OutgoingPodLogSave {
  /** Call after the rollout. Resolves once no follower is left running; never rejects. */
  finish(): Promise<void>;
}

// The nlp-ms server drains and exits on SIGTERM (src/mcp/server-main.ts); its pod's grace period is 30 s.
const DEFAULT_END_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
// The listing's own bound is --request-timeout=60s; this only stops a kubectl that ignores it.
const DEFAULT_LISTING_TIMEOUT_MS = 70_000;
const NOTHING_TO_SAVE: OutgoingPodLogSave = { finish: async () => undefined };

interface ListedPod {
  name: string;
  deleting: boolean;
}

interface Follower {
  pod: string;
  file: string;
  child: ChildProcess;
  /** How the follower ended, once it has. */
  ended: Promise<string>;
}

interface Context {
  kubectl: string;
  base: string[];
  namespace: string;
  selector: string;
  dir: string;
  endTimeoutMs: number;
  listingTimeoutMs: number;
}

const now = () => new Date().toISOString();

function append(file: string, line: string): void {
  try {
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // evidence only
  }
}

/** Resolves with the promise's value, or undefined once `ms` have passed; leaves no timer behind. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function listPods(ctx: Context): ListedPod[] | string {
  const result = spawnSync(
    ctx.kubectl,
    [
      ...ctx.base,
      'get',
      'pods',
      '-n',
      ctx.namespace,
      '-l',
      ctx.selector,
      '-o',
      'jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.metadata.deletionTimestamp}{"\\n"}{end}',
      '--request-timeout=60s',
    ],
    { encoding: 'utf-8', timeout: ctx.listingTimeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  // A listing that outlives the bound is stopped (SIGTERM) and reported with the code ETIMEDOUT (GitHub issue #315).
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return `kubectl timed out after ${ctx.listingTimeoutMs / 1000} s`;
  if (result.error) return `kubectl could not run: ${result.error.message}`;
  if (result.status !== 0) {
    const firstLine = (result.stderr ?? '').split('\n').find((line) => line.trim() !== '') ?? '';
    return `kubectl exit ${result.status ?? result.signal}${firstLine ? `: ${firstLine.slice(0, 200)}` : ''}`;
  }
  return (result.stdout ?? '')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [name, deletionTimestamp] = line.split('\t');
      return { name: name.trim(), deleting: Boolean(deletionTimestamp?.trim()) };
    });
}

function follow(ctx: Context, pod: string, stamp: string): Follower {
  const file = path.join(ctx.dir, `${stamp}-${pod}.log`);
  fs.writeFileSync(file, `=== nlp-ms pod ${pod}: log followed from ${now()} because a test is about to replace it ===\n`);
  // The child writes into the file itself, so the follow goes on while the test blocks in execSync.
  const fd = fs.openSync(file, 'a');
  try {
    const child = spawn(ctx.kubectl, [...ctx.base, 'logs', '-f', `pod/${pod}`, '-n', ctx.namespace, '--tail=-1', '--prefix=true'], {
      stdio: ['ignore', fd, fd],
    });
    const ended = new Promise<string>((resolve) => {
      child.once('error', (error) => resolve(`kubectl could not run: ${error.message}`));
      child.once('exit', (code, signal) => resolve(code === null ? `kubectl ended by ${signal}` : `kubectl exit ${code}`));
    });
    return { pod, file, child, ended };
  } finally {
    fs.closeSync(fd);
  }
}

async function stop(follower: Follower): Promise<void> {
  const { child } = follower;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if ((await within(follower.ended, STOP_TIMEOUT_MS)) === undefined) {
    child.kill('SIGKILL');
    await within(follower.ended, STOP_TIMEOUT_MS);
  }
}

async function finishOne(ctx: Context, follower: Follower, stillServing: Set<string>): Promise<void> {
  if (stillServing.has(follower.pod)) {
    // The rollout did not replace this pod (a redeploy that changed nothing): its log is still in the cluster.
    await stop(follower);
    fs.rmSync(follower.file, { force: true });
    return;
  }
  const outcome = await within(follower.ended, ctx.endTimeoutMs);
  if (outcome !== undefined) {
    append(follower.file, `=== nlp-ms pod ${follower.pod}: follow ended (${outcome}) at ${now()} ===`);
    return;
  }
  await stop(follower);
  append(
    follower.file,
    `=== nlp-ms pod ${follower.pod}: still following ${ctx.endTimeoutMs / 1000} s after the rollout: stopped, the log may be incomplete, at ${now()} ===`
  );
}

async function finishAll(ctx: Context, followers: Follower[]): Promise<void> {
  try {
    const after = listPods(ctx);
    // If the listing failed, every pod counts as replaced: keep every file, with the bounded wait.
    const stillServing = new Set(typeof after === 'string' ? [] : after.filter((pod) => !pod.deleting).map((pod) => pod.name));
    await Promise.all(followers.map((follower) => finishOne(ctx, follower, stillServing).catch(() => stop(follower))));
  } catch {
    await Promise.all(followers.map((follower) => stop(follower).catch(() => undefined)));
  }
}

/**
 * Starts following every pod that matches `selector` now, before a redeploy. Returns at once (after one bounded
 * listing); call finish() after the rollout.
 */
export function saveOutgoingPodLogs(options: OutgoingPodLogOptions): OutgoingPodLogSave {
  try {
    const dir = options.dir ?? process.env[REPLACED_POD_LOG_DIR_ENV];
    if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return NOTHING_TO_SAVE;
    const ctx: Context = {
      kubectl: options.kubectl ?? 'kubectl',
      base: [`--kubeconfig=${options.kubeconfig}`],
      namespace: options.namespace ?? 'nlp-ms',
      selector: options.selector ?? 'app.kubernetes.io/name=nlp-ms',
      dir,
      endTimeoutMs: options.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS,
      listingTimeoutMs: options.listingTimeoutMs ?? DEFAULT_LISTING_TIMEOUT_MS,
    };
    const stamp = now().replace(/[:.]/g, '-');
    const pods = listPods(ctx);
    if (typeof pods === 'string') {
      append(
        path.join(dir, `${stamp}-not-listed.log`),
        `=== nlp-ms pods not listed before a redeploy (${pods}): no outgoing pod log was saved, at ${now()} ===`
      );
      return NOTHING_TO_SAVE;
    }
    const followers: Follower[] = [];
    for (const pod of pods) {
      try {
        followers.push(follow(ctx, pod.name, stamp));
      } catch {
        // evidence only: a pod whose file or follower could not be set up is skipped
      }
    }
    return { finish: () => finishAll(ctx, followers) };
  } catch {
    return NOTHING_TO_SAVE;
  }
}
