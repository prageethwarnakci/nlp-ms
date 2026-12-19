/**
 * Unit test: scripts/check-test-types.js (OpenSpec change check-test-code-with-ratchet, design D3).
 *
 * The script runs `tsc -p <config> --pretty false`, counts the errors per file and per error code
 * (line numbers are not part of the count), and compares the counts with a committed baseline: a
 * pair above its baseline or absent from it fails, fewer errors pass with a "baseline can be
 * lowered" note, and everything that stops the comparison from being trustworthy fails closed.
 *
 * Two layers, written before the script exists:
 *  - the exported pure functions `parseTscOutput`, `compareToBaseline` and `buildBaseline`, one
 *    case per spec scenario;
 *  - the script as a process, with a stub `tsc` chosen by `TEST_TSC` (the stub prints a fixed list
 *    of lines and exits with a fixed status) and the baseline chosen by `TEST_TYPE_BASELINE`.
 *
 * Every process case that expects a failure also runs a passing control first, so a failure can
 * never be the script merely being absent or crashing.
 *
 * The script is loaded lazily inside each case, so that before it exists every case fails on its
 * own instead of the whole file failing to load.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';

type Counts = Record<string, Record<string, number>>;

interface Pair {
  file: string;
  code: string;
  current: number;
  baseline: number;
}

interface Comparison {
  ok: boolean;
  offenders: Pair[];
  lowered: Pair[];
}

interface CheckScript {
  parseTscOutput(text: string): { counts: Counts; globalErrors: string[]; firstLines: Counts };
  compareToBaseline(current: Counts, baseline: Counts): Comparison;
  buildBaseline(counts: Counts): Counts;
}

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/check-test-types.js');
const TMP_ROOT = path.join(REPO_ROOT, 'tmp');

const nodeRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
const loadScript = (): CheckScript => nodeRequire(SCRIPT) as CheckScript;

const ALPHA = 'tests/unit/alpha.test.ts';
const BETA = 'tests/integration/beta.test.ts';
const GAMMA = 'tests/unit/gamma.test.ts';

const diagnostic = (file: string, row: number, code: string): string =>
  `${file}(${row},5): error ${code}: message of ${code} at row ${row}`;

/** `count` TS2345 diagnostics for the file, on consecutive rows from `firstRow` */
const errorsOf = (file: string, count: number, firstRow = 10, code = 'TS2345'): string[] =>
  Array.from({ length: count }, (_, index) => diagnostic(file, firstRow + index * 5, code));

const sortPairs = (pairs: Pair[]): Pair[] =>
  [...pairs].sort((a, b) => `${a.file} ${a.code}`.localeCompare(`${b.file} ${b.code}`));

describe('parseTscOutput', () => {
  test('counts errors per file and per error code', () => {
    const { parseTscOutput } = loadScript();
    const text = [
      ...errorsOf(ALPHA, 2),
      diagnostic(ALPHA, 40, 'TS2322'),
      diagnostic(BETA, 4, 'TS2307'),
    ].join('\n');

    expect(parseTscOutput(text).counts).toEqual({
      [ALPHA]: { TS2345: 2, TS2322: 1 },
      [BETA]: { TS2307: 1 },
    });
  });

  test('the counts carry no line or column: the same errors on other lines give the same counts', () => {
    const { parseTscOutput } = loadScript();
    const before = parseTscOutput([...errorsOf(ALPHA, 2, 10), diagnostic(BETA, 4, 'TS2307')].join('\n'));
    const after = parseTscOutput([...errorsOf(ALPHA, 2, 210), diagnostic(BETA, 99, 'TS2307')].join('\n'));

    expect(after.counts).toEqual(before.counts);
    expect(JSON.stringify(before.counts)).not.toMatch(/\d+,\d+/);
  });

  test('ignores continuation lines, even one that looks like a diagnostic', () => {
    const { parseTscOutput } = loadScript();
    const text = [
      diagnostic(ALPHA, 10, 'TS2345'),
      "  Type 'string' is not assignable to type 'number'.",
      `  ${diagnostic(ALPHA, 99, 'TS2345')}`,
      "    Types of property 'x' are incompatible.",
    ].join('\n');

    expect(parseTscOutput(text).counts).toEqual({ [ALPHA]: { TS2345: 1 } });
  });

  test('ignores blank lines and lines that are not diagnostics', () => {
    const { parseTscOutput } = loadScript();
    const text = ['', diagnostic(ALPHA, 10, 'TS2345'), 'Found 1 error in 1 file.', '', ''].join('\n');

    const result = parseTscOutput(text);
    expect(result.counts).toEqual({ [ALPHA]: { TS2345: 1 } });
    expect(result.globalErrors).toEqual([]);
  });

  test('normalises backslashes in a file path to forward slashes', () => {
    const { parseTscOutput } = loadScript();
    const text = diagnostic('tests\\unit\\alpha.test.ts', 10, 'TS2345');

    expect(parseTscOutput(text).counts).toEqual({ [ALPHA]: { TS2345: 1 } });
  });

  test('keeps parentheses and spaces that are part of a file path', () => {
    const { parseTscOutput } = loadScript();
    const file = 'tests/unit/alpha (copy).test.ts';

    expect(parseTscOutput(diagnostic(file, 3, 'TS2345')).counts).toEqual({ [file]: { TS2345: 1 } });
  });

  test('an empty output has no counts and no global errors', () => {
    const { parseTscOutput } = loadScript();
    const result = parseTscOutput('');

    expect(result.counts).toEqual({});
    expect(result.globalErrors).toEqual([]);
  });

  test('an `error TS` line with no file goes to globalErrors and is not counted as a file', () => {
    const { parseTscOutput } = loadScript();
    const line = "error TS5058: The specified path does not exist: 'tsconfig.test.json'.";

    const result = parseTscOutput(line);
    expect(result.counts).toEqual({});
    expect(result.globalErrors).toHaveLength(1);
    expect(result.globalErrors[0]).toContain('TS5058');
  });

  test('records the first line of each file and code pair as a hint, and the hint is not part of the counts', () => {
    const { parseTscOutput } = loadScript();
    const text = [
      diagnostic(ALPHA, 40, 'TS2345'),
      diagnostic(ALPHA, 12, 'TS2345'),
      diagnostic(ALPHA, 7, 'TS2322'),
      diagnostic(BETA, 4, 'TS2307'),
    ].join('\n');

    const result = parseTscOutput(text);
    expect(result.firstLines).toEqual({ [ALPHA]: { TS2345: 12, TS2322: 7 }, [BETA]: { TS2307: 4 } });
    expect(result.counts).toEqual({ [ALPHA]: { TS2345: 2, TS2322: 1 }, [BETA]: { TS2307: 1 } });
  });

  test.each([
    [
      'the tsconfig itself',
      "tsconfig.test.json(1,35): error TS5069: Option 'declarationMap' cannot be specified without specifying option 'declaration' or option 'composite'.",
      'TS5069',
    ],
    ['an imported scripts/ file', "scripts/validate-kb-frontmatter.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'.", 'TS2322'],
    ['a directory that only starts like tests/', "tests-extra/alpha.test.ts(3,5): error TS2345: Argument of type 'string' is not assignable.", 'TS2345'],
  ])('an error attributed to %s is a global error, not a counted file error', (_label, line, code) => {
    const { parseTscOutput } = loadScript();

    const result = parseTscOutput([diagnostic(ALPHA, 10, 'TS2345'), line].join('\n'));
    expect(result.counts).toEqual({ [ALPHA]: { TS2345: 1 } });
    expect(result.globalErrors).toHaveLength(1);
    expect(result.globalErrors[0]).toContain(code);
  });

  test('a global error next to file errors is reported without hiding the file errors', () => {
    const { parseTscOutput } = loadScript();
    const text = [diagnostic(ALPHA, 10, 'TS2345'), "error TS5083: Cannot read file '/repo/tsconfig.json'."].join('\n');

    const result = parseTscOutput(text);
    expect(result.counts).toEqual({ [ALPHA]: { TS2345: 1 } });
    expect(result.globalErrors).toHaveLength(1);
    expect(result.globalErrors[0]).toContain('TS5083');
  });
});

describe('compareToBaseline', () => {
  const baseline: Counts = { [ALPHA]: { TS2345: 2 }, [BETA]: { TS2322: 1 } };

  test('counts equal to the baseline pass with nothing to lower', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 2 }, [BETA]: { TS2322: 1 } }, baseline);

    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
    expect(result.lowered).toEqual([]);
  });

  test('a baselined error that moves lines passes (same counts parsed from different lines)', () => {
    const { parseTscOutput, compareToBaseline } = loadScript();
    const moved = parseTscOutput([...errorsOf(ALPHA, 2, 300), diagnostic(BETA, 77, 'TS2322')].join('\n'));

    const result = compareToBaseline(moved.counts, baseline);
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
    expect(result.lowered).toEqual([]);
  });

  test('a pair above its baseline fails and is named with both counts', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 3 }, [BETA]: { TS2322: 1 } }, baseline);

    expect(result.ok).toBe(false);
    expect(result.offenders).toMatchObject([{ file: ALPHA, code: 'TS2345', current: 3, baseline: 2 }]);
  });

  test('a new code in a baselined file fails, with a baseline of zero', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 2, TS2322: 1 }, [BETA]: { TS2322: 1 } }, baseline);

    expect(result.ok).toBe(false);
    expect(result.offenders).toMatchObject([{ file: ALPHA, code: 'TS2322', current: 1, baseline: 0 }]);
  });

  test('a new file fails, with a baseline of zero', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ ...baseline, [GAMMA]: { TS2339: 4 } }, baseline);

    expect(result.ok).toBe(false);
    expect(result.offenders).toMatchObject([{ file: GAMMA, code: 'TS2339', current: 4, baseline: 0 }]);
  });

  test('every offender is reported, not only the first', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline(
      { [ALPHA]: { TS2345: 5 }, [BETA]: { TS2322: 1 }, [GAMMA]: { TS2339: 1 } },
      baseline,
    );

    expect(result.ok).toBe(false);
    expect(sortPairs(result.offenders)).toMatchObject([
      { file: ALPHA, code: 'TS2345', current: 5, baseline: 2 },
      { file: GAMMA, code: 'TS2339', current: 1, baseline: 0 },
    ]);
  });

  test('fewer errors than the baseline pass and are listed as lowered', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 1 }, [BETA]: { TS2322: 1 } }, baseline);

    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
    expect(result.lowered).toMatchObject([{ file: ALPHA, code: 'TS2345', current: 1, baseline: 2 }]);
  });

  test('a pair that no longer occurs, and a file that is fully fixed, are listed as lowered to zero', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 2 } }, { [BETA]: { TS2322: 1 }, [ALPHA]: { TS2345: 2, TS2322: 1 } });

    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
    expect(sortPairs(result.lowered)).toMatchObject([
      { file: BETA, code: 'TS2322', current: 0, baseline: 1 },
      { file: ALPHA, code: 'TS2322', current: 0, baseline: 1 },
    ]);
  });

  test('an offender and a lowered pair in the same run: the run fails and both are reported', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({ [ALPHA]: { TS2345: 3 }, [BETA]: {} }, baseline);

    expect(result.ok).toBe(false);
    expect(result.offenders).toMatchObject([{ file: ALPHA, code: 'TS2345', current: 3, baseline: 2 }]);
    expect(result.lowered).toMatchObject([{ file: BETA, code: 'TS2322', current: 0, baseline: 1 }]);
  });

  test('no errors against an empty baseline pass', () => {
    const { compareToBaseline } = loadScript();
    const result = compareToBaseline({}, {});

    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
    expect(result.lowered).toEqual([]);
  });
});

describe('buildBaseline', () => {
  test('returns the counts with the keys sorted at both levels', () => {
    const { buildBaseline } = loadScript();
    const built = buildBaseline({
      [GAMMA]: { TS7006: 1 },
      [ALPHA]: { TS2345: 2, TS2322: 1 },
      [BETA]: { TS2307: 1 },
    });

    expect(built).toEqual({
      [ALPHA]: { TS2322: 1, TS2345: 2 },
      [BETA]: { TS2307: 1 },
      [GAMMA]: { TS7006: 1 },
    });
    expect(Object.keys(built)).toEqual([BETA, ALPHA, GAMMA]);
    expect(Object.keys(built[ALPHA])).toEqual(['TS2322', 'TS2345']);
  });

  test('is a function of its input only: the same counts in another order serialise identically', () => {
    const { buildBaseline } = loadScript();
    const one = buildBaseline({ [ALPHA]: { TS2345: 2, TS2322: 1 }, [BETA]: { TS2307: 1 } });
    const other = buildBaseline({ [BETA]: { TS2307: 1 }, [ALPHA]: { TS2322: 1, TS2345: 2 } });

    expect(JSON.stringify(other)).toBe(JSON.stringify(one));
  });
});

/* ------------------------------------------------------------------ the script as a process */

interface Scenario {
  /** baseline file content: an object (written as the documented format), a raw string, or null for no file; default `{}` */
  baseline?: Counts | string | null;
  /** lines the stub tsc prints on stdout */
  tsc?: string[];
  /** exit status of the stub tsc; default 2 when it prints any line (as tsc does for errors), else 0 */
  tscStatus?: number;
  /** TEST_TSC points at a path that does not exist */
  tscMissing?: boolean;
  /** TEST_TSCONFIG, when set */
  tsconfig?: string;
  /** command line flags of the script */
  args?: string[];
}

interface ScriptRun {
  code: number;
  output: string;
  baselineText: () => string | null;
  tscArgs: () => string[] | null;
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The documented baseline format: sorted keys, two-space indent, trailing newline */
const formatBaseline = (counts: Counts): string => `${JSON.stringify(counts, null, 2)}\n`;

function runScript(scenario: Scenario = {}): ScriptRun {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'check-test-types-'));
  dirs.push(dir);

  const baselinePath = path.join(dir, 'typecheck-tests-baseline.json');
  const { baseline = {} } = scenario;
  if (baseline !== null) {
    fs.writeFileSync(baselinePath, typeof baseline === 'string' ? baseline : formatBaseline(baseline));
  }

  const lines = scenario.tsc ?? [];
  const status = scenario.tscStatus ?? (lines.length > 0 ? 2 : 0);
  const stubPath = scenario.tscMissing ? path.join(dir, 'no-such-tsc') : path.join(dir, 'tsc-stub.sh');
  const outputPath = path.join(dir, 'tsc-output.txt');
  const argsPath = path.join(dir, 'tsc-args.txt');
  fs.writeFileSync(outputPath, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  if (!scenario.tscMissing) {
    fs.writeFileSync(stubPath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsPath}'\ncat '${outputPath}'\nexit ${status}\n`, { mode: 0o755 });
  }

  const env: NodeJS.ProcessEnv = { ...process.env, TEST_TSC: stubPath, TEST_TYPE_BASELINE: baselinePath };
  delete env.TEST_TSCONFIG;
  if (scenario.tsconfig !== undefined) env.TEST_TSCONFIG = scenario.tsconfig;

  const run = spawnSync(process.execPath, [SCRIPT, ...(scenario.args ?? [])], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });

  const readIfPresent = (file: string): string | null => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  return {
    code: run.status ?? -1,
    output: `${run.stdout}${run.stderr}`,
    baselineText: () => readIfPresent(baselinePath),
    tscArgs: () => readIfPresent(argsPath)?.split('\n').filter((arg) => arg !== '') ?? null,
  };
}

/** Written with its keys already sorted, so a rewrite of an unchanged baseline is byte for byte the same */
const BASELINE: Counts = { [BETA]: { TS2322: 1 }, [ALPHA]: { TS2345: 2 } };
/** Errors that match BASELINE exactly: the passing control of every failure case below */
const MATCHING_LINES = [...errorsOf(ALPHA, 2), diagnostic(BETA, 4, 'TS2322')];
const MATCHING: Scenario = { baseline: BASELINE, tsc: MATCHING_LINES };
/** An error that tsc attributes to the tsconfig, a path outside src/ and tests/: a global error, never baselined */
const OUTSIDE_ERROR =
  "tsconfig.test.json(1,35): error TS5069: Option 'declarationMap' cannot be specified without specifying option 'declaration' or option 'composite'.";

/** Runs the passing control (must exit 0), then the failing variant; returns the variant's run */
function runFailingWithControl(failing: Scenario, control: Scenario = MATCHING): ScriptRun {
  const passing = runScript(control);
  expect(passing.code, `control run failed: ${passing.output}`).toBe(0);
  const result = runScript(failing);
  expect(result.code, result.output).toBeGreaterThan(0);
  return result;
}

describe('check-test-types.js: comparison against the baseline', () => {
  test('errors equal to the baseline pass and print nothing about lowering', () => {
    const run = runScript(MATCHING);

    expect(run.code, run.output).toBe(0);
    expect(run.output).not.toMatch(/can be lowered/i);
  });

  test('runs tsc with -p <TEST_TSCONFIG or tsconfig.test.json> --pretty false', () => {
    const byDefault = runScript(MATCHING);
    expect(byDefault.code, byDefault.output).toBe(0);
    expect(byDefault.tscArgs()).toEqual(['-p', 'tsconfig.test.json', '--pretty', 'false']);

    const overridden = runScript({ ...MATCHING, tsconfig: 'tmp/some-fixture/tsconfig.json' });
    expect(overridden.code, overridden.output).toBe(0);
    expect(overridden.tscArgs()).toEqual(['-p', 'tmp/some-fixture/tsconfig.json', '--pretty', 'false']);
  });

  test('a baselined error that moves to another line passes', () => {
    const run = runScript({ ...MATCHING, tsc: [...errorsOf(ALPHA, 2, 410), diagnostic(BETA, 90, 'TS2322')] });

    expect(run.code, run.output).toBe(0);
  });

  test('one more error of a baselined code fails and names the file and the code', () => {
    const run = runFailingWithControl({ ...MATCHING, tsc: [...errorsOf(ALPHA, 3), diagnostic(BETA, 4, 'TS2322')] });

    expect(run.output).toContain(ALPHA);
    expect(run.output).toContain('TS2345');
  });

  test('a failing run prints the first line of the offending pair as a hint', () => {
    const run = runFailingWithControl({ ...MATCHING, tsc: [...errorsOf(ALPHA, 3, 21), diagnostic(BETA, 4, 'TS2322')] });

    expect(run.output).toMatch(new RegExp(`${ALPHA}.*TS2345.*\\b21\\b`));
  });

  test('a new error code in a baselined file fails and names the file and the code', () => {
    const run = runFailingWithControl({ ...MATCHING, tsc: [...MATCHING_LINES, diagnostic(ALPHA, 80, 'TS2339')] });

    expect(run.output).toContain(ALPHA);
    expect(run.output).toContain('TS2339');
  });

  test('an error in a new file fails and names the file and the code', () => {
    const run = runFailingWithControl({ ...MATCHING, tsc: [...MATCHING_LINES, diagnostic(GAMMA, 3, 'TS2322')] });

    expect(run.output).toContain(GAMMA);
    expect(run.output).toContain('TS2322');
  });

  test('fewer errors than the baseline pass and print that the baseline can be lowered, with the command', () => {
    const run = runScript({ ...MATCHING, tsc: [...errorsOf(ALPHA, 1), diagnostic(BETA, 4, 'TS2322')] });

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/baseline can be lowered/i);
    expect(run.output).toContain('typecheck:tests:update');
  });

  test('a clean tsc run (exit 0, no output) against a non-empty baseline passes with the lowering note', () => {
    const run = runScript({ baseline: BASELINE, tsc: [], tscStatus: 0 });

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/baseline can be lowered/i);
  });

  test('a clean tsc run against an empty baseline passes', () => {
    const run = runScript({ baseline: {}, tsc: [], tscStatus: 0 });

    expect(run.code, run.output).toBe(0);
    expect(run.output).not.toMatch(/can be lowered/i);
  });
});

describe('check-test-types.js: fails closed', () => {
  test('a missing baseline file fails', () => {
    const run = runFailingWithControl({ ...MATCHING, baseline: null });

    expect(run.output).toMatch(/baseline/i);
  });

  test.each([
    ['text that is not JSON', 'this is not json'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a file entry that is not an object', JSON.stringify({ [ALPHA]: 3 })],
    ['a count that is not a number', JSON.stringify({ [ALPHA]: { TS2345: 'two' } })],
  ])('a malformed baseline fails: %s', (_label, raw) => {
    const run = runFailingWithControl({ ...MATCHING, baseline: raw });

    expect(run.output).toMatch(/baseline/i);
  });

  test('a tsc that cannot be found fails', () => {
    runFailingWithControl({ ...MATCHING, tscMissing: true });
  });

  test('tsc exiting non-zero with no output fails, even against an empty baseline', () => {
    runFailingWithControl({ baseline: {}, tsc: [], tscStatus: 2 }, { baseline: {}, tsc: [], tscStatus: 0 });
  });

  test('tsc exiting non-zero with output that holds no file error fails', () => {
    runFailingWithControl({ baseline: {}, tsc: ['something went wrong'], tscStatus: 1 }, { baseline: {}, tsc: [], tscStatus: 0 });
  });

  test('an `error TS` line with no file fails, even when every file error matches the baseline', () => {
    const run = runFailingWithControl({
      ...MATCHING,
      tsc: [...MATCHING_LINES, "error TS5083: Cannot read file '/repo/tsconfig.test.json'."],
    });

    expect(run.output).toContain('TS5083');
  });

  test('an error attributed to a file outside src/ and tests/ fails, even when every file error matches the baseline', () => {
    const run = runFailingWithControl({ ...MATCHING, tsc: [...MATCHING_LINES, OUTSIDE_ERROR] });

    expect(run.output).toContain('TS5069');
    expect(run.output).toContain('tsconfig.test.json');
  });

  test('tsc exiting with an error status and file errors that match the baseline is the normal case and passes', () => {
    const run = runScript({ ...MATCHING, tscStatus: 2 });

    expect(run.code, run.output).toBe(0);
  });
});

describe('check-test-types.js: every malformed baseline form fails closed and is never rewritten', () => {
  const ENTRY = { TS2345: 1 };
  /** Baseline contents that are valid JSON but not the documented `{ "<file under src/ or tests/>": { "TSnnnn": n >= 1 } }` */
  const MALFORMED_BASELINES: Array<[string, unknown]> = [
    ['a zero count', { [ALPHA]: { TS2345: 0 } }],
    ['a negative count', { [ALPHA]: { TS2345: -1 } }],
    ['a fractional count', { [ALPHA]: { TS2345: 1.5 } }],
    ['a key that is not a TypeScript error code', { [ALPHA]: { 'not-a-ts-code': 1 } }],
    ['an error code without digits', { [ALPHA]: { TS: 1 } }],
    ['a lower-case error code', { [ALPHA]: { ts2345: 1 } }],
    ['an error code with trailing text', { [ALPHA]: { 'TS2345x': 1 } }],
    ['an empty per-file object', { [ALPHA]: {} }],
    ['a path outside src/ and tests/', { 'scripts/unrelated.ts': ENTRY }],
    ['a path that only starts like tests/', { 'tests-extra/alpha.test.ts': ENTRY }],
    ['a path that holds a tests/ directory but does not start with it', { 'vendor/tests/alpha.test.ts': ENTRY }],
    ['an absolute path', { '/tests/unit/alpha.test.ts': ENTRY }],
    ['an absolute path through a tests/ directory', { '/home/user/repo/tests/unit/alpha.test.ts': ENTRY }],
    ['a Windows drive path', { 'C:/repo/tests/unit/alpha.test.ts': ENTRY }],
    ['a path with a .. segment', { 'tests/../scripts/unrelated.ts': ENTRY }],
    ['a path that climbs out of tests/ and back in', { 'tests/unit/../../tests/unit/alpha.test.ts': ENTRY }],
    ['a path with a backslash', { 'tests\\unit\\alpha.test.ts': ENTRY }],
    ['an empty path', { '': ENTRY }],
    ['a path with a leading ./', { './tests/unit/alpha.test.ts': ENTRY }],
    ['a path with a double slash', { 'tests//unit/alpha.test.ts': ENTRY }],
    ['a directory instead of a file', { 'tests/': ENTRY }],
    ['an unrelated file with a non-TypeScript code and a zero count', { 'scripts/unrelated.ts': { 'not-a-ts-code': 0 } }],
  ];

  const asText = (baseline: unknown): string => `${JSON.stringify(baseline, null, 2)}\n`;
  /** A baseline whose only count is the given JSON literal, written as text because JSON.stringify cannot (or would not) write it */
  const withCount = (literal: string): string => `{\n  "${ALPHA}": {\n    "TS2345": ${literal}\n  }\n}\n`;

  /**
   * Counts that `Number.isInteger` accepts but that are not safe integers: above Number.MAX_SAFE_INTEGER
   * (9007199254740991) every count a real run reports looks lower than the baseline, so nothing could fail
   * again. The other literals are the numeric edges around them, none of which may pass either.
   */
  const MALFORMED_COUNT_TEXTS: Array<[string, string]> = [
    ['a count of Number.MAX_SAFE_INTEGER + 1 (9007199254740992)', withCount('9007199254740992')],
    ['a count written as 9007199254740993, which no double represents', withCount('9007199254740993')],
    ['a count of 1e21', withCount('1e21')],
    ['a count of 1e308', withCount('1e308')],
    ['a count beyond the double range (1e999 parses to Infinity)', withCount('1e999')],
    ['a negative zero count', withCount('-0')],
    ['a count written as a string', withCount('"2"')],
    ['a count written as a boolean', withCount('true')],
    ['a null count', withCount('null')],
    ['a NaN count (not JSON)', withCount('NaN')],
    ['an Infinity count (not JSON)', withCount('Infinity')],
  ];

  const MALFORMED_TEXTS: Array<[string, string]> = [
    ...MALFORMED_BASELINES.map(([label, baseline]): [string, string] => [label, asText(baseline)]),
    ...MALFORMED_COUNT_TEXTS,
  ];

  const MODES: Array<[string, string[]]> = [
    ['check mode', []],
    ['--update', ['--update']],
    ['--update --allow-increase', ['--update', '--allow-increase']],
  ];

  describe.each(MODES)('%s', (_mode, args) => {
    test('control: a documented baseline with a clean tsc run passes in this mode', () => {
      const run = runScript({ baseline: {}, tsc: [], tscStatus: 0, args });

      expect(run.code, run.output).toBe(0);
    });

    // A clean tsc run is the case where an unusable baseline could be mistaken for a pass (nothing
    // to compare) or be overwritten by an update, which is why every form runs against it.
    test.each(MALFORMED_TEXTS)('%s: exits non-zero and leaves the file unchanged', (_label, raw) => {
      const run = runScript({ baseline: raw, tsc: [], tscStatus: 0, args });

      expect(run.code, run.output).toBeGreaterThan(0);
      expect(run.output).toMatch(/baseline .* cannot be used/i);
      expect(run.baselineText()).toBe(raw);
    });
  });

  test('the largest safe integer is still an accepted count (the boundary sits exactly above it)', () => {
    const run = runScript({ baseline: withCount(String(Number.MAX_SAFE_INTEGER)), tsc: [], tscStatus: 0 });

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/baseline can be lowered/i);
  });

  describe('the paths a baseline may name follow the same scope as the errors tsc reports', () => {
    const FIXTURE_TSCONFIG = 'tmp/some-fixture/tsconfig.json';
    const IN_FIXTURE = 'tmp/some-fixture/tests/alpha.test.ts';

    test('src/ and tests/ next to the tsconfig are in scope', () => {
      const run = runScript({
        baseline: { [IN_FIXTURE]: { TS2345: 2 } },
        tsc: errorsOf(IN_FIXTURE, 2),
        tsconfig: FIXTURE_TSCONFIG,
      });

      expect(run.code, run.output).toBe(0);
    });

    test('src/ and tests/ of the repository root stay in scope with another tsconfig', () => {
      const run = runScript({ ...MATCHING, tsconfig: FIXTURE_TSCONFIG });

      expect(run.code, run.output).toBe(0);
    });

    test('a directory of tmp/ that is not the tsconfig directory is out of scope', () => {
      const raw = `${JSON.stringify({ 'tmp/other-fixture/tests/alpha.test.ts': { TS2345: 1 } }, null, 2)}\n`;

      const run = runScript({ baseline: raw, tsc: [], tscStatus: 0, tsconfig: FIXTURE_TSCONFIG });

      expect(run.code, run.output).toBeGreaterThan(0);
      expect(run.output).toMatch(/baseline .* cannot be used/i);
      expect(run.baselineText()).toBe(raw);
    });
  });
});

describe('check-test-types.js --update', () => {
  const UPDATE = ['--update'];
  const MATCHING_UPDATE: Scenario = { ...MATCHING, args: UPDATE };

  test('lowers the baseline to the current counts and removes pairs that no longer occur', () => {
    const run = runScript({
      baseline: { [BETA]: { TS2322: 1 }, [ALPHA]: { TS2322: 1, TS2345: 3 } },
      tsc: errorsOf(ALPHA, 2),
      args: UPDATE,
    });

    expect(run.code, run.output).toBe(0);
    expect(run.baselineText()).toBe(formatBaseline({ [ALPHA]: { TS2345: 2 } }));
  });

  test('lowers a baseline to an empty object when tsc reports no error', () => {
    const run = runScript({ baseline: BASELINE, tsc: [], tscStatus: 0, args: UPDATE });

    expect(run.code, run.output).toBe(0);
    expect(run.baselineText()).toBe('{}\n');
  });

  test('leaves a baseline that already matches byte for byte unchanged', () => {
    const run = runScript(MATCHING_UPDATE);

    expect(run.code, run.output).toBe(0);
    expect(run.baselineText()).toBe(formatBaseline(BASELINE));
  });

  test('refuses when a count would rise: non-zero, offenders printed, file unchanged', () => {
    const before = formatBaseline(BASELINE);
    const run = runFailingWithControl(
      { ...MATCHING_UPDATE, tsc: [...errorsOf(ALPHA, 3), diagnostic(BETA, 4, 'TS2322')] },
      MATCHING_UPDATE,
    );

    expect(run.output).toContain(ALPHA);
    expect(run.output).toContain('TS2345');
    expect(run.baselineText()).toBe(before);
  });

  test.each([
    ['a new code in a baselined file', diagnostic(ALPHA, 80, 'TS2339'), ALPHA, 'TS2339'],
    ['a new file', diagnostic(GAMMA, 3, 'TS2322'), GAMMA, 'TS2322'],
  ])('refuses when a pair would appear (%s): non-zero, offenders printed, file unchanged', (_label, extra, file, code) => {
    const before = formatBaseline(BASELINE);
    const run = runFailingWithControl({ ...MATCHING_UPDATE, tsc: [...MATCHING_LINES, extra] }, MATCHING_UPDATE);

    expect(run.output).toContain(file);
    expect(run.output).toContain(code);
    expect(run.baselineText()).toBe(before);
  });

  test('refuses as a whole: a pair that could be lowered is not written when another pair would rise', () => {
    const before = formatBaseline(BASELINE);
    const run = runFailingWithControl(
      { ...MATCHING_UPDATE, tsc: [...errorsOf(ALPHA, 3)] },
      { ...MATCHING_UPDATE, tsc: [...errorsOf(ALPHA, 1), diagnostic(BETA, 4, 'TS2322')] },
    );

    expect(run.baselineText()).toBe(before);
  });

  test('refuses when the baseline file does not exist, and does not create it', () => {
    const run = runFailingWithControl({ ...MATCHING_UPDATE, baseline: null }, MATCHING_UPDATE);

    expect(run.output).toMatch(/baseline/i);
    expect(run.baselineText()).toBeNull();
  });

  test.each([
    ['tsc cannot be found', { tscMissing: true }],
    ['tsc exits non-zero with no output', { tsc: [], tscStatus: 2 }],
    ['tsc reports an error that belongs to no file', { tsc: [...errorsOf(ALPHA, 2), "error TS5083: Cannot read file '/repo/tsconfig.json'."] }],
    ['tsc reports an error attributed to a file outside src/ and tests/', { tsc: [...MATCHING_LINES, OUTSIDE_ERROR] }],
  ] as Array<[string, Partial<Scenario>]>)('does not rewrite the baseline when the type-check cannot run: %s', (_label, broken) => {
    const before = formatBaseline(BASELINE);
    const run = runFailingWithControl({ ...MATCHING_UPDATE, ...broken }, MATCHING_UPDATE);

    expect(run.baselineText()).toBe(before);
  });

  describe('with --allow-increase', () => {
    test('accepts a count that rises and records it', () => {
      const run = runScript({
        ...MATCHING_UPDATE,
        tsc: [...errorsOf(ALPHA, 3), diagnostic(BETA, 4, 'TS2322')],
        args: ['--update', '--allow-increase'],
      });

      expect(run.code, run.output).toBe(0);
      expect(run.baselineText()).toBe(formatBaseline({ [BETA]: { TS2322: 1 }, [ALPHA]: { TS2345: 3 } }));
    });

    test('accepts a pair that appears and records it with the keys sorted', () => {
      const run = runScript({
        ...MATCHING_UPDATE,
        tsc: [...MATCHING_LINES, diagnostic(GAMMA, 3, 'TS2322'), diagnostic(ALPHA, 80, 'TS2339')],
        args: ['--update', '--allow-increase'],
      });

      expect(run.code, run.output).toBe(0);
      expect(run.baselineText()).toBe(
        formatBaseline({
          [BETA]: { TS2322: 1 },
          [ALPHA]: { TS2339: 1, TS2345: 2 },
          [GAMMA]: { TS2322: 1 },
        }),
      );
    });

    test('creates the baseline file when it does not exist: the only way to create it', () => {
      const run = runScript({ ...MATCHING_UPDATE, baseline: null, args: ['--update', '--allow-increase'] });

      expect(run.code, run.output).toBe(0);
      expect(run.baselineText()).toBe(formatBaseline(BASELINE));
    });

    test('refuses an error attributed to a file outside src/ and tests/: it can never be recorded', () => {
      const before = formatBaseline(BASELINE);
      const forced: Scenario = { ...MATCHING_UPDATE, args: ['--update', '--allow-increase'] };
      const run = runFailingWithControl({ ...forced, tsc: [...MATCHING_LINES, OUTSIDE_ERROR] }, forced);

      expect(run.output).toContain('TS5069');
      expect(run.baselineText()).toBe(before);
      expect(run.baselineText()).not.toContain('tsconfig.test.json');
    });

    test('still does not rewrite the baseline when the type-check cannot run', () => {
      const before = formatBaseline(BASELINE);
      const forced: Scenario = { ...MATCHING_UPDATE, args: ['--update', '--allow-increase'] };
      const run = runFailingWithControl({ ...forced, tsc: [], tscStatus: 2 }, forced);

      expect(run.baselineText()).toBe(before);
    });
  });
});
