/**
 * Unit Test: scripts/deploy-dev-complete.sh (`npm run dev:deploy`) runs under macOS's /bin/bash 3.2 (GitHub issue #510)
 *
 * The script is started by `npm run dev:deploy` through its `#!/bin/bash` line, which is bash 3.2 on macOS. Under
 * `set -u`, bash 3.2 treats `"${a[@]}"` of an empty array as an unbound variable, so the script stopped with
 * `KNOWLEDGE_SYNC_FLAGS[@]: unbound variable` just before `helm upgrade` when neither a git token nor ./corporate-ca.pem
 * was present (both arrays are empty then). The other deploy-dev-complete tests run the script with whichever `bash`
 * comes first on PATH (Homebrew bash 5 on a developer machine), where that works, so they never covered it.
 *
 * This test runs the whole script under /bin/bash explicitly, with recording kubectl and helm stubs (as
 * deploy-dev-complete-embeddings.test.ts does), and every key is a made-up fixture. It is skipped when /bin/bash does
 * not exist (it does on macOS and on every Linux distribution that follows the FHS).
 *
 * It also covers GitHub issue #511: under bash 3.2 the EXIT trap of the script runs with status 0 after SIGTERM and SIGHUP, and the
 * pending-restart message (report_unfinished_restart) must still be printed then.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSuiteDir,
  readStubCalls,
  RECORDING_STUB,
  removeSuiteDir,
  writeExecutable,
} from '../ci/_helpers/bash-function';
import { helmUpgradeArgs } from './_helpers/deploy-calls';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCRIPT = fs.readFileSync(
  path.join(REPO_ROOT, 'scripts/deploy-dev-complete.sh'),
  'utf-8'
);
const SYSTEM_BASH = '/bin/bash';
const HAS_SYSTEM_BASH = fs.existsSync(SYSTEM_BASH);

const KNOWLEDGE_SYNC_ENABLED = 'nlp-ms.knowledgeSync.enabled=true';
const CORPORATE_CA_NAME =
  'nlp-ms.corporateCa.configMapName=nlp-ms-corporate-ca';
const UNBOUND = 'unbound variable';
const UNFINISHED_RESTART = 'nlp-ms has not been restarted since';
const MANUAL_RESTART =
  'kubectl --namespace nlp-ms rollout restart deployment/nlp-ms';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'deploy-dev-bash32-tests'); // tmp/ is git-ignored
let suiteDir: string;
let caseCounter = 0;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  const stubs = path.join(suiteDir, 'stubs');
  fs.mkdirSync(stubs);
  writeExecutable(path.join(stubs, 'kubectl'), RECORDING_STUB);
  writeExecutable(path.join(stubs, 'helm'), RECORDING_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

/** A case's project (the script and its sibling stub), its kubeconfig and calls file, the argv and the environment to run the script with. */
function prepareCase(
  extraEnv: Record<string, string>,
  withCorporateCa = false,
  stubsDir = path.join(suiteDir, 'stubs')
) {
  caseCounter += 1;
  const work = path.join(suiteDir, `case-${caseCounter}`);
  const scripts = path.join(work, 'project', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  writeExecutable(path.join(scripts, 'deploy-dev-complete.sh'), SCRIPT);
  writeExecutable(path.join(scripts, 'deploy-stubs-to-dev.sh'), RECORDING_STUB);
  if (withCorporateCa)
    fs.writeFileSync(
      path.join(work, 'project', 'corporate-ca.pem'),
      'DUMMY CA\n'
    );
  const kubeconfig = path.join(work, 'kubeconfig');
  fs.writeFileSync(kubeconfig, '');
  const callsFile = path.join(work, 'calls');
  return {
    work,
    callsFile,
    args: [
      path.join(scripts, 'deploy-dev-complete.sh'),
      '--kubeconfig',
      kubeconfig,
    ],
    env: {
      PATH: `${stubsDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      HOME: work,
      LC_ALL: 'C',
      STUB_CALLS: callsFile,
      AI_PROVIDER: 'deepseek',
      AI_MODEL: 'deepseek-v4-flash',
      AI_PROVIDER_KEY: 'fake-provider-key-510-cccc3333',
      OPENAI_API_KEY: 'fake-openai-key-510-aaaa1111',
      ...extraEnv,
    },
  };
}

/** Run the whole dev deploy script under /bin/bash with `extraEnv` added; `withCorporateCa` puts a ./corporate-ca.pem in its project root. */
function deploy(
  extraEnv: Record<string, string>,
  withCorporateCa = false,
  stubsDir?: string
) {
  const c = prepareCase(extraEnv, withCorporateCa, stubsDir);
  const result = spawnSync(SYSTEM_BASH, c.args, {
    cwd: c.work,
    encoding: 'utf-8',
    env: c.env,
  });
  const calls = readStubCalls(c.callsFile);
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    helmArgs: result.status === 0 ? helmUpgradeArgs(calls, 'nlp-ms-stack') : [],
  };
}

/**
 * Stubs for a deploy that owes a restart (#511): kubectl reports an nlp-ms deployment while the Secret holds no dispatch
 * secret, so select_dispatch_token_secret sets DISPATCH_RESTART_PENDING. `helm` either records and returns, or (hanging)
 * writes its pid to $HELM_STARTED and sleeps, which leaves the script in the window between "Secrets created" and the restart.
 */
function pendingRestartStubs(hangingHelm: boolean): string {
  const stubs = fs.mkdtempSync(path.join(suiteDir, 'stubs-pending-'));
  writeExecutable(
    path.join(stubs, 'kubectl'),
    RECORDING_STUB.replace(
      '\n',
      '\n[ "$*" = "--namespace nlp-ms get deployment nlp-ms --ignore-not-found -o name" ] && echo deployment.apps/nlp-ms\n'
    )
  );
  writeExecutable(
    path.join(stubs, 'helm'),
    hangingHelm
      ? RECORDING_STUB.replace(
          '\n',
          () =>
            '\ncase "$*" in *"upgrade --install nlp-ms-stack"*) echo $$ > "$HELM_STARTED"; exec sleep 30;; esac\n'
        )
      : RECORDING_STUB
  );
  return stubs;
}

/** Start the deploy with a hanging helm, send `signal` to the script once helm runs, and resolve to how it ended. */
async function deployKilledBy(signal: NodeJS.Signals) {
  const started = path.join(suiteDir, `helm-started-${signal}`);
  const c = prepareCase(
    {
      NLP_MS_DISPATCH_TOKEN_SECRET: 'fake-dispatch-secret-511-eeee5555',
      HELM_STARTED: started,
    },
    false,
    pendingRestartStubs(true)
  );
  const child = spawn(SYSTEM_BASH, c.args, { cwd: c.work, env: c.env });
  let output = '';
  child.stdout.on('data', d => (output += d));
  child.stderr.on('data', d => (output += d));
  // 'exit', not 'close': the sleeping helm stub keeps the output pipes open after the script is gone.
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    resolve => child.on('exit', (code, sig) => resolve({ code, signal: sig }))
  );
  const closed = new Promise(resolve => child.on('close', resolve));
  const deadline = Date.now() + 20_000;
  const helmPid = () =>
    fs.existsSync(started) ? Number(fs.readFileSync(started, 'utf-8')) : NaN; // empty until the stub has written its pid
  let end: { code: number | null; signal: string | null };
  try {
    while (Number.isNaN(helmPid()) && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    expect(helmPid(), `helm never started:\n${output}`).not.toBeNaN();
    child.kill(signal);
    end = await exited;
  } finally {
    // Whatever happened above (a wait that timed out, a failed expect), leave no script or sleeping helm stub behind.
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    if (!Number.isNaN(helmPid())) {
      try {
        process.kill(helmPid(), 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await closed;
  }
  return { ...end, output };
}

describe.skipIf(!HAS_SYSTEM_BASH)(
  `deploy-dev-complete.sh under ${SYSTEM_BASH} (macOS: bash 3.2) with empty flag arrays (#510)`,
  () => {
    test('no git token and no corporate-ca.pem: both flag arrays are empty, the script does not stop with an unbound variable and runs helm upgrade', () => {
      const run = deploy({});

      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(0);
      expect(run.helmArgs).not.toContain(KNOWLEDGE_SYNC_ENABLED);
      expect(run.helmArgs).not.toContain(CORPORATE_CA_NAME);
    });

    test('a git token and no corporate-ca.pem: the knowledge sync flags reach helm, the corporate CA flag does not', () => {
      const run = deploy({ NLP_MS_GIT_TOKEN: 'fake-git-token-510-dddd4444' });

      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(0);
      expect(run.helmArgs).toContain(KNOWLEDGE_SYNC_ENABLED);
      expect(run.helmArgs).not.toContain(CORPORATE_CA_NAME);
    });

    test('a corporate-ca.pem and no git token: the corporate CA flag reaches helm, the knowledge sync flags do not', () => {
      const run = deploy({}, true);

      expect(run.output).not.toContain(UNBOUND);
      expect(run.status).toBe(0);
      expect(run.helmArgs).toContain(CORPORATE_CA_NAME);
      expect(run.helmArgs).not.toContain(KNOWLEDGE_SYNC_ENABLED);
    });
  }
);

describe.skipIf(!HAS_SYSTEM_BASH)(
  `the pending-restart message of deploy-dev-complete.sh under ${SYSTEM_BASH} (#511)`,
  () => {
    test.each(['SIGTERM', 'SIGHUP'] as const)(
      'killed by %s while the restart is still due: the message and the manual restart command are printed (bash 3.2 runs the EXIT trap with status 0 then)',
      async signal => {
        const run = await deployKilledBy(signal);

        expect(run.output).toContain(UNFINISHED_RESTART);
        expect(run.output).toContain(MANUAL_RESTART);
        // printed once, and the trap did not change how the script ended (143 / 129)
        expect(run.output.split(UNFINISHED_RESTART).length - 1).toBe(1);
        expect(run.signal).toBe(signal);
      },
      30_000
    );

    test('a run that restarts nlp-ms prints no pending-restart message', () => {
      const run = deploy(
        { NLP_MS_DISPATCH_TOKEN_SECRET: 'fake-dispatch-secret-511-eeee5555' },
        false,
        pendingRestartStubs(false)
      );

      expect(run.status).toBe(0);
      expect(run.output).toContain('Restarting nlp-ms');
      expect(run.output).not.toContain(UNFINISHED_RESTART);
    });

    test('a run that owes no restart prints no pending-restart message', () => {
      const run = deploy({});

      expect(run.status).toBe(0);
      expect(run.output).not.toContain(UNFINISHED_RESTART);
    });
  }
);

describe.skipIf(HAS_SYSTEM_BASH)(
  'deploy-dev-complete.sh under /bin/bash (#510)',
  () => {
    test.skip(`skipped: ${SYSTEM_BASH} does not exist on this machine`, () =>
      undefined);
  }
);
