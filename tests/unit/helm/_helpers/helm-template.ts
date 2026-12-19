/**
 * The one way the Helm unit tests (tests/unit/helm/) render the chart: `helm template <release> ./charts ...`, GitHub issue #496.
 * Each test file used to keep a helper of its own for the binary, the `--set` arguments, a values file on stdin, the YAML parse
 * and the capture of a render that fails; this module is that code once. Its own test is helm-template-helper.test.ts.
 *
 * Three ways to render, by what the caller does with a render the chart refuses (a `fail` in a template):
 *  - `runHelmTemplate` returns `{ status, stdout, stderr }` and does not throw for it: for a test that asserts on helm's
 *    own stderr or on the exit status. That stderr is not the chart's message alone: the message follows a prefix
 *    (`Error: execution error at (<template>:<line>:<col>): `) and is followed by a blank line and a `Use --debug flag ...` hint,
 *    and for some inputs helm's own warnings come first. A pattern matched against it should stay on one line (the doc of
 *    `HelmTemplateRun.stderr` has the details);
 *  - `helmTemplateText` returns stdout and throws for it, with the message `execFileSync` gave: `Command failed: <command line>`,
 *    then stderr. A `toThrow(/pattern/)` is matched against that message;
 *  - `helmTemplateDocs` is `helmTemplateText`, parsed.
 * helm itself missing, or output past the buffer, is an error in every case, never a refused render: a test that needs helm fails
 * without it, it does not pass or skip.
 *
 * helm is run directly, not through a shell, so a value reaches it exactly as written (quotes, spaces and `*` included).
 *
 * helm comes from devbox (devbox.json), and must be on PATH.
 */

import { spawnSync } from 'node:child_process';
import * as yaml from 'js-yaml';

/** The chart under test, relative to the repository root, the directory the unit tests run from. */
export const CHART_PATH = './charts';

/** The release most tests render. The chart derives the names of its resources from it (`<release>-nlp-ms`). */
const DEFAULT_RELEASE = 'test-release';

/** The most stdout, and the most stderr, read from `helm template`: 16 MiB, what quote-string-values.test.ts set for its render with every template on (Node's default is 1 MiB). */
const MAX_BUFFER = 16 * 1024 * 1024;

export interface HelmTemplateOptions {
  /** The release name. Default `test-release`. A test that asserts on a name the chart derives from it passes its own. */
  release?: string;
  /** `--set key=value`, one flag per entry (helm types the value: 2 is a number, 1.5 and two are strings). */
  set?: string[];
  /** `--set-string key=value`, one flag per entry. */
  setString?: string[];
  /** `--set-json key=<json>`, one flag per entry: the value keeps its JSON type (null, 2.0, lists of objects). */
  setJson?: string[];
  /** The text of a values file, given to helm on stdin as `-f -`. An empty string is a values file, an absent one is none. */
  values?: string;
  /** Any other `helm template` arguments (`--show-only`, or `--set` and `--set-string` flags that must stay in one order), appended last, as given. */
  args?: string[];
}

/** What one `helm template` run did. */
export interface HelmTemplateRun {
  /** helm's exit status: 0 when the chart rendered; null when a signal stopped helm. */
  status: number | null;
  stdout: string;
  /**
   * helm's own stderr, which is more than the chart's message. For a render the chart refuses it is, in this order:
   *  - helm's own warnings, for some inputs;
   *  - `Error: execution error at (<template>:<line>:<col>): ` and the chart's message;
   *  - a blank line, and `Use --debug flag to render out invalid YAML`.
   * A map given where the chart's default is a scalar (`--set mcp.maxSessions.x=1`) makes helm 3.20.2 write this warning twice:
   *   `coalesce.go:319: warning: destination for nlp-ms.mcp.maxSessions is a table. Ignoring non-table value (<the default>)`
   * A render that succeeds can have such warnings too (`--set image.tag.x=1` renders, with two of them); for most inputs it is empty.
   *
   * A pattern matched against it should stay on one line (`[^\n]*` between its parts, no `s` flag): a warning can name the key an
   * error line names, and a pattern that crosses lines can start in the warning and end in an error line about another key.
   * `MAX_SESSIONS_REFUSAL` and its pattern test, in mcp-max-sessions.test.ts, are the model.
   */
  stderr: string;
  /** The command line, as Node writes it in the message of a failed command. */
  command: string;
}

/** The arguments of `helm template` for these options: `--set`, `--set-string` and `--set-json` in that order, each in the order given. */
export function helmTemplateArgs({ release = DEFAULT_RELEASE, set = [], setString = [], setJson = [], values, args = [] }: HelmTemplateOptions = {}): string[] {
  return [
    'template',
    release,
    CHART_PATH,
    ...set.flatMap(entry => ['--set', entry]),
    ...setString.flatMap(entry => ['--set-string', entry]),
    ...setJson.flatMap(entry => ['--set-json', entry]),
    ...(values === undefined ? [] : ['-f', '-']),
    ...args,
  ];
}

/**
 * Run `helm template`. A render the chart refuses is a result, not an exception: a non-zero `status`, and helm's text in `stderr`,
 * which holds the chart's message among other lines (see `HelmTemplateRun.stderr`).
 */
export function runHelmTemplate(options: HelmTemplateOptions = {}): HelmTemplateRun {
  const args = helmTemplateArgs(options);
  const result = spawnSync('helm', args, { // NOSONAR S4036: helm is found through PATH by contract (devbox provides it); there is no shell and no untrusted input
    encoding: 'utf-8',
    input: options.values,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: MAX_BUFFER,
  });
  // helm did not run, or its output did not fit: not a refused render, so it must not look like one.
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, command: ['helm', ...args].join(' ') };
}

/** The manifests `helm template` wrote. Throws, with what `execFileSync` threw (the command line, then stderr), when the render is refused. */
export function helmTemplateText(options: HelmTemplateOptions = {}): string {
  const run = runHelmTemplate(options);
  if (run.status !== 0) {
    const stderrSuffix = run.stderr ? `\n${run.stderr}` : '';
    throw new Error(`Command failed: ${run.command}${stderrSuffix}`);
  }
  return run.stdout;
}

/** The documents of rendered YAML, without the empty ones (a `---` with nothing, or only a comment, after it). */
export function parseYamlDocs(text: string): unknown[] {
  return yaml.loadAll(text).filter(Boolean);
}

/** The resources `helm template` rendered, parsed; `T` is the shape the caller reads (not checked). Throws when the render is refused. */
export function helmTemplateDocs<T = unknown>(options: HelmTemplateOptions = {}): T[] {
  return parseYamlDocs(helmTemplateText(options)) as T[];
}

/** `--set` entries for a map of values: `{ 'postgres.enabled': false }` is `['postgres.enabled=false']`. */
export function setEntries(values: Record<string, unknown>): string[] {
  return Object.entries(values).map(([key, value]) => `${key}=${value}`);
}
