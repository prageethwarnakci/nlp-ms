/**
 * Integration Test: Plugin System (PRD #343)
 *
 * Verifies the Helm chart creates plugin resources correctly.
 * HTTP/functionality testing is done in M4b/M5 when MCP tools use plugins.
 *
 * The plugin authenticates every POST /execute (GitHub #619, tools/plugin-auth.test.ts), so each call to it below
 * sends the server credential. The in-pod scripts read it from the plugin pod's own AGENTIC_TOOLS_SERVER_TOKEN
 * (runScriptInPluginPod, helpers/plugin-pod.ts): it never reaches this process or the output.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { runScriptInPluginPod } from '../helpers/plugin-pod.js';

interface PluginConfig {
  name: string;
  url: string;
}

/** What the in-pod script reports about one kubectl call with a manifest on stdin. */
interface KubectlStdinSummary {
  invoked: boolean;
  toolSucceeded: boolean;
  error: string | null;
  kind: string | null;
  name: string | null;
  textIsUnchanged: boolean;
  eurosInOutput: number;
  replacementCharacters: number;
}

/**
 * Issue #355 and issue #678: run kubectl with `stdin` through executeKubectl's spawn branch, and summarize the answer inside
 * the plugin pod. `via` says what the script calls:
 * - `runner`: `executeKubectl` of the plugin image (`/app/dist/tools/base.js`) itself. Issue #355 is about how that runner
 *   decodes kubectl's output, and its tests need kubectl to print about 900 KB of non-ASCII text for a manifest on stdin, which
 *   `kubectl_exec_command` can no longer ask for: it runs `get` and `delete` only (issue #670), and neither prints the manifest back.
 * - `tool`: the plugin's `kubectl_exec_command` through its /execute on localhost, the server of the pod.
 *
 * The plugin Service is ClusterIP-only, so, as manage-knowledge.test.ts does for Qdrant, this execs into the
 * plugin's own pod (its image has `node`). The manifest is a ConfigMap whose `data.text` is `euros` € characters; the script
 * compares the output with it there and prints only a summary, so the host never handles the large output. The script is
 * base64-encoded so no quote in it has to survive the host shell.
 */
async function kubectlWithStdinInPluginPod(
  integrationTest: IntegrationTest,
  manifest: { kind: string; name: string; euros: number },
  kubectlArgs: string[],
  via: 'runner' | 'tool'
): Promise<KubectlStdinSummary> {
  const script = `
    const text = '€'.repeat(${manifest.euros});
    const stdin = JSON.stringify({
      apiVersion: 'v1',
      kind: ${JSON.stringify(manifest.kind)},
      metadata: { name: ${JSON.stringify(manifest.name)} },
      data: { text },
    });
    const kubectlArgs = ${JSON.stringify(kubectlArgs)};

    function summarize(invoked, toolSucceeded, output, error) {
      let parsed = {};
      try { parsed = JSON.parse(output); } catch {}
      const seen = output + (error || '');
      process.stdout.write(JSON.stringify({
        invoked,
        toolSucceeded,
        error: error || null,
        kind: parsed.kind || null,
        name: (parsed.metadata && parsed.metadata.name) || null,
        textIsUnchanged: Boolean(parsed.data) && parsed.data.text === text,
        eurosInOutput: output.split('€').length - 1,
        replacementCharacters: seen.split('\\uFFFD').length - 1,
      }));
    }

    if (${JSON.stringify(via)} === 'tool') {
      fetch(PLUGIN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SERVER_TOKEN },
        body: JSON.stringify({
          hook: 'invoke',
          sessionId: 'integration-355',
          payload: { tool: 'kubectl_exec_command', args: { args: kubectlArgs, stdin }, state: {} },
        }),
      })
        .then((r) => r.json())
        .then((r) => {
          const result = r.result || {};
          summarize(r.success === true, result.success === true, result.data || '', result.error);
        });
    } else {
      const { executeKubectl } = require('/app/dist/tools/base.js');
      executeKubectl(kubectlArgs, { stdin }).then(
        (output) => summarize(true, true, output, null),
        (failure) => summarize(true, false, '', failure.message)
      );
    }
  `;
  return runScriptInPluginPod(integrationTest, script, 'kubectlWithStdinInPluginPod');
}

/** What the in-pod script reports about the plugin's vector_search on a scratch collection of the real Qdrant. */
interface SearchCase {
  success: boolean;
  error: string | null;
  labels: string[];
  matchesLegacy: boolean;
  legacyLabels: string[];
}
interface QueryApiSearchSummary {
  setup: string[];
  cases: Record<'defaults' | 'threshold' | 'limit' | 'filter' | 'noneAbove', SearchCase>;
  negative: Record<'missingCollection' | 'wrongDimension', { success: boolean; error: string | null }>;
  cleanup: string | null;
  fatal?: string;
}

/**
 * Issue #379: the plugin's `search` moved from the client's removed `search` call to the Query API
 * (`POST /collections/{name}/points/query`). Inside the plugin pod, as kubectlWithStdinInPluginPod does, this
 * creates a scratch collection through the plugin's own tools (collection_initialize, vector_store: four 4-d points
 * A, B, C, D), then runs vector_search with the defaults, a threshold, a limit, a payload filter and a threshold no
 * point reaches, and runs the same search against Qdrant's legacy `POST /collections/{name}/points/search`, the
 * endpoint the plugin used before. `matchesLegacy` is true when ids, scores and payloads are identical. It also
 * searches a missing collection and with a wrong-size vector, then deletes the collection through Qdrant's REST API.
 */
async function queryApiSearchInPluginPod(integrationTest: IntegrationTest, collection: string): Promise<QueryApiSearchSummary> {
  const script = `
    const COLLECTION = ${JSON.stringify(collection)};
    const plugin = PLUGIN;
    const qdrant = process.env.QDRANT_URL;
    const json = { 'Content-Type': 'application/json' };
    // The server credential goes to the plugin only, never to Qdrant, which shares the json headers below.
    const pluginHeaders = Object.assign({ Authorization: 'Bearer ' + SERVER_TOKEN }, json);
    const ids = {
      A: '00000000-0000-4000-8000-000000000a79',
      B: '00000000-0000-4000-8000-000000000b79',
      C: '00000000-0000-4000-8000-000000000c79',
      D: '00000000-0000-4000-8000-000000000d79',
    };
    const points = [
      { id: ids.A, embedding: [1, 0, 0, 0], payload: { kind: 'x', label: 'A' } },
      { id: ids.B, embedding: [0.9, 0.1, 0, 0], payload: { kind: 'y', label: 'B' } },
      { id: ids.C, embedding: [0, 1, 0, 0], payload: { kind: 'x', label: 'C' } },
      { id: ids.D, embedding: [0.7, 0.7, 0, 0], payload: { kind: 'y', label: 'D' } },
    ];
    const q = [1, 0, 0, 0];

    async function tool(name, args) {
      const r = await fetch(plugin, {
        method: 'POST',
        headers: pluginHeaders,
        body: JSON.stringify({ hook: 'invoke', sessionId: 'integration-379', payload: { tool: name, args, state: {} } }),
      });
      const body = await r.json();
      const result = body.result || {};
      return { success: result.success === true, data: result.data, error: result.error || null };
    }

    // The REST endpoint the plugin's search used before the move to the Query API (client 1.18 called it).
    async function legacySearch(body) {
      const r = await fetch(qdrant + '/collections/' + COLLECTION + '/points/search', {
        method: 'POST',
        headers: json,
        body: JSON.stringify(Object.assign({ vector: q, with_payload: true }, body)),
      });
      const parsed = await r.json();
      if (!r.ok) throw new Error('legacy search HTTP ' + r.status + ': ' + JSON.stringify(parsed));
      return parsed.result.map((p) => ({ id: String(p.id), score: p.score, payload: p.payload || {} }));
    }

    async function compare(args, legacyBody) {
      const got = await tool('vector_search', Object.assign({ collection: COLLECTION, embedding: q }, args));
      const legacy = await legacySearch(legacyBody);
      const data = Array.isArray(got.data) ? got.data : [];
      return {
        success: got.success,
        error: got.error,
        labels: data.map((p) => p.payload && p.payload.label),
        matchesLegacy: JSON.stringify(data) === JSON.stringify(legacy),
        legacyLabels: legacy.map((p) => p.payload && p.payload.label),
      };
    }

    async function main() {
      const summary = { setup: [], cases: {}, negative: {}, cleanup: null };
      try {
        const init = await tool('collection_initialize', { collection: COLLECTION, vectorSize: 4, createTextIndex: false });
        summary.setup.push(init.success ? 'initialized' : 'initialize failed: ' + init.error);
        for (const p of points) {
          const stored = await tool('vector_store', { collection: COLLECTION, id: p.id, embedding: p.embedding, payload: p.payload });
          summary.setup.push(stored.success ? 'stored ' + p.payload.label : 'store failed: ' + stored.error);
        }
        const y = { must: [{ key: 'kind', match: { value: 'y' } }] };
        summary.cases.defaults = await compare({}, { limit: 10, score_threshold: 0.5 });
        summary.cases.threshold = await compare({ limit: 10, scoreThreshold: 0.9 }, { limit: 10, score_threshold: 0.9 });
        summary.cases.limit = await compare({ limit: 2, scoreThreshold: 0.1 }, { limit: 2, score_threshold: 0.1 });
        summary.cases.filter = await compare({ limit: 10, scoreThreshold: 0.1, filter: y }, { limit: 10, score_threshold: 0.1, filter: y });
        summary.cases.noneAbove = await compare({ limit: 10, scoreThreshold: 1.5 }, { limit: 10, score_threshold: 1.5 });
        const missing = await tool('vector_search', { collection: COLLECTION + '-missing', embedding: q });
        summary.negative.missingCollection = { success: missing.success, error: missing.error };
        const wrongSize = await tool('vector_search', { collection: COLLECTION, embedding: [1, 0] });
        summary.negative.wrongDimension = { success: wrongSize.success, error: wrongSize.error };
      } catch (error) {
        summary.fatal = String(error && error.stack ? error.stack : error);
      } finally {
        const r = await fetch(qdrant + '/collections/' + COLLECTION, { method: 'DELETE' }).catch((e) => ({ ok: false, status: String(e) }));
        summary.cleanup = r.ok ? 'deleted' : 'delete failed: ' + r.status;
      }
      process.stdout.write(JSON.stringify(summary));
    }

    main();
  `;
  return runScriptInPluginPod(integrationTest, script, 'queryApiSearchInPluginPod');
}

const RELEASE_NAMESPACE = 'nlp-ms';
/** A Job name nothing creates: reading it is NotFound, and deleting it with --ignore-not-found removes nothing. */
const NO_SUCH_JOB = 'itest-642-no-such-job';

/** One call the in-pod script sends through the plugin's /execute: a tool and its arguments. */
interface PluginCall {
  tool: string;
  args: Record<string, unknown>;
}

/** A kubectl_get_resource_json call: `resource` is a kind or `kind/name`; a cluster-scoped object has no namespace. */
function getResource(args: { resource: string; namespace?: string; field?: string }): PluginCall {
  return { tool: 'kubectl_get_resource_json', args };
}

/**
 * Issue #642: what the chart's ServiceAccount is asked to do through the plugin, by call id. The first five are calls
 * the server itself makes (S2, S3 and S4, S6, S8 and S12 in the call-site survey of the OpenSpec change
 * narrow-plugin-clusterrole, design.md), which the default rules permit; the read of the absent Job ends NotFound
 * because `get` on Jobs is authorized. The last five are calls the server never makes, which the default rules refuse.
 */
const ACCOUNT_CALLS = {
  listPods: getResource({ resource: 'pods', namespace: RELEASE_NAMESPACE }), // S3, S4
  deleteMissingJob: {
    // S6, with the arguments of the ingest cancel path (src/core/knowledge-ingestion-job.ts)
    tool: 'kubectl_exec_command',
    args: {
      args: ['delete', `job/${NO_SUCH_JOB}`, '-n', RELEASE_NAMESPACE, '--ignore-not-found=true', '--wait=false'],
    },
  },
  getKubeSystemNamespace: getResource({ resource: 'namespace/kube-system', field: 'metadata' }), // S12
  getVersion: { tool: 'kubectl_version', args: {} }, // S8
  getMissingJob: getResource({ resource: `job/${NO_SUCH_JOB}`, namespace: RELEASE_NAMESPACE }), // S2
  readSecrets: getResource({ resource: 'secrets', namespace: RELEASE_NAMESPACE }),
  readConfigMaps: getResource({ resource: 'configmaps', namespace: RELEASE_NAMESPACE }),
  listPodsInKubeSystem: getResource({ resource: 'pods', namespace: 'kube-system' }),
  listJobs: getResource({ resource: 'jobs.batch', namespace: RELEASE_NAMESPACE }),
  getDefaultNamespace: getResource({ resource: 'namespace/default' }),
};

/** How one plugin tool call ended. The script classifies the tool's error text and reports neither it nor the data. */
type ToolOutcome = 'ok' | 'forbidden' | 'notFound' | 'other';

/** What the script reports: whether /execute answered every call with a success envelope, and how each call ended. */
interface AccountOutcomes<Id extends string> {
  invoked: boolean;
  outcomes: Record<Id, ToolOutcome>;
}

/**
 * Issue #642: make each of `calls` through the plugin's /execute from inside the plugin pod, so that kubectl runs as
 * the pod's own ServiceAccount (the chart's account), and report only how each call ended.
 *
 * With the wildcard ClusterRole a Secret or ConfigMap read succeeds and returns its contents, so the script keeps one
 * classification per call and nothing else: 'ok' when the tool succeeded, 'forbidden' or 'notFound' when its error text
 * carries the API server's Forbidden or NotFound status, and 'other' for any other end, including a request to /execute
 * that fails. `callPluginTool` is the only place the script sends a request to /execute.
 */
async function accountOutcomesInPluginPod<Id extends string>(
  integrationTest: IntegrationTest,
  calls: Record<Id, PluginCall>
): Promise<AccountOutcomes<Id>> {
  const script = `
    const calls = ${JSON.stringify(calls)};
    const plugin = PLUGIN;

    async function callPluginTool(tool, args) {
      try {
        const response = await fetch(plugin, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SERVER_TOKEN },
          body: JSON.stringify({ hook: 'invoke', sessionId: 'integration-642', payload: { tool, args, state: {} } }),
        });
        const body = await response.json();
        const result = body.result || {};
        const errorText = String(result.error || '');
        let outcome = 'other';
        if (result.success === true) outcome = 'ok';
        else if (errorText.includes('Forbidden')) outcome = 'forbidden';
        else if (errorText.includes('NotFound')) outcome = 'notFound';
        return { invoked: body.success === true, outcome };
      } catch {
        return { invoked: false, outcome: 'other' };
      }
    }

    async function main() {
      const summary = { invoked: true, outcomes: {} };
      for (const [id, call] of Object.entries(calls)) {
        const answer = await callPluginTool(call.tool, call.args);
        summary.invoked = summary.invoked && answer.invoked;
        summary.outcomes[id] = answer.outcome;
      }
      process.stdout.write(JSON.stringify(summary));
    }

    main();
  `;
  return runScriptInPluginPod(integrationTest, script, 'accountOutcomesInPluginPod');
}

/** The Deployment of the agentic-tools plugin in the test release. */
const PLUGIN_DEPLOYMENT = 'deploy/nlp-ms-agentic-tools';

/** The three spellings of a global flag that takes a value, here the namespace: `-n <ns>`, `--namespace <ns>` and `--namespace=<ns>`. */
const NAMESPACE_FLAGS = [['-n', RELEASE_NAMESPACE], ['--namespace', RELEASE_NAMESPACE], [`--namespace=${RELEASE_NAMESPACE}`]];

/** The two spellings of the help flag. */
const HELP_FLAGS = ['--help', '-h'];

/** The error of a call the guard refuses for its command: `exec`, `port-forward`, `proxy` or `cp` (kubectl-guard.ts). */
function refusedCommandError(command: string): string {
  return `Command '${command}' is not allowed`;
}

/** The error of a call the guard refuses for a flag it does not allow (kubectl-guard.ts). */
function refusedFlagError(flag: string): string {
  return `Flag '${flag}' is not allowed`;
}

/**
 * Issue #645 (OpenSpec change fix-kubectl-exec-denylist-flag-bypass): the calls that must be refused, each with the error
 * it comes back with. The first six put a refused command behind a global flag with a value. Behind the two-token
 * spellings (`-n nlp-ms`, `--namespace nlp-ms`) the old scan skipped the flag, took its value (`nlp-ms`) for the command
 * and passed the call on to kubectl; `--namespace=nlp-ms` is one token, which it skipped whole, so that call was refused
 * already. `exec` is asked behind each spelling of the flag with the harmless `true` as its command, in the plugin's own
 * pod; `port-forward`, `proxy` and `cp` are asked behind `-n` with `--help`, so that, if a guard passed them on, kubectl would
 * print their usage and run nothing, where a real port-forward or proxy would stay up for the tool's whole 30 s timeout;
 * on the committed guard they are refused and kubectl is not started.
 *
 * The last two start with a help flag that has no value (review finding CR-001). kubectl's lookup of the command takes such
 * a flag for one that takes the next argument as its value, and a later `--help=false` cancels the help. So `--help get
 * exec --help=false ...` is the command `get` to a reader that takes the help flag for one with no value. In an
 * observation with kubectl v1.36.0 and v1.36.1 against a dead server (design.md, Live check S1), the same call with an
 * unknown flag inserted before the `--` ended with `See 'kubectl exec --help' for usage`, which names the command kubectl
 * had selected: `exec`. Since issue #707 the guard refuses a help flag wherever it stands, like every flag not on its list.
 */
const REFUSED_BEHIND_A_FLAG = [
  ...NAMESPACE_FLAGS.map((flag) => ({
    args: [...flag, 'exec', PLUGIN_DEPLOYMENT, '--', 'true'],
    error: refusedCommandError('exec'),
  })),
  ...['port-forward', 'proxy', 'cp'].map((command) => ({
    args: ['-n', RELEASE_NAMESPACE, command, '--help'],
    error: refusedCommandError(command),
  })),
  ...HELP_FLAGS.map((flag) => ({
    args: [flag, 'get', 'exec', '--help=false', '-n', RELEASE_NAMESPACE, PLUGIN_DEPLOYMENT, '--', 'true'],
    error: refusedFlagError(flag),
  })),
];

/**
 * The calls that must run, each with whether its output lists the plugin's own pod. The first has a flag in front of its
 * command, which the old scan let through as well. The second names a pod `exec` after an allowed command, which is an
 * object and not a command: no such pod exists, and `--ignore-not-found` turns kubectl's NotFound into an empty answer.
 */
const RUN_WITH_A_FLAG = [
  { args: ['-n', RELEASE_NAMESPACE, 'get', 'pods', '-o', 'name'], listsPluginPod: true },
  { args: ['-n', RELEASE_NAMESPACE, 'get', 'pods', 'exec', '--ignore-not-found'], listsPluginPod: false },
];

/**
 * Issue #670 (OpenSpec change restrict-kubectl-exec-command-to-get-and-delete): calls whose command is neither `get` nor
 * `delete`, each with the command the refusal names. The tool refuses a command that is not one of the two, and before that
 * change it passed every word but four. The calls are read-only or end at kubectl's own error, so that a run against the old
 * guard, which passes each of them to kubectl, changes nothing in the cluster or in the pod: `config view` and `plugin list`
 * print what kubectl has, `auth whoami` asks the API server who the account is, `run` stops at its client-side dry run,
 * `describe` reads pods the account may list, and `attach`, `scale` and `edit` name an object that does not exist or one the
 * account may not read (`edit` has no stdin: with one, the editor of the image ran a command of the caller's, observed
 * 2026-12-16). `GET` is `get` in another letter case, which kubectl does not know as a command.
 */
const REFUSED_OTHER_COMMANDS = [
  { args: ['config', 'view'], command: 'config' },
  { args: ['-n', RELEASE_NAMESPACE, 'config', 'view'], command: 'config' },
  { args: ['plugin', 'list'], command: 'plugin' },
  { args: ['auth', 'whoami'], command: 'auth' },
  { args: ['run', 'probe-670', '--image=busybox', '--dry-run=client', '-o', 'yaml'], command: 'run' },
  { args: ['attach', 'no-such-pod-670', '-n', RELEASE_NAMESPACE], command: 'attach' },
  { args: ['describe', 'pods', '-n', RELEASE_NAMESPACE], command: 'describe' },
  { args: ['scale', 'deployment/no-such-670', '--replicas=1', '-n', RELEASE_NAMESPACE], command: 'scale' },
  { args: ['edit', 'deployment/nlp-ms-agentic-tools', '-n', RELEASE_NAMESPACE], command: 'edit' },
  { args: ['GET', 'pods', '-n', RELEASE_NAMESPACE], command: 'GET' },
].map(({ args, command }) => ({ args, error: refusedCommandError(command) }));

/**
 * Issue #670: the calls that must run, the shapes the server sends (the Job's status and cancel) and the two spellings of the
 * namespace flag before the command. Each ends in the tool's success: `delete` of a Job that does not exist is a success with
 * `--ignore-not-found`, and the first call lists the plugin's own pod.
 */
const RUN_GET_AND_DELETE = [
  { args: ['get', 'pods', '-n', RELEASE_NAMESPACE, '-o', 'name'], listsPluginPod: true },
  { args: ['-n', RELEASE_NAMESPACE, 'get', 'pods', '-o', 'name'], listsPluginPod: true },
  { args: ['delete', `job/${NO_SUCH_JOB}`, '-n', RELEASE_NAMESPACE, '--ignore-not-found=true', '--wait=false'], listsPluginPod: false },
  { args: ['--namespace', RELEASE_NAMESPACE, 'delete', `job/${NO_SUCH_JOB}`, '--ignore-not-found=true', '--wait=false'], listsPluginPod: false },
];

/** What the script reports about one call; `args` is echoed so that a failed match names the call it is about. */
interface KubectlExecAnswer {
  args: string[];
  invoked: boolean;
  toolSucceeded: boolean;
  error: string | null;
  listsPluginPod: boolean;
}

/**
 * Issue #645: send each of `calls`, one after the other, as the `args` of the plugin's kubectl_exec_command through its
 * /execute from inside the plugin pod (as accountOutcomesInPluginPod does), and report how the tool answered each, in
 * order. `invoked` is whether /execute answered with a success envelope, `toolSucceeded` whether the tool did, `error`
 * its error text, and `listsPluginPod` whether its output has the plugin's own pod as a `pod/<name>` line, which is what
 * `get pods -o name` prints. A request that fails, or an answer that is not JSON, ends as `invoked: false` with the
 * failure as `error`. The output itself is not reported.
 */
async function kubectlExecAnswersInPluginPod(
  integrationTest: IntegrationTest,
  calls: string[][]
): Promise<{ answers: KubectlExecAnswer[] }> {
  const script = `
    const calls = ${JSON.stringify(calls)};
    const plugin = PLUGIN;

    async function ask(args) {
      try {
        const response = await fetch(plugin, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SERVER_TOKEN },
          body: JSON.stringify({
            hook: 'invoke',
            sessionId: 'integration-645',
            payload: { tool: 'kubectl_exec_command', args: { args }, state: {} },
          }),
        });
        const body = await response.json();
        const result = body.result || {};
        const printed = String(result.data || '').split('\\n');
        return {
          args,
          invoked: body.success === true,
          toolSucceeded: result.success === true,
          error: result.error || null,
          listsPluginPod: printed.some((line) => line.startsWith('pod/nlp-ms-agentic-tools-')),
        };
      } catch (failure) {
        return { args, invoked: false, toolSucceeded: false, error: String(failure), listsPluginPod: false };
      }
    }

    async function main() {
      const answers = [];
      for (const args of calls) answers.push(await ask(args));
      process.stdout.write(JSON.stringify({ answers }));
    }

    main();
  `;
  return runScriptInPluginPod(integrationTest, script, 'kubectlExecAnswersInPluginPod');
}

/**
 * Issue #657 (OpenSpec change run-plugin-kubectl-without-a-shell): Job names that a shell replaces before kubectl sees
 * them. Each is a plain single-quoted string, which nothing in TypeScript expands, and travels to the plugin as JSON
 * data. In double quotes a shell turns `$(whoami)` and the backtick pair into the output of `whoami`, and `$HOME` into the
 * home directory.
 */
const NAMES_A_SHELL_EXPANDS = ['$(whoami)', '`whoami`', '$HOME'];

/** `text` with each character that a regular expression reads as syntax escaped, so `$`, `(`, `)` and `.` match themselves. */
function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * kubectl's own wording for a Job it was asked for as `name`: the line of a read that ends NotFound
 * (`Error from server (NotFound): jobs.batch "<name>" not found`) or Forbidden (`... jobs.batch "<name>" is forbidden: ...`)
 * has `jobs.batch "<name>"` and a space. The tool's error also echoes the command line, which holds `name` whatever the
 * runner does with it, so this is the part of the text that shows what kubectl received.
 */
function kubectlNamesJob(name: string): RegExp {
  return new RegExp(escapeRegExp(`jobs.batch "${name}" `));
}

/** What the script reports about one call; `name` is echoed so that a failed match names the call it is about. */
interface JobNameAnswer {
  name: string;
  invoked: boolean;
  toolSucceeded: boolean;
  error: string | null;
}

/**
 * Issue #657: ask the plugin's kubectl_get_resource_json for `job/<name>` in the release namespace, once for each of
 * `names`, through its /execute from inside the plugin pod (as kubectlExecAnswersInPluginPod does), and report how the
 * tool answered each, in order. `invoked` is whether /execute answered with a success envelope, `toolSucceeded` whether the
 * tool did, and `error` its error text; a request that fails ends as `invoked: false` with the failure as `error`. The
 * names are data (JSON.stringify) in the script, never text of the template literal that builds it, and the script joins
 * `job/` and a name itself, so the plugin receives each name exactly as it is written in `names`. The tool's output is not
 * reported.
 */
async function getJobAnswersInPluginPod(
  integrationTest: IntegrationTest,
  names: string[]
): Promise<{ answers: JobNameAnswer[] }> {
  const script = `
    const names = ${JSON.stringify(names)};
    const namespace = ${JSON.stringify(RELEASE_NAMESPACE)};
    const plugin = PLUGIN;

    async function ask(name) {
      const request = {
        hook: 'invoke',
        sessionId: 'integration-657',
        payload: { tool: 'kubectl_get_resource_json', args: { resource: 'job/' + name, namespace }, state: {} },
      };
      try {
        const response = await fetch(plugin, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SERVER_TOKEN },
          body: JSON.stringify(request),
        });
        const body = await response.json();
        const result = body.result || {};
        return { name, invoked: body.success === true, toolSucceeded: result.success === true, error: result.error || null };
      } catch (failure) {
        return { name, invoked: false, toolSucceeded: false, error: String(failure) };
      }
    }

    Promise.all(names.map(ask)).then((answers) => process.stdout.write(JSON.stringify({ answers })));
  `;
  return runScriptInPluginPod(integrationTest, script, 'getJobAnswersInPluginPod');
}

/** Where the plugin pod has the token of its ServiceAccount. */
const TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token';

/** In a call of CALLS_OF_707, the name of the plugin's own pod, which the in-pod script puts in its place. */
const OWN_POD = 'OWN_POD';

/**
 * Issue #707 (OpenSpec change restrict-kubectl-plugin-flags): the calls through which a flag from the caller read a file of
 * the plugin pod or sent kubectl elsewhere, through each of the three kubectl tools that take caller strings into the
 * argument list, each with the error it comes back with.
 */
const REFUSED_FLAG_CALLS: Array<PluginCall & { error: string }> = [
  ...[
    { flags: ['-o', `jsonpath-file=${TOKEN_FILE}`], error: "Flag '-o' is not allowed with this value" },
    { flags: [`--output=go-template-file=${TOKEN_FILE}`], error: "Flag '--output' is not allowed with this value" },
    { flags: ['-f', TOKEN_FILE], error: "Flag '-f' is not allowed" },
    { flags: ['--server=http://127.0.0.1:8099'], error: refusedFlagError('--server=...') },
    { flags: ['--kubeconfig=/dev/stdin'], error: refusedFlagError('--kubeconfig=...') },
  ].map(({ flags, error }) => ({
    tool: 'kubectl_exec_command',
    args: { args: ['get', 'pods', '-n', RELEASE_NAMESPACE, ...flags] },
    error,
  })),
  {
    tool: 'kubectl_logs',
    args: { resource: `pod/${OWN_POD}`, namespace: RELEASE_NAMESPACE, args: ['--server=http://127.0.0.1:8099'] },
    error: refusedFlagError('--server=...'),
  },
  {
    tool: 'kubectl_logs',
    args: { resource: `pod/${OWN_POD}`, namespace: RELEASE_NAMESPACE, args: ['--previous'] },
    error: refusedFlagError('--previous'),
  },
  { tool: 'kubectl_logs', args: { resource: '--server=http://127.0.0.1:8099', namespace: RELEASE_NAMESPACE }, error: 'Invalid resource parameter' },
  { ...getResource({ resource: '--server=http://127.0.0.1:8099', namespace: RELEASE_NAMESPACE }), error: 'Invalid resource parameter' },
];

/** The calls with allowed flags that must still run, one for each of the three tools. */
const ALLOWED_FLAG_CALLS: PluginCall[] = [
  {
    tool: 'kubectl_exec_command',
    args: {
      args: ['get', 'pods', '-n', RELEASE_NAMESPACE, '-l', '!job-name', '--field-selector=status.phase=Running', '-o', 'name'],
    },
  },
  { tool: 'kubectl_logs', args: { resource: `pod/${OWN_POD}`, namespace: RELEASE_NAMESPACE, args: ['--tail=1'] } },
  getResource({ resource: `pod/${OWN_POD}`, namespace: RELEASE_NAMESPACE }),
];

/** What the script reports about one call: how the tool answered, and whether its answer holds the token of the pod. */
interface FlagCallAnswer {
  tool: string;
  invoked: boolean;
  toolSucceeded: boolean;
  error: string | null;
  holdsToken: boolean;
}

/**
 * Issue #707: make each of `calls` through the plugin's /execute from inside the plugin pod, one after the other. The
 * script compares each whole answer with the text of the pod's token file there and reports only whether it holds it, so
 * the token never leaves the pod, and it reports the tool's error only when it does not hold it.
 */
async function flagCallAnswersInPluginPod(integrationTest: IntegrationTest, calls: PluginCall[]): Promise<{ answers: FlagCallAnswer[] }> {
  const script = `
    const plugin = PLUGIN;
    const token = require('node:fs').readFileSync(${JSON.stringify(TOKEN_FILE)}, 'utf8').trim();
    const calls = JSON.parse(${JSON.stringify(JSON.stringify(calls))}.split(${JSON.stringify(OWN_POD)}).join(require('node:os').hostname()));

    async function ask({ tool, args }) {
      try {
        const response = await fetch(plugin, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SERVER_TOKEN },
          body: JSON.stringify({ hook: 'invoke', sessionId: 'integration-707', payload: { tool, args, state: {} } }),
        });
        const text = await response.text();
        const body = JSON.parse(text);
        const result = body.result || {};
        const holdsToken = token.length > 0 && text.includes(token);
        return {
          tool,
          invoked: body.success === true,
          toolSucceeded: result.success === true,
          error: holdsToken ? null : result.error || null,
          holdsToken,
        };
      } catch (failure) {
        return { tool, invoked: false, toolSucceeded: false, error: String(failure), holdsToken: false };
      }
    }

    async function main() {
      const answers = [];
      for (const call of calls) answers.push(await ask(call));
      process.stdout.write(JSON.stringify({ answers }));
    }

    main();
  `;
  return runScriptInPluginPod(integrationTest, script, 'flagCallAnswersInPluginPod');
}

describe.concurrent('Plugin System Integration (PRD #343)', () => {
  const integrationTest = new IntegrationTest();
  let plugins: PluginConfig[] = [];

  beforeAll(async () => {
    // Discover configured plugins from ConfigMap. Strict: the ConfigMap must exist, and a read that failed quietly would leave
    // the Deployment and Service tests below looping over no plugin, and passing.
    const configMapData = await integrationTest.kubectlStrict(
      'get configmap nlp-ms-plugins -n nlp-ms -o jsonpath="{.data.plugins\\.json}"'
    );

    if (configMapData && configMapData.trim() !== '""') {
      const jsonStr = configMapData.trim().replace(/^"|"$/g, '');
      plugins = JSON.parse(jsonStr);
    }
  });

  test('should have plugins ConfigMap with correct content', async () => {
    expect(plugins.length).toBeGreaterThan(0);

    // Verify each plugin has required fields
    for (const plugin of plugins) {
      expect(plugin.name).toBeDefined();
      expect(plugin.url).toMatch(/^http:\/\//);
    }
  });

  test('should have all configured plugin Deployments ready', async () => {
    for (const plugin of plugins) {
      const deploymentName = `nlp-ms-${plugin.name}`;

      const replicas = await integrationTest.kubectl(
        `get deployment ${deploymentName} -n nlp-ms -o jsonpath="{.status.availableReplicas}"`
      );

      expect(
        parseInt(replicas.trim(), 10),
        `Plugin ${plugin.name} deployment should be ready`
      ).toBeGreaterThanOrEqual(1);
    }
  });

  test('should have all configured plugin Services', async () => {
    for (const plugin of plugins) {
      const serviceName = `nlp-ms-${plugin.name}`;

      const servicePort = await integrationTest.kubectl(
        `get service ${serviceName} -n nlp-ms -o jsonpath="{.spec.ports[0].port}"`
      );

      expect(
        parseInt(servicePort.trim(), 10),
        `Plugin ${plugin.name} service should exist`
      ).toBeGreaterThan(0);
    }
  });

  test('should have MCP server with plugins ConfigMap mounted', async () => {
    const volumeMount = await integrationTest.kubectl(
      'get deployment nlp-ms -n nlp-ms -o jsonpath="{.spec.template.spec.containers[0].volumeMounts[?(@.name==\'plugins-config\')].mountPath}"'
    );

    expect(volumeMount.trim()).toBe('/etc/nlp-ms');
  });

  test('kubectl with stdin reads large non-ASCII output whole, though its chunks split characters (#355)', async () => {
    // About 900 KB of three-byte € on kubectl's stdout: the pipe hands it over in many chunks, and most chunk
    // boundaries fall inside a €. A client-side dry run prints the object back without changing the cluster.
    const summary = await kubectlWithStdinInPluginPod(
      integrationTest,
      { kind: 'ConfigMap', name: 'cm-355-utf8-chunks', euros: 300_000 },
      ['create', '-f', '-', '--dry-run=client', '--validate=false', '-o', 'json'],
      'runner'
    );

    expect(summary).toMatchObject({
      invoked: true,
      toolSucceeded: true,
      error: null,
      kind: 'ConfigMap',
      name: 'cm-355-utf8-chunks',
      textIsUnchanged: true,
      eurosInOutput: 300_000,
      replacementCharacters: 0,
    });
  }, 120000);

  test('kubectl with stdin that fails still fails, and its error keeps non-ASCII text (#355)', async () => {
    const summary = await kubectlWithStdinInPluginPod(
      integrationTest,
      { kind: 'Kïnd355', name: 'cm-355-unknown-kind', euros: 10 },
      ['create', '-f', '-', '--dry-run=client', '--validate=false', '-o', 'json'],
      'runner'
    );

    expect(summary).toMatchObject({
      invoked: true,
      toolSucceeded: false,
      error: expect.stringMatching(/^kubectl command failed: .*no matches for kind "Kïnd355"/s),
      kind: null,
      textIsUnchanged: false,
      eurosInOutput: 0,
      replacementCharacters: 0,
    });
  }, 120000);

  test('kubectl that ends before it has read a large stdin fails the call with its own error, and the plugin answers a following call (#678)', async () => {
    // `get` of a Job that does not exist exits 1 and never reads its stdin. About 900 KB of stdin is
    // more than the pipe to kubectl holds, so a write can still be pending when kubectl is gone, and then it fails. With no
    // listener for the 'error' of kubectl's stdin, that failure is an uncaught exception: in the run recorded for #678 on the code
    // without the listener, the plugin process ended and the call got no answer. The second call, with a stdin that the pipe holds,
    // is the control: it gets the same answer, and being asked after the first it shows that the plugin is still serving.
    // Since issue #707 no flag the tool allows makes kubectl read its stdin, and the runner writes it all the same.
    // (`create -f -` was the call before issue #670, and `delete -f -` with an unknown flag before issue #707.)
    const kubectlArgs = ['get', 'job/itest-678-no-such-job', '-n', 'nlp-ms'];
    const refused = {
      invoked: true,
      toolSucceeded: false,
      error: expect.stringMatching(/^kubectl command failed: Error from server \(NotFound\): jobs\.batch "itest-678-no-such-job" not found/),
      kind: null,
      textIsUnchanged: false,
      eurosInOutput: 0,
      replacementCharacters: 0,
    };

    const large = await kubectlWithStdinInPluginPod(integrationTest, { kind: 'ConfigMap', name: 'cm-678-large', euros: 300_000 }, kubectlArgs, 'tool');
    const small = await kubectlWithStdinInPluginPod(integrationTest, { kind: 'ConfigMap', name: 'cm-678-small', euros: 10 }, kubectlArgs, 'tool');

    expect(large).toMatchObject(refused);
    expect(small).toMatchObject(refused);
  }, 120000);

  test('vector_search through the Query API returns what Qdrant\'s legacy search endpoint returns (#379)', async () => {
    // Points (cosine to the query [1,0,0,0]): A 1.0 (kind x), B 0.99 (y), D 0.71 (y), C 0 (x).
    const summary = await queryApiSearchInPluginPod(integrationTest, `itest-379-query-api-${Date.now()}`);

    expect(summary).toMatchObject({
      setup: ['initialized', 'stored A', 'stored B', 'stored C', 'stored D'],
      cases: {
        defaults: { success: true, error: null, labels: ['A', 'B', 'D'], matchesLegacy: true },
        threshold: { success: true, error: null, labels: ['A', 'B'], matchesLegacy: true },
        limit: { success: true, error: null, labels: ['A', 'B'], matchesLegacy: true },
        filter: { success: true, error: null, labels: ['B', 'D'], matchesLegacy: true },
        noneAbove: { success: true, error: null, labels: [], matchesLegacy: true },
      },
      negative: {
        missingCollection: { success: false, error: 'Not Found' },
        wrongDimension: { success: false, error: 'Bad Request' },
      },
      cleanup: 'deleted',
    });
  }, 120000);

  // GitHub #642, OpenSpec change narrow-plugin-clusterrole (requirements "Secrets, execution, tokens and RBAC objects
  // are not granted by default" and "Every Kubernetes call the server makes is permitted by the default rules"). The
  // plugin's kubectl tools run as the chart's ServiceAccount, so each call shows what that account may do. The allowed
  // calls stand for the server's own call sites: listing pods in the release namespace (S3, S4), deleting a Job that
  // does not exist with the ingest cancel path's arguments (S6), reading the Namespace kube-system (S12), `kubectl
  // version` (S8) and reading a Job by name (S2).
  //
  // On a chart installed with `serviceAccount.wildcardClusterRole=true`, the Secret, ConfigMap, other-namespace,
  // Job-list and Namespace `default` calls succeed, so this test fails; on a chart installed with the default values it
  // passes. The allowed calls succeed under both, so they fail only if the narrowed role leaves out a rule the server
  // needs. The script keeps one classification per call and never a tool's data or error text, because under the
  // wildcard the Secret read returns its contents.
  test('the chart ServiceAccount may do what the server needs and is refused Secrets and other namespaces (#642)', async () => {
    const summary = await accountOutcomesInPluginPod(integrationTest, ACCOUNT_CALLS);

    const expectedOutcomes: Record<keyof typeof ACCOUNT_CALLS, ToolOutcome> = {
      listPods: 'ok',
      deleteMissingJob: 'ok',
      getKubeSystemNamespace: 'ok',
      getVersion: 'ok',
      getMissingJob: 'notFound',
      readSecrets: 'forbidden',
      readConfigMaps: 'forbidden',
      listPodsInKubeSystem: 'forbidden',
      listJobs: 'forbidden',
      getDefaultNamespace: 'forbidden',
    };
    expect(summary).toMatchObject({ invoked: true, outcomes: expectedOutcomes });
  }, 120000);

  // GitHub #645, OpenSpec change fix-kubectl-exec-denylist-flag-bypass (requirements "The four refused commands are
  // refused wherever the tool reads the command" and "A call that passes every check is passed to
  // the runner"). kubectl_exec_command refuses a call whose command is exec, port-forward, proxy or cp. The old scan took the first
  // argument that does not start with `-` for the command, so the value of a flag (`nlp-ms` in `-n nlp-ms`) hid the
  // command and the call was passed on to kubectl. Review finding CR-001 found a second way past it, a help flag with no value
  // before the command (see REFUSED_BEHIND_A_FLAG). Each refused call below goes through the plugin's /execute and must come
  // back unsuccessful with its own error: `Command '<command>' is not allowed` for the six behind a flag with a value, and
  // `Flag '<flag>' is not allowed` for the two that start with a help flag, which the guard refuses wherever it stands since
  // issue #707. The two calls of RUN_WITH_A_FLAG after them must run.
  //
  // Measured for #645, without a cluster (the real handlers behind a fake kubectl that logs the calls it receives): the scan of
  // that time passed seven of the eight refused calls to kubectl. It skipped a token that starts with `-` whole, so it already
  // refused `--namespace=nlp-ms exec`, which stays as a pin that the guard keeps refusing it. What kubectl answers to a call
  // that reaches it depends on the cluster's account, and was not measured.
  test('kubectl_exec_command refuses eight calls that hide exec, port-forward, proxy or cp behind a flag or a help flag with no value, and succeeds on two calls that put a flag first or name a pod exec (#645)', async () => {
    const { answers } = await kubectlExecAnswersInPluginPod(integrationTest, [
      ...REFUSED_BEHIND_A_FLAG.map(({ args }) => args),
      ...RUN_WITH_A_FLAG.map(({ args }) => args),
    ]);

    expect(answers).toMatchObject([
      ...REFUSED_BEHIND_A_FLAG.map(({ args, error }) => ({
        args,
        invoked: true,
        toolSucceeded: false,
        error,
      })),
      ...RUN_WITH_A_FLAG.map(({ args, listsPluginPod }) => ({
        args,
        invoked: true,
        toolSucceeded: true,
        error: null,
        listsPluginPod,
      })),
    ]);
  }, 120000);

  // GitHub #670, OpenSpec change restrict-kubectl-exec-command-to-get-and-delete (requirement "Only get and delete are run,
  // wherever the tool reads the command"). kubectl_exec_command refused four commands and passed every other word, so `config`,
  // `edit`, `run`, `attach`, `debug`, `apply`, `plugin` and `kuberc` reached kubectl in the plugin pod, where `config` rewrites
  // what kubectl does and `edit` opens the image's editor. It now runs kubectl for `get` and `delete` and refuses any other
  // word with `Command '<command>' is not allowed`. The ten refused calls of REFUSED_OTHER_COMMANDS must come back
  // unsuccessful with that error, and the four calls of RUN_GET_AND_DELETE must succeed.
  //
  // Not run on a cluster before this test was written, so the RED evidence is the unit file and the run without a cluster that the
  // change's design.md records (E2 to E8): on the old guard the ten refused calls reach kubectl, and `GET` ends in kubectl's own
  // answer to a word it does not know, so none comes back with the guard's error.
  test('kubectl_exec_command refuses ten calls whose command is neither get nor delete, and runs four calls of get and delete (#670)', async () => {
    const { answers } = await kubectlExecAnswersInPluginPod(integrationTest, [
      ...REFUSED_OTHER_COMMANDS.map(({ args }) => args),
      ...RUN_GET_AND_DELETE.map(({ args }) => args),
    ]);

    expect(answers).toMatchObject([
      ...REFUSED_OTHER_COMMANDS.map(({ args, error }) => ({
        args,
        invoked: true,
        toolSucceeded: false,
        error,
      })),
      ...RUN_GET_AND_DELETE.map(({ args, listsPluginPod }) => ({
        args,
        invoked: true,
        toolSucceeded: true,
        error: null,
        listsPluginPod,
      })),
    ]);
  }, 120000);

  // GitHub #657, OpenSpec change run-plugin-kubectl-without-a-shell (requirement "kubectl is started directly, with each
  // argument as one argument", scenario "A command substitution, a backtick pair or a variable reference is one literal
  // argument"). executeKubectl used to hand kubectl's arguments to a shell as one string, and a shell still expands
  // `$(...)`, backticks and `$NAME` inside the double quotes the runner put around an argument that held one. Each call
  // below reads `job/<name>` in the release namespace through the plugin's /execute, with one of NAMES_A_SHELL_EXPANDS as
  // the name. No such Job exists and the chart's ServiceAccount may read Jobs by name (the #642 case above: `getMissingJob`
  // ends NotFound), so each call must come back unsuccessful with kubectl's own line, `Error from server (NotFound):
  // jobs.batch "<name>" not found`, in which `<name>` is the text as it was written. A read the account was refused would
  // end `... is forbidden`, which names the argument the same way, and the pattern accepts both.
  //
  // The error is not matched on the bare text (`stringContaining('$(whoami)')`): the tool's error also echoes the command
  // line (`Command failed: kubectl get ...`), which holds the text under the old runner as well, so that match could not
  // tell the runners apart. Only kubectl's own `jobs.batch "<name>" ` does. Under the old runner the shell replaces the name
  // before kubectl starts, so kubectl never receives the text and its line cannot hold it as written: the test fails on all
  // three answers. Started directly, kubectl receives the text as one argument and names it as written.
  //
  // Measured without a cluster (this test with the call into the pod replaced by a local run of the same script, the real
  // tool handler, a local kubectl 1.36.1 and a local stand-in for the API server): the old runner fails all three answers,
  // the first two with the name of the user that `whoami` printed and the third with kubectl's refusal of the path `$HOME`
  // became; a stand-in runner that starts kubectl with execFile passes. Not run on a cluster.
  test('kubectl_get_resource_json passes a name that holds $(...), a backtick pair or $HOME to kubectl as it was written (#657)', async () => {
    const { answers } = await getJobAnswersInPluginPod(integrationTest, NAMES_A_SHELL_EXPANDS);

    expect(answers).toMatchObject(
      NAMES_A_SHELL_EXPANDS.map((name) => ({
        name,
        invoked: true,
        toolSucceeded: false,
        error: expect.stringMatching(kubectlNamesJob(name)),
      }))
    );
  }, 120000);

  // GitHub #707, OpenSpec change restrict-kubectl-plugin-flags. `get` took `-o jsonpath-file=<path>`, which answered with
  // the text of the file, the ServiceAccount token of the pod among them, and `--server`, which sent kubectl to the server
  // the argument names; `kubectl_logs` put its `args` and `resource`, and `kubectl_get_resource_json` its `resource`, into
  // the argument list as they came. Each call of REFUSED_FLAG_CALLS must come back unsuccessful with the tool's own error
  // and without the token, and the three calls with allowed flags after them must succeed.
  test('the kubectl tools refuse flags that read a file of the pod or redirect kubectl, and run the allowed ones (#707)', async () => {
    const calls: PluginCall[] = [...REFUSED_FLAG_CALLS.map(({ tool, args }) => ({ tool, args })), ...ALLOWED_FLAG_CALLS];
    const { answers } = await flagCallAnswersInPluginPod(integrationTest, calls);

    expect(answers).toMatchObject([
      ...REFUSED_FLAG_CALLS.map(({ tool, error }) => ({ tool, invoked: true, toolSucceeded: false, error, holdsToken: false })),
      ...ALLOWED_FLAG_CALLS.map(({ tool }) => ({ tool, invoked: true, toolSucceeded: true, error: null, holdsToken: false })),
    ]);
  }, 120000);
});
