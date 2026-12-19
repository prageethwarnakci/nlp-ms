/**
 * Unit Test: saveOutgoingPodLogs (tests/integration/tools/helpers/outgoing-pod-log.ts)
 *
 * GitHub issue #305, OpenSpec change keep-kb-failure-evidence-across-ttl-and-redeploy (design D2). A test that
 * replaces the nlp-ms pod mid-run (kb-deduplication.test.ts's redeployWithDedupEnv) follows each outgoing pod's log
 * until that pod stops, into the directory the runner exports as NLP_MS_REPLACED_POD_LOG_DIR; Step 3b's
 * capture_nlp_ms_pod_log publishes those files after its credential screen (pod-log-capture.test.ts). The helper never
 * throws, never prints, and leaves no follower running once finish() has resolved.
 *
 * `kubectl` is a stub (bash) per case: `get pods` answers from pods-<n> (the n-th listing; lines "name|deletionTimestamp"),
 * or never answers when get-hang-<n> exists; `logs -f pod/<name>` prints two lines, then runs until the file stop-<name>
 * exists (the pod stops), prints a last line and exits. No cluster is involved.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { extractBashFunction, writeExecutable } from './_helpers/bash-function';
import {
  REPLACED_POD_LOG_DIR_ENV,
  saveOutgoingPodLogs,
  type OutgoingPodLogOptions,
} from '../../integration/tools/helpers/outgoing-pod-log.js';

const REPO_ROOT = path.join(__dirname, '../../..');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'outgoing-pod-log-tests'); // tmp/ is git-ignored
const SELECTOR = 'app.kubernetes.io/name=nlp-ms';

const stubKubectl = (state: string) => `#!/usr/bin/env bash
state='${state}'
printf "CALL %s\\n" "$*" >> "$state/calls"
for a in "$@"; do
  case "$a" in
    get)
      n=$(( $(cat "$state/get-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$state/get-count"
      if [ -e "$state/get-fail-$n" ]; then echo "error: You must be logged in to the server (Unauthorized)" >&2; exit 1; fi
      if [ -e "$state/get-hang-$n" ]; then while [ -d "$state" ]; do sleep 0.02; done; exit 0; fi
      IFS="," read -r -a pods <<< "$(cat "$state/pods-$n" 2>/dev/null)"
      for p in "\${pods[@]}"; do printf "%s\\t%s\\n" "\${p%%|*}" "\${p#*|}"; done
      exit 0 ;;
    pod/*)
      pod="\${a#pod/}"; echo $$ > "$state/pid-$pod"
      printf "[pod/%s/mcp-server] served request 1\\n[pod/%s/mcp-server] served request 2\\n" "$pod" "$pod"
      while [ ! -e "$state/stop-$pod" ] && [ -d "$state" ]; do sleep 0.02; done # gone with the suite: never outlive it
      printf "[pod/%s/mcp-server] Shutting down nlp-ms MCP server (SIGTERM)...\\n" "$pod"
      exit 0 ;;
  esac
done
echo "stub kubectl: unexpected invocation: $*" >&2
exit 64
`;

let suiteDir: string;
let caseCounter = 0;

beforeAll(() => {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  suiteDir = fs.mkdtempSync(path.join(BASE_DIR, 'run-'));
});

afterAll(() => {
  fs.rmSync(suiteDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(BASE_DIR); // only succeeds when no other run is using it
  } catch {
    // another run's directory is still there
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Case {
  state: string;
  saved: string;
  /** The path of this case's kubectl stub: unique to the case, so a process running it can be found by it. */
  kubectl: string;
  options: OutgoingPodLogOptions;
  /** The pods the n-th `get pods` lists, as "name|deletionTimestamp". */
  listing(n: number, pods: string[]): void;
  failListing(n: number): void;
  /** The n-th `get pods` never answers (an API server that accepts the request and goes quiet). */
  hangListing(n: number): void;
  /** The pod's container stops, so its follower ends. */
  stop(pod: string): void;
  calls(): string[];
  files(): Record<string, string>;
  followerPid(pod: string): number;
}

function newCase(options: Partial<OutgoingPodLogOptions> = {}): Case {
  caseCounter += 1;
  const root = path.join(suiteDir, `case-${caseCounter}`);
  const state = path.join(root, 'state');
  const saved = path.join(root, 'saved');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(saved);
  const kubectl = path.join(root, 'kubectl');
  writeExecutable(kubectl, stubKubectl(state));
  const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');
  return {
    state,
    saved,
    kubectl,
    options: { kubeconfig: 'kc.yaml', dir: saved, kubectl, endTimeoutMs: 10_000, ...options },
    listing: (n, pods) => fs.writeFileSync(path.join(state, `pods-${n}`), pods.join(',')),
    failListing: (n) => fs.writeFileSync(path.join(state, `get-fail-${n}`), ''),
    hangListing: (n) => fs.writeFileSync(path.join(state, `get-hang-${n}`), ''),
    stop: (pod) => fs.writeFileSync(path.join(state, `stop-${pod}`), ''),
    calls: () => read(path.join(state, 'calls')).split('\n').filter(Boolean),
    files: () => Object.fromEntries(fs.readdirSync(saved).sort().map((name) => [name, read(path.join(saved, name))])),
    followerPid: (pod) => Number(read(path.join(state, `pid-${pod}`))),
  };
}

/** Every console method the helper must never call. */
const consoleSpies = () => (['log', 'warn', 'error', 'info'] as const).map((method) => vi.spyOn(console, method));

const isRunning = (pid: number) => {
  // kill(0, 0) signals the caller's own process group, so it would answer "running" for a pid that was never written.
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The processes now running whose command line names `kubectl`, a case's stub path (from `ps`). A stub is found by its
 * path, not by a pid it wrote itself: on a busy machine a hung listing can be stopped at its bound before its bash has
 * run its first line, so there is no pid to read (GitHub issue #697).
 */
function stubProcesses(kubectl: string): string[] {
  const ps = spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf-8' });
  if (ps.error || ps.status !== 0) throw new Error(`ps could not list the processes: ${ps.error?.message ?? ps.stderr}`);
  return ps.stdout.split('\n').filter((line) => line.includes(kubectl));
}

/** Waits (at most `limitMs`) until no process runs the stub; returns the ones still there, none once it has ended. */
async function stubsLeftAfter(kubectl: string, limitMs = 10_000): Promise<string[]> {
  const deadline = Date.now() + limitMs;
  let left = stubProcesses(kubectl);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    left = stubProcesses(kubectl);
  }
  return left;
}

/** Waits until the stub has printed its first lines into the pod's file (the follower is attached). */
async function attached(c: Case, pod: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!Object.values(c.files()).some((text) => text.includes(`[pod/${pod}/mcp-server] served request 2`))) {
    if (Date.now() > deadline) throw new Error(`the follower of ${pod} never wrote`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const HEADER = (pod: string) =>
  new RegExp(`^=== nlp-ms pod ${pod}: log followed from \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z because a test is about to replace it ===$`, 'm');
const ENDED = (pod: string) =>
  new RegExp(`^=== nlp-ms pod ${pod}: follow ended \\(kubectl exit 0\\) at \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z ===$`, 'm');
const FILE_NAME = (pod: string) => new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z-${pod}\\.log$`);

describe('saveOutgoingPodLogs: a pod the redeploy replaced', () => {
  test("follows the pod's whole log until it stops, between a header and a footer, in <ISO time>-<pod>.log", async () => {
    const c = newCase();
    c.listing(1, ['nlp-ms-old|']);
    c.listing(2, ['nlp-ms-new|']);

    const save = saveOutgoingPodLogs(c.options);
    await attached(c, 'nlp-ms-old');
    // The rollout has returned, but the replaced pod is still draining: it stops only while finish() waits.
    const finishing = save.finish();
    await new Promise((resolve) => setTimeout(resolve, 300));
    c.stop('nlp-ms-old');
    await finishing;

    const files = c.files();
    expect(Object.keys(files)).toHaveLength(1);
    const [name, text] = Object.entries(files)[0];
    expect(name).toMatch(FILE_NAME('nlp-ms-old'));
    const lines = text.split('\n');
    expect(lines[0]).toMatch(HEADER('nlp-ms-old'));
    expect(lines.slice(1, 4)).toEqual([
      '[pod/nlp-ms-old/mcp-server] served request 1',
      '[pod/nlp-ms-old/mcp-server] served request 2',
      '[pod/nlp-ms-old/mcp-server] Shutting down nlp-ms MCP server (SIGTERM)...',
    ]);
    expect(lines[4]).toMatch(ENDED('nlp-ms-old'));
    expect(lines.slice(5)).toEqual(['']);
  });

  test('asks kubectl for the pods by the nlp-ms selector, bounded, and follows each one by name with the pod prefix', async () => {
    const c = newCase();
    c.listing(1, ['nlp-ms-old|']);
    c.listing(2, []);

    const save = saveOutgoingPodLogs(c.options);
    c.stop('nlp-ms-old');
    await save.finish();

    const listings = c.calls().filter((call) => call.includes(' get pods '));
    expect(listings).toHaveLength(2);
    for (const call of listings) {
      expect(call).toContain(`CALL --kubeconfig=kc.yaml get pods -n nlp-ms -l ${SELECTOR} -o jsonpath=`);
      expect(call).toContain('{.metadata.deletionTimestamp}');
      expect(call.endsWith(' --request-timeout=60s')).toBe(true);
    }
    expect(c.calls().filter((call) => call.includes(' logs '))).toEqual([
      'CALL --kubeconfig=kc.yaml logs -f pod/nlp-ms-old -n nlp-ms --tail=-1 --prefix=true',
    ]);
  });

  test('a pod that is still listed but being deleted counts as replaced', async () => {
    const c = newCase();
    c.listing(1, ['nlp-ms-old|']);
    c.listing(2, ['nlp-ms-old|2026-12-03T11:41:30Z', 'nlp-ms-new|']);

    const save = saveOutgoingPodLogs(c.options);
    c.stop('nlp-ms-old');
    await save.finish();

    expect(Object.values(c.files())[0]).toMatch(ENDED('nlp-ms-old'));
  });

  test('every pod listed before the redeploy is followed into its own file', async () => {
    const c = newCase();
    c.listing(1, ['nlp-ms-a|', 'nlp-ms-b|']);
    c.listing(2, ['nlp-ms-c|']);

    const save = saveOutgoingPodLogs(c.options);
    c.stop('nlp-ms-a');
    c.stop('nlp-ms-b');
    await save.finish();

    const names = Object.keys(c.files());
    expect(names).toHaveLength(2);
    expect(names.some((name) => FILE_NAME('nlp-ms-a').test(name))).toBe(true);
    expect(names.some((name) => FILE_NAME('nlp-ms-b').test(name))).toBe(true);
  });

  test('a follower that does not end within the bound is stopped, its lines kept, and the footer says so', async () => {
    const c = newCase({ endTimeoutMs: 300 });
    c.listing(1, ['nlp-ms-old|']);
    c.listing(2, ['nlp-ms-new|']);

    const save = saveOutgoingPodLogs(c.options);
    await attached(c, 'nlp-ms-old');
    await save.finish(); // the pod never stops

    const text = Object.values(c.files())[0];
    expect(text).toContain('[pod/nlp-ms-old/mcp-server] served request 2');
    expect(text).toMatch(
      /^=== nlp-ms pod nlp-ms-old: still following 0\.3 s after the rollout: stopped, the log may be incomplete, at \S+Z ===$/m
    );
    expect(isRunning(c.followerPid('nlp-ms-old')), 'no follower outlives finish()').toBe(false);
  });
});

describe('saveOutgoingPodLogs: a redeploy that replaced nothing', () => {
  test('a pod still serving after the rollout has its follower stopped at once and leaves no file', async () => {
    const c = newCase({ endTimeoutMs: 10_000 });
    c.listing(1, ['nlp-ms-same|']);
    c.listing(2, ['nlp-ms-same|']);

    const save = saveOutgoingPodLogs(c.options);
    await attached(c, 'nlp-ms-same');
    const started = Date.now();
    await save.finish();

    expect(Date.now() - started, 'no wait for a pod that keeps running').toBeLessThan(5_000);
    expect(c.files()).toEqual({});
    expect(isRunning(c.followerPid('nlp-ms-same'))).toBe(false);
  });
});

describe('saveOutgoingPodLogs: nothing to save into', () => {
  test.each([
    ['no directory option and no variable', { dir: undefined }],
    ['a directory that does not exist', { dir: '/nonexistent/replaced-pod-logs' }],
  ])('%s: calls nothing and finish() resolves', async (_label, override) => {
    vi.stubEnv(REPLACED_POD_LOG_DIR_ENV, '');
    const c = newCase(override);
    c.listing(1, ['nlp-ms-old|']);

    await saveOutgoingPodLogs(c.options).finish();

    expect(c.calls()).toEqual([]);
    expect(c.files()).toEqual({});
  });

  test(`without a directory option it saves into ${REPLACED_POD_LOG_DIR_ENV}, the runner's directory`, async () => {
    const c = newCase({ dir: undefined });
    vi.stubEnv(REPLACED_POD_LOG_DIR_ENV, c.saved);
    c.listing(1, ['nlp-ms-old|']);
    c.listing(2, []);

    const save = saveOutgoingPodLogs(c.options);
    c.stop('nlp-ms-old');
    await save.finish();

    expect(Object.keys(c.files())).toHaveLength(1);
  });
});

describe('saveOutgoingPodLogs: the cluster or kubectl fails', () => {
  test('the listing before the redeploy fails: one note says no log was saved and why, and nothing is followed', async () => {
    const c = newCase();
    c.failListing(1);

    await saveOutgoingPodLogs(c.options).finish();

    const files = c.files();
    expect(Object.keys(files)).toHaveLength(1);
    expect(Object.keys(files)[0]).toMatch(FILE_NAME('not-listed'));
    expect(Object.values(files)[0]).toMatch(
      /^=== nlp-ms pods not listed before a redeploy \(kubectl exit 1: error: You must be logged in to the server \(Unauthorized\)\): no outgoing pod log was saved, at \S+Z ===\n$/
    );
    expect(c.calls().filter((call) => call.includes(' logs '))).toEqual([]);
  });

  test('the listing after the rollout fails: every followed pod counts as replaced and its file is kept', async () => {
    const c = newCase();
    c.listing(1, ['nlp-ms-old|']);
    c.failListing(2);

    const save = saveOutgoingPodLogs(c.options);
    c.stop('nlp-ms-old');
    await save.finish();

    expect(Object.values(c.files())[0]).toMatch(ENDED('nlp-ms-old'));
  });

  test('kubectl cannot be started: a note, no exception, nothing printed', async () => {
    const printed = consoleSpies();
    const c = newCase({ kubectl: '/nonexistent/kubectl' });

    await expect(saveOutgoingPodLogs(c.options).finish()).resolves.toBeUndefined();

    // Not a timeout (GitHub issue #315): the note keeps saying that kubectl could not run, and why.
    expect(Object.values(c.files())[0]).toMatch(
      /^=== nlp-ms pods not listed before a redeploy \(kubectl could not run: spawnSync \/nonexistent\/kubectl ENOENT\): /
    );
    for (const spy of printed) expect(spy).not.toHaveBeenCalled();
  });

  test('the listing before the redeploy does not answer within its bound: the note says it timed out, and nothing is followed, thrown or printed (GitHub issue #315)', async () => {
    const printed = consoleSpies();
    const c = newCase({ listingTimeoutMs: 300 });
    c.hangListing(1);
    const started = Date.now();

    await expect(saveOutgoingPodLogs(c.options).finish()).resolves.toBeUndefined();

    // Nothing below depends on how fast the stub's bash starts (GitHub issue #697). The bound is the helper's own timer
    // on a call that returns only once the stub has been stopped, and the stub never answers, whether it had run its
    // first line by then or not. So the stub is looked for by its path in the process table, not by a pid it wrote.
    expect(Date.now() - started, 'the listing is stopped at its bound, not the 70 s default').toBeLessThan(10_000);
    const files = c.files();
    expect(Object.keys(files)).toHaveLength(1);
    expect(Object.keys(files)[0]).toMatch(FILE_NAME('not-listed'));
    expect(Object.values(files)[0]).toMatch(
      /^=== nlp-ms pods not listed before a redeploy \(kubectl timed out after 0\.3 s\): no outgoing pod log was saved, at \S+Z ===\n$/
    );
    expect(c.calls().filter((call) => call.includes(' logs '))).toEqual([]);
    expect(await stubsLeftAfter(c.kubectl), 'the kubectl that timed out was stopped').toEqual([]);
    for (const spy of printed) expect(spy).not.toHaveBeenCalled();
  });
});

// The listing test above passes when no stub is left, so this pins that the scan does find a stub that is left: a
// running one is seen at once, before it has written anything, and none once it is stopped.
describe('the check that a stopped kubectl stub is gone', () => {
  test('sees a running stub by its path and sees none once it is stopped', async () => {
    const c = newCase();
    c.hangListing(1);
    const hung = spawn(c.kubectl, ['get'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => hung.once('exit', resolve));
    try {
      expect(stubProcesses(c.kubectl), 'a stub that is running is listed').not.toEqual([]);
      hung.kill('SIGTERM');
      await exited;
      expect(await stubsLeftAfter(c.kubectl)).toEqual([]);
    } finally {
      hung.kill('SIGKILL'); // a no-op once it has exited
    }
  });

  test('says so when ps cannot list the processes, instead of reading it as "no stub left"', () => {
    vi.stubEnv('PATH', '/nonexistent');
    expect(() => stubProcesses('/any/kubectl')).toThrow(/ps could not list the processes/);
  });
});

// The helper is only evidence if the one test that replaces the pod uses it, around the whole replacement, and saves
// where the runner's capture reads.
describe('the redeploy in kb-deduplication.test.ts keeps the outgoing pod log', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'tests/integration/tools/kb-deduplication.test.ts'), 'utf-8');

  test('redeployWithDedupEnv starts the save before `set env` and finishes it in a finally after `rollout status`', () => {
    expect(source).toContain("import { saveOutgoingPodLogs } from './helpers/outgoing-pod-log.js';");
    const start = source.indexOf('async function redeployWithDedupEnv(');
    const body = source.slice(start, source.indexOf('\n    }\n', start));
    const at = (text: string) => {
      const index = body.indexOf(text);
      expect(index, text).toBeGreaterThan(0);
      return index;
    };
    const save = at('const outgoing = saveOutgoingPodLogs({ kubeconfig: KUBECONFIG, namespace: NAMESPACE });');
    const tryStart = at('try {');
    const setEnv = at('set env deployment/');
    const rollout = at('rollout status deployment/');
    const finish = at('} finally {\n        await outgoing.finish();\n      }');
    expect(save).toBeLessThan(tryStart);
    expect(tryStart).toBeLessThan(setEnv);
    expect(setEnv).toBeLessThan(rollout);
    expect(rollout).toBeLessThan(finish);
    expect(finish).toBeLessThan(at('await waitForIngressReady();'));
  });

  test(`the helper's default directory is the one the runner exports, ${REPLACED_POD_LOG_DIR_ENV}`, () => {
    const runner = fs.readFileSync(path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh'), 'utf-8');
    expect(runner.split('\n')).toContain(`export ${REPLACED_POD_LOG_DIR_ENV}`);
    expect(extractBashFunction(runner, 'capture_nlp_ms_pod_log')).toContain(`\${${REPLACED_POD_LOG_DIR_ENV}`);
  });
});
