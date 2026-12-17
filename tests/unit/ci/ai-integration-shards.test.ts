/**
 * Unit guard: the intent-resolution CI shards
 * (OpenSpec changes speed-up-ai-integration-jobs: design D5, D6, D7; risks R8, R9, R15, and
 * cut-ci-wall-clock-without-skipping-tests: design D4, D5; GitHub issue #746).
 *
 * The `intent-resolution` CI job is split into six jobs on six clusters, intent-resolution-a to
 * intent-resolution-f, each running one local batch (BATCH_INTENT_A to BATCH_INTENT_F in
 * run-integration-tests.sh) with one worker. This file is the only check that the split is
 * exact: scripts/audit-integration-test-coverage.sh unions every BATCH_* line and BATCH_INTENT
 * still lists all the files, so it stays green when a file is dropped from a shard or listed in
 * two (design D8). It also checks that every setting ci.yml keys by job name covers each shard,
 * because a shard without the audit database would fail late and confusingly (every
 * audit-resolution check 404s).
 *
 * Balance is not checked (design D5 of the second change): the durations drift with the tests, a
 * stale balance costs minutes and not correctness, and the spans file of that change is the place
 * to redo the split (the last redo is OpenSpec change rebalance-ai-integration-shards, GitHub issue
 * #775: its design.md and experiment-evidence.md hold the spans and the partition). The partition is
 * exact, though, and `intent-resolution-location-type` keeps a larger sibling in its shard.
 *
 * The last describe block is about the other AI job, `intent-edge-cases`: which files its bare
 * stems reach, that the local `intent-edge` batch lists the same files, and that the KB fixture
 * helper retries a lost concurrent ingest at least as often as the job has concurrent writers.
 *
 * The shard batches and the matrix are read from the real files (run-integration-tests.sh,
 * ci.yml), never from a copy. Pure helpers are self-tested against synthetic data so that
 * each check is shown to fail for the case it exists for, not only to pass on today's tree.
 */

import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = join(__dirname, '../../..');
const RUN_SCRIPT = readFileSync(join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh'), 'utf8');
const TOOLS_DIR = 'tests/integration/tools';
const LOCATION_TYPE = `${TOOLS_DIR}/intent-resolution-location-type.test.ts`;

// Job name in the CI matrix -> batch name for `run-integration-tests.sh --batch <name>`.
const SHARDS = [
  { job: 'intent-resolution-a', batch: 'intent-a', letter: 'A' },
  { job: 'intent-resolution-b', batch: 'intent-b', letter: 'B' },
  { job: 'intent-resolution-c', batch: 'intent-c', letter: 'C' },
  { job: 'intent-resolution-d', batch: 'intent-d', letter: 'D' },
  { job: 'intent-resolution-e', batch: 'intent-e', letter: 'E' },
  { job: 'intent-resolution-f', batch: 'intent-f', letter: 'F' },
];

// ---------------------------------------------------------------------------------------
// run-integration-tests.sh: BATCH_X='files%maxForks%testTimeout%description[%pattern]'
// ---------------------------------------------------------------------------------------

interface BatchConfig {
  raw: string;
  files: string[];
}

function parseBatches(source: string): Map<string, BatchConfig> {
  const batches = new Map<string, BatchConfig>();
  for (const line of source.split('\n')) {
    const match = /^BATCH_([A-Z0-9_]+)='([^']*)'$/.exec(line);
    if (match) {
      const name = match[1].toLowerCase().replace(/_/g, '-');
      batches.set(name, { raw: match[2], files: match[2].split('%')[0].split(' ').filter(Boolean) });
    }
  }
  return batches;
}

const BATCHES = parseBatches(RUN_SCRIPT);

function batchOf(name: string): BatchConfig {
  const batch = BATCHES.get(name);
  if (!batch) {
    throw new Error(`BATCH_${name.toUpperCase().replace(/-/g, '_')} is not defined in run-integration-tests.sh`);
  }
  return batch;
}

function shardFiles(): Record<string, string[]> {
  return Object.fromEntries(SHARDS.map(({ batch }) => [batch, batchOf(batch).files]));
}

function batchOrder(): string[] {
  const match = /^BATCH_ORDER=\(([^)]*)\)/m.exec(RUN_SCRIPT);
  if (!match) throw new Error('BATCH_ORDER=(...) not found in run-integration-tests.sh');
  return match[1].split(/\s+/).filter(Boolean);
}

function intentResolutionFilesOnDisk(): string[] {
  return readdirSync(join(REPO_ROOT, TOOLS_DIR))
    .filter((name) => /^intent-resolution-.+\.test\.ts$/.test(name))
    .map((name) => `${TOOLS_DIR}/${name}`);
}

// ---------------------------------------------------------------------------------------
// Partition checks: pure helpers, each returns problems that name the file
// ---------------------------------------------------------------------------------------

function filesInMoreThanOneShard(shards: Record<string, string[]>): string[] {
  const owners = new Map<string, string[]>();
  for (const [shard, files] of Object.entries(shards)) {
    for (const file of files) owners.set(file, [...(owners.get(file) ?? []), shard]);
  }
  return [...owners].filter(([, shardNames]) => shardNames.length > 1).map(([file, names]) => `${file} is in shards ${names.join(' and ')}`);
}

function unionDifferences(shards: Record<string, string[]>, expected: string[], label: string): string[] {
  const inShards = new Set(Object.values(shards).flat());
  const expectedSet = new Set(expected);
  return [
    ...expected.filter((file) => !inShards.has(file)).map((file) => `${file} is in ${label} but in no shard`),
    ...[...inShards].filter((file) => !expectedSet.has(file)).map((file) => `${file} is in a shard but not in ${label}`),
  ];
}

function hasLargerSibling(shard: string[], file: string, sizeOf: (path: string) => number): boolean {
  return shard.some((other) => other !== file && sizeOf(other) > sizeOf(file));
}

/**
 * Why `file` (the one that polls for a sibling to ingest its documents, design D6) is not safe in this
 * partition, or no problem: it must be in exactly one shard, and that shard must hold a larger file, which the
 * test runner starts first. Each problem names the file.
 */
function waitingFileProblems(shards: Record<string, string[]>, file: string, sizeOf: (path: string) => number): string[] {
  const owners = Object.entries(shards)
    .filter(([, files]) => files.includes(file))
    .map(([shard]) => shard);
  if (owners.length === 0) return [`${file} is in no shard`];
  if (owners.length > 1) return [`${file} is in shards ${owners.join(' and ')}, not in exactly one`];
  const shard = shards[owners[0]];
  if (hasLargerSibling(shard, file, sizeOf)) return [];
  return [
    shard.length === 1
      ? `${file} is alone in shard ${owners[0]}, with no larger file to ingest its documents first`
      : `${file} shares shard ${owners[0]} only with files that are not larger than it, so none is started before it`,
  ];
}

const sizeOnDisk = (path: string): number => statSync(join(REPO_ROOT, path)).size;

describe('intent-resolution shards: partition (run-integration-tests.sh)', () => {
  test('there are exactly six shards, and every one has its own batch line', () => {
    expect(SHARDS.map(({ batch }) => batch)).toEqual(['intent-a', 'intent-b', 'intent-c', 'intent-d', 'intent-e', 'intent-f']);
    expect(SHARDS.filter(({ batch }) => !BATCHES.has(batch)).map(({ batch }) => batch)).toEqual([]);
    expect([...BATCHES.keys()].filter((name) => /^intent-[a-z]$/.test(name)).sort()).toEqual(SHARDS.map(({ batch }) => batch));
  });

  test.each(SHARDS)('BATCH for $batch runs one worker with a 480000 ms timeout (ends %1%480000%...)', ({ batch }) => {
    expect(batchOf(batch).raw).toMatch(/%1%480000%[^%]+$/);
  });

  // An empty file list would make `run_one_batch` pass vitest no filter at all, which runs every integration file.
  test.each(SHARDS)('BATCH for $batch lists at least one file', ({ batch }) => {
    expect(batchOf(batch).files.length).toBeGreaterThan(0);
  });

  test.each(SHARDS)('the description of $batch names shard $letter and its CI job $job', ({ batch, letter, job }) => {
    const description = batchOf(batch).raw.split('%')[3];
    expect(description).toContain(`shard ${letter} (AI + KB; CI job ${job})`);
  });

  test('no file is in two shards', () => {
    expect(filesInMoreThanOneShard(shardFiles())).toEqual([]);
  });

  test('the shards cover BATCH_INTENT exactly', () => {
    const batchIntent = batchOf('intent').files;
    expect(batchIntent.length).toBeGreaterThan(0);
    expect(unionDifferences(shardFiles(), batchIntent, 'BATCH_INTENT')).toEqual([]);
  });

  test('the shards cover the intent-resolution-*.test.ts files on disk exactly', () => {
    const onDisk = intentResolutionFilesOnDisk();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(unionDifferences(shardFiles(), onDisk, `${TOOLS_DIR}/intent-resolution-*.test.ts on disk`)).toEqual([]);
  });

  test('intent-resolution-location-type shares its shard with a larger file (D6)', () => {
    const owners = Object.values(shardFiles()).filter((files) => files.includes(LOCATION_TYPE));
    expect(owners).toHaveLength(1);
    expect(waitingFileProblems(shardFiles(), LOCATION_TYPE, sizeOnDisk)).toEqual([]);
  });

  test.each(SHARDS)('$batch and $job are not in BATCH_ORDER (a full local run must not run a file twice)', ({ batch, job }) => {
    const order = batchOrder();
    expect(order).toContain('intent');
    expect(order).not.toContain(batch);
    expect(order).not.toContain(job);
  });
});

describe('intent-resolution shards: partition checks catch what they exist for (self-test)', () => {
  const shards = { 'intent-a': ['a.test.ts', 'b.test.ts'], 'intent-b': ['c.test.ts'] };

  test('a file in two shards is reported by name', () => {
    expect(filesInMoreThanOneShard({ ...shards, 'intent-c': ['b.test.ts'] })).toEqual(['b.test.ts is in shards intent-a and intent-c']);
  });

  test('a file the suite has but no shard lists is reported by name', () => {
    expect(unionDifferences(shards, ['a.test.ts', 'b.test.ts', 'c.test.ts', 'late.test.ts'], 'BATCH_INTENT')).toEqual([
      'late.test.ts is in BATCH_INTENT but in no shard',
    ]);
  });

  test('a file a shard lists but the suite does not have is reported by name', () => {
    expect(unionDifferences(shards, ['a.test.ts', 'b.test.ts'], 'BATCH_INTENT')).toEqual(['c.test.ts is in a shard but not in BATCH_INTENT']);
  });

  test('an exact partition has no problems', () => {
    expect(filesInMoreThanOneShard(shards)).toEqual([]);
    expect(unionDifferences(shards, ['c.test.ts', 'a.test.ts', 'b.test.ts'], 'BATCH_INTENT')).toEqual([]);
  });

  test.each([
    ['alone', ['t'], false],
    ['with only smaller files', ['t', 's'], false],
    ['with an equal-size file', ['t', 'e'], false],
    ['with a larger file', ['t', 's', 'l'], true],
  ])('location-type %s -> larger sibling: %s', (_label, shard, expected) => {
    const sizes: Record<string, number> = { t: 100, s: 10, e: 100, l: 101 };
    expect(hasLargerSibling(shard as string[], 't', (path) => sizes[path])).toBe(expected);
  });

  // The spec scenario "A partition without a larger sibling fails the check": the check fails AND names the file.
  describe('the waiting-file check (D6) fails and names the file', () => {
    const sizes: Record<string, number> = { 'type.test.ts': 100, 'small.test.ts': 10, 'same.test.ts': 100, 'big.test.ts': 101 };
    const sizeOf = (path: string): number => sizes[path];
    const problems = (shardLists: Record<string, string[]>): string[] => waitingFileProblems(shardLists, 'type.test.ts', sizeOf);

    test.each([
      ['alone in its shard', { 'intent-a': ['type.test.ts'], 'intent-b': ['big.test.ts'] }, /type\.test\.ts is alone in shard intent-a/],
      ['with only smaller files', { 'intent-a': ['type.test.ts', 'small.test.ts'], 'intent-b': ['big.test.ts'] }, /type\.test\.ts shares shard intent-a only with files that are not larger/],
      ['with only an equal-size file', { 'intent-a': ['type.test.ts', 'same.test.ts'] }, /type\.test\.ts shares shard intent-a only with files that are not larger/],
      ['in no shard', { 'intent-a': ['big.test.ts'] }, /type\.test\.ts is in no shard/],
      ['in two shards', { 'intent-a': ['type.test.ts', 'big.test.ts'], 'intent-b': ['type.test.ts', 'big.test.ts'] }, /type\.test\.ts is in shards intent-a and intent-b/],
    ])('%s', (_label, shardLists, expected) => {
      expect(problems(shardLists)).toHaveLength(1);
      expect(problems(shardLists)[0]).toMatch(expected);
    });

    test('a larger file in the same shard, even among smaller ones, is no problem', () => {
      expect(problems({ 'intent-a': ['small.test.ts', 'type.test.ts', 'big.test.ts'], 'intent-b': ['same.test.ts'] })).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------
// ci.yml: matrix entries, name-keyed settings, max-parallel
// ---------------------------------------------------------------------------------------

interface MatrixEntry {
  name: string;
  tests: string;
}
interface WorkflowStep {
  id?: string;
  env?: Record<string, string>;
  'timeout-minutes'?: string | number;
}
interface IntegrationJob {
  'timeout-minutes': string | number;
  strategy: { 'max-parallel'?: number; matrix: { include: MatrixEntry[] } };
  steps: WorkflowStep[];
}

const WORKFLOW = yaml.load(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, IntegrationJob> };
const JOB = WORKFLOW.jobs['integration-test'];
const MATRIX = JOB.strategy.matrix.include;

function stepNamed(id: string): WorkflowStep {
  const step = JOB.steps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`step with id "${id}" not found in the integration-test job`);
  return step;
}

// --- A small evaluator for the subset of GitHub Actions expressions these settings use:
// matrix.name, 'string' and number literals, == != && || ! ( ) and startsWith(a, b).
// Evaluating (not text-matching) means a name that appears in the wrong place, for example
// in the != list of the job timeout, is caught. Anything else throws, so a new expression
// shape fails loudly here instead of passing vacuously.

type Value = string | number | boolean | null;

const isTruthy = (value: Value): boolean => !(value === false || value === 0 || value === '' || value === null);

function tokenize(source: string): string[] {
  const token = /\s*('(?:[^']|'')*'|\d+(?:\.\d+)?|[A-Za-z_][\w.-]*|==|!=|&&|\|\||[()!,])/y;
  const tokens: string[] = [];
  let end = 0;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    tokens.push(match[1]);
    end = token.lastIndex;
  }
  if (source.slice(end).trim() !== '') throw new Error(`Unsupported GitHub expression syntax near "${source.slice(end).trim()}"`);
  return tokens;
}

function evaluateExpression(source: string | number | undefined, matrixName: string): Value {
  if (typeof source !== 'string') return source ?? null;
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(source);
  if (!wrapped) return source;
  const tokens = tokenize(wrapped[1]);
  let pos = 0;
  const take = (expected?: string): string => {
    const token = tokens[pos++];
    if (token === undefined || (expected !== undefined && token !== expected)) {
      throw new Error(`Expected ${expected ?? 'a token'} but found ${token ?? 'end of expression'} in ${source}`);
    }
    return token;
  };
  const parseOr = (): Value => {
    let left = parseAnd();
    while (tokens[pos] === '||') {
      take();
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  };
  const parseAnd = (): Value => {
    let left = parseEquality();
    while (tokens[pos] === '&&') {
      take();
      const right = parseEquality();
      left = isTruthy(left) ? right : left;
    }
    return left;
  };
  const parseEquality = (): Value => {
    let left = parseUnary();
    while (tokens[pos] === '==' || tokens[pos] === '!=') {
      const operator = take();
      const equal = left === parseUnary();
      left = operator === '==' ? equal : !equal;
    }
    return left;
  };
  const parseUnary = (): Value => {
    if (tokens[pos] === '!') {
      take();
      return !isTruthy(parseUnary());
    }
    return parsePrimary();
  };
  const parsePrimary = (): Value => {
    const token = take();
    if (token === '(') {
      const inner = parseOr();
      take(')');
      return inner;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
    if (/^\d/.test(token)) return Number(token);
    if (token === 'true' || token === 'false') return token === 'true';
    if (token === 'null') return null;
    if (token === 'matrix.name') return matrixName;
    if (token === 'startsWith') {
      take('(');
      const subject = parseOr();
      take(',');
      const prefix = parseOr();
      take(')');
      return String(subject).toLowerCase().startsWith(String(prefix).toLowerCase());
    }
    throw new Error(`Unsupported GitHub expression token "${token}" in ${source}`);
  };
  const result = parseOr();
  if (pos !== tokens.length) throw new Error(`Unexpected "${tokens[pos]}" in ${source}`);
  return result;
}

// The four settings ci.yml keys by matrix.name, and what a shard needs from each: the
// timeouts of the unsharded job (240 job, 150 step) or more, and the audit database on
// (SKIP_CNPG empty) in both the initial step and the rerun step.
const atLeast = (minimum: number) => (value: Value) => typeof value === 'number' && value >= minimum;
const auditDatabaseOn = (value: Value) => !isTruthy(value);

const NAME_KEYED_SETTINGS = [
  { label: 'job timeout-minutes is at least 240', expression: () => JOB['timeout-minutes'], satisfied: atLeast(240) },
  { label: 'initial_run step timeout-minutes is at least 150', expression: () => stepNamed('initial_run')['timeout-minutes'], satisfied: atLeast(150) },
  { label: 'initial_run step SKIP_CNPG leaves the audit database on', expression: () => stepNamed('initial_run').env?.SKIP_CNPG, satisfied: auditDatabaseOn },
  { label: 'rerun step SKIP_CNPG leaves the audit database on', expression: () => stepNamed('rerun').env?.SKIP_CNPG, satisfied: auditDatabaseOn },
];

describe('intent-resolution shards: CI matrix (ci.yml)', () => {
  test('the matrix runs exactly intent-resolution-a to -f, and no unsharded intent-resolution job', () => {
    const names = MATRIX.map((entry) => entry.name).filter((name) => name.startsWith('intent-resolution'));
    expect(names.sort()).toEqual([
      'intent-resolution-a',
      'intent-resolution-b',
      'intent-resolution-c',
      'intent-resolution-d',
      'intent-resolution-e',
      'intent-resolution-f',
    ]);
    expect(names.sort()).toEqual(SHARDS.map(({ job }) => job));
  });

  test.each(SHARDS)('$job runs `--batch $batch`', ({ job, batch }) => {
    expect(MATRIX.find((entry) => entry.name === job)?.tests).toBe(`--batch ${batch}`);
  });

  test('no matrix entry runs the whole local intent batch (`--batch intent`)', () => {
    expect(MATRIX.filter((entry) => /(^|\s)--batch\s+intent(\s|$)/.test(entry.tests)).map((entry) => entry.name)).toEqual([]);
  });

  test('the matrix sets no max-parallel cap, so every entry can start at once (issue #578)', () => {
    // A cap applies to one run's matrix only, and a value below the number of entries would make some wait for others.
    // With no cap GitHub starts as many entries as the account's runner limit allows; a matrix is refused above 256 entries.
    expect(JOB.strategy['max-parallel']).toBeUndefined();
    expect(MATRIX.length).toBeLessThanOrEqual(256);
  });

  describe.each(SHARDS.map(({ job }) => job))('%s', (job) => {
    test.each(NAME_KEYED_SETTINGS)('$label', ({ expression, satisfied }) => {
      expect(satisfied(evaluateExpression(expression(), job))).toBe(true);
    });
  });
});

describe('intent-resolution shards: name-keyed settings check catches what it exists for (self-test)', () => {
  const FORGOTTEN = 'forgotten-shard';

  test.each(NAME_KEYED_SETTINGS)('$label is NOT satisfied for a name the expression does not list', ({ expression, satisfied }) => {
    expect(satisfied(evaluateExpression(expression(), FORGOTTEN))).toBe(false);
  });

  test.each([
    ["${{ matrix.name == 'a' && 240 || 180 }}", 'a', 240],
    ["${{ matrix.name == 'a' && 240 || 180 }}", 'b', 180],
    ["${{ (matrix.name != 'a' && matrix.name != 'b') && 'true' || '' }}", 'a', ''],
    ["${{ (matrix.name != 'a' && matrix.name != 'b') && 'true' || '' }}", 'c', 'true'],
    ["${{ !(matrix.name == 'a') && 1 || 2 }}", 'a', 2],
    ["${{ startsWith(matrix.name, 'intent-') && 1 || 2 }}", 'intent-x', 1],
    ['${{ matrix.name }}', 'a', 'a'],
    [60, 'a', 60],
  ])('evaluates %s for name %s as %j', (expression, name, expected) => {
    expect(evaluateExpression(expression, name)).toBe(expected);
  });

  test('an unsupported expression throws instead of passing vacuously', () => {
    expect(() => evaluateExpression("${{ contains(github.ref, 'x') }}", 'a')).toThrow(/Unsupported/);
    expect(() => evaluateExpression("${{ matrix.name == 'a' && [1] }}", 'a')).toThrow(/Unsupported/);
  });

  // The failure this file exists for, at six shards: a setting that lists five of the six names fails for the sixth.
  describe('a setting that forgot only intent-resolution-f is caught for that shard and for no other', () => {
    const FIVE = ['a', 'b', 'c', 'd', 'e'].map((letter) => `intent-resolution-${letter}`);
    const jobTimeout = `\${{ (${FIVE.map((name) => `matrix.name == '${name}'`).join(' || ')}) && 240 || 180 }}`;
    const skipCnpg = `\${{ (matrix.name != 'audit-trail-e2e' && ${FIVE.map((name) => `matrix.name != '${name}'`).join(' && ')}) && 'true' || '' }}`;

    test.each(FIVE)('%s is still satisfied', (name) => {
      expect(atLeast(240)(evaluateExpression(jobTimeout, name))).toBe(true);
      expect(auditDatabaseOn(evaluateExpression(skipCnpg, name))).toBe(true);
    });

    test('intent-resolution-f is not satisfied by either setting', () => {
      expect(atLeast(240)(evaluateExpression(jobTimeout, 'intent-resolution-f'))).toBe(false);
      expect(auditDatabaseOn(evaluateExpression(skipCnpg, 'intent-resolution-f'))).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------------------
// The intent-edge-cases job: its files, its local batch, and the writers of one fixture uri
// (OpenSpec change rebalance-ai-integration-shards, design D2 and D4; GitHub issue #775)
// ---------------------------------------------------------------------------------------

const EDGE_JOB = 'intent-edge-cases';
const KB_FIXTURE_HELPER = readFileSync(join(REPO_ROOT, `${TOOLS_DIR}/helpers/kb-fixture-ensure.ts`), 'utf8');

/** Every `*.test.ts` under tests/integration, as a path relative to the repo root, sorted. */
function integrationTestFiles(directory = 'tests/integration'): string[] {
  return readdirSync(join(REPO_ROOT, directory), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : integrationTestFiles(path);
      return entry.name.endsWith('.test.ts') ? [path] : [];
    })
    .sort();
}

/**
 * The files a `tests:` value of the matrix reaches when it is bare names: vitest takes each one as a filter and runs
 * every file whose path contains it (the audit script reads the entry the same way), so `intent-edge-cases` reaches
 * every `intent-edge-cases-N.test.ts` without the workflow listing them.
 */
function filesReachedByStems(tests: string, files: string[]): string[] {
  const stems = tests.split(/\s+/).filter(Boolean);
  return files.filter((file) => stems.some((stem) => file.includes(stem)));
}

/** The files of `files` that write the KB fixture through the shared helper, each its own fork in the job. */
const writersOf = (files: string[], source: (path: string) => string): string[] =>
  files.filter((file) => source(file).includes('installKbFixtureHooks('));

/** Why the helper's attempt cap is too low for this many concurrent writers of one uri, or no problem. */
function attemptCapProblems(cap: number, writers: number): string[] {
  // Each round of refused writes has at least one winner, so the last of n writers may need n attempts, plus one spare.
  return cap >= writers + 1 ? [] : [`the cap of ${cap} attempts is below the ${writers + 1} that ${writers} concurrent writers can need (one each, plus one spare)`];
}

const EDGE_JOB_ENTRY = MATRIX.find((entry) => entry.name === EDGE_JOB);
const readRepoFile = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');
const edgeJobFiles = (): string[] => filesReachedByStems(EDGE_JOB_ENTRY?.tests ?? '', integrationTestFiles());

// The AI edge files of the job. `intent-edge-cases-1` to `-3` are one suite cut into three files that run as concurrent
// forks (design D2); the other three were always separate files.
const EDGE_JOB_FILES = [
  'intent-edge-cases-1',
  'intent-edge-cases-2',
  'intent-edge-cases-3',
  'domain-ambiguity-override-gate',
  'dispatch-intent-no-bearer-in-response',
  'dispatch-verdict-tokens',
].map((stem) => `${TOOLS_DIR}/${stem}.test.ts`);

describe('intent-edge-cases job: files and local batch', () => {
  test('the matrix has the intent-edge-cases entry, and it passes bare file names only', () => {
    expect(EDGE_JOB_ENTRY).toBeDefined();
    expect(EDGE_JOB_ENTRY?.tests).not.toMatch(/--batch|\.test\.ts|\//);
  });

  test('the job reaches the three halves of the edge suite and the three other files, and no other file', () => {
    expect(edgeJobFiles()).toEqual([...EDGE_JOB_FILES].sort());
  });

  test('the local `intent-edge` batch lists the same files as the CI job, so a local run covers what CI runs', () => {
    expect([...batchOf('intent-edge').files].sort()).toEqual(edgeJobFiles());
  });

  test('the local `intent-edge` batch runs its files one at a time (forks 1); only the CI job runs them as concurrent forks', () => {
    expect(batchOf('intent-edge').raw).toMatch(/%1%\d+%[^%]+$/);
  });

  test('the job is not in BATCH_ORDER by name (it is not a batch), and `intent-edge` still is', () => {
    expect(batchOrder()).toContain('intent-edge');
    expect(batchOrder()).not.toContain(EDGE_JOB);
  });
});

describe('intent-edge-cases job: concurrent writers of the KB fixture', () => {
  test('every edge-job file that installs the fixture hooks is one concurrent writer of the location registry uri', () => {
    expect(writersOf(edgeJobFiles(), readRepoFile)).toEqual(edgeJobFiles());
  });

  test("the fixture helper's attempt cap covers every concurrent writer of the job, plus one", () => {
    const cap = /^const MAX_INGEST_ATTEMPTS = (\d+);$/m.exec(KB_FIXTURE_HELPER);
    expect(cap).not.toBeNull();
    expect(attemptCapProblems(Number(cap?.[1]), writersOf(edgeJobFiles(), readRepoFile).length)).toEqual([]);
  });
});

describe('intent-edge-cases job: checks catch what they exist for (self-test)', () => {
  const files = ['t/a-1.test.ts', 't/a-2.test.ts', 't/a-3.test.ts', 't/b.test.ts', 't/other.test.ts'];

  test('a bare stem reaches every file whose path contains it, so a new part needs no workflow edit', () => {
    expect(filesReachedByStems('a b', files)).toEqual(['t/a-1.test.ts', 't/a-2.test.ts', 't/a-3.test.ts', 't/b.test.ts']);
    expect(filesReachedByStems('a-3', files)).toEqual(['t/a-3.test.ts']);
    expect(filesReachedByStems('', files)).toEqual([]);
  });

  test('a file that installs the hooks is a writer, one that does not is not', () => {
    const sources: Record<string, string> = { 'w.test.ts': 'installKbFixtureHooks(integrationTest, X);', 'n.test.ts': 'no hooks here' };
    expect(writersOf(['w.test.ts', 'n.test.ts'], (path) => sources[path])).toEqual(['w.test.ts']);
  });

  test.each([
    [5, 4, true],
    [5, 5, false],
    [7, 6, true],
    [6, 6, false],
    [7, 7, false],
  ])('cap %i with %i concurrent writers is enough: %s', (cap, writers, enough) => {
    expect(attemptCapProblems(cap, writers).length === 0).toBe(enough);
  });

  test('the problem names the cap and the number of writers', () => {
    expect(attemptCapProblems(5, 5)).toEqual(['the cap of 5 attempts is below the 6 that 5 concurrent writers can need (one each, plus one spare)']);
  });
});
