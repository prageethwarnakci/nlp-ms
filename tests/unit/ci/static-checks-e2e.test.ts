/**
 * End-to-end test of the lint and type-check ratchets for test code, on a fixture tree
 * (OpenSpec change check-test-code-with-ratchet, design D7: the integration-level evidence for a
 * tooling change, in place of a cluster integration test; the owner approved that exception with
 * the spec).
 *
 * Nothing here is mocked. Each case builds a small tree under the git-ignored `tmp/` of the
 * repository (a clean file, a baselined file, and the file or change the scenario is about) and
 * runs
 *  - the REAL `eslint` with the repository's `eslint.config.js`, with exactly the arguments of the
 *    `lint`, `lint:tighten` and `lint:baseline` scripts of `package.json` (read from it, with the
 *    `src/`, `tests/` and plugin package (`packages/agentic-tools/src` and `.../tests`) paths
 *    pointed at the fixture, plus `--suppressions-location` for the fixture's own suppressions
 *    file), and
 *  - the REAL `scripts/check-test-types.js` through the command of the `typecheck:tests` and
 *    `typecheck:tests:update` scripts, with `TEST_TSCONFIG` and `TEST_TYPE_BASELINE` pointing at
 *    the fixture and `tsc` left at its default (`npx tsc`).
 * Both tools run from the repository root, because suppressions and baselines are keyed by path
 * relative to the working directory (as `npm run` does). The fixture is removed afterwards.
 *
 * Every scenario of the spec has its positive and its negative case. A script missing from
 * `package.json` makes the case that needs it fail with that reason.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

vi.setConfig({ testTimeout: 120000 });

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TMP_ROOT = path.join(REPO_ROOT, 'tmp');
const ESLINT_BIN = path.join(REPO_ROOT, 'node_modules/eslint/bin/eslint.js');
const ANY_RULE = '@typescript-eslint/no-explicit-any';

/** Only what eslint, tsc and npx need: no credentials from the developer's environment reach them */
const ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'NODE_EXTRA_CA_CERTS'];

interface Run {
  code: number;
  output: string;
}

interface Fixture {
  /** relative to the repository root, forward slashes */
  dir: string;
  /** path of a fixture file relative to the repository root, forward slashes */
  file(relative: string): string;
  write(relative: string, content: string): void;
  read(relative: string): string | null;
  remove(relative: string): void;
}

const fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createFixture(files: Record<string, string | null>): Fixture {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const absolute = fs.mkdtempSync(path.join(TMP_ROOT, 'static-checks-e2e-'));
  fixtures.push(absolute);
  const dir = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
  const fixture: Fixture = {
    dir,
    file: (relative) => `${dir}/${relative}`,
    write: (relative, content) => {
      fs.mkdirSync(path.dirname(path.join(absolute, relative)), { recursive: true });
      fs.writeFileSync(path.join(absolute, relative), content);
    },
    read: (relative) => (fs.existsSync(path.join(absolute, relative)) ? fs.readFileSync(path.join(absolute, relative), 'utf8') : null),
    remove: (relative) => fs.rmSync(path.join(absolute, relative), { force: true }),
  };
  for (const [relative, content] of Object.entries(files)) {
    if (content !== null) fixture.write(relative, content);
  }
  return fixture;
}

function runProcess(args: string[], env: NodeJS.ProcessEnv = {}): Run {
  const base: NodeJS.ProcessEnv = { NODE_NO_WARNINGS: '1' };
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  const run = spawnSync(process.execPath, args, { cwd: REPO_ROOT, env: { ...base, ...env }, encoding: 'utf8', timeout: 90000 });
  return { code: run.status ?? -1, output: `${run.stdout}${run.stderr}` };
}

/** The words of a package.json script, so the cases run what `npm run <name>` runs */
function scriptWords(name: string): string[] {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const command = scripts[name];
  if (command === undefined) throw new Error(`package.json has no "${name}" script`);
  return command.trim().split(/\s+/);
}

/* ---------------------------------------------------------------------------------- lint */

const SUPPRESSIONS = 'eslint-suppressions.json';
const CLEAN = 'export const clean = 1;\n';
/** The plugin package, which `npm run lint` covers with the same config and suppressions file (#671) */
const PLUGIN = 'packages/agentic-tools';
/** an unused variable: one @typescript-eslint/no-unused-vars error */
const UNUSED_VARIABLE = 'export function run(): void {\n  const unused = 1;\n}\n';
/** `count` declarations that each trigger one @typescript-eslint/no-explicit-any error */
const anyUses = (count: number): string =>
  Array.from({ length: count }, (_, index) => `export const value${index + 1}: any = ${index + 1};\n`).join('');

interface LintTree {
  files?: Record<string, string | null>;
  /** error count per file recorded by the fixture's suppressions file; null for no file; default: baselined.test.ts with 3 */
  baseline?: Record<string, number> | null;
  /** extra suppressions entries written as given (their path is relative to the fixture) */
  extraEntries?: Record<string, Record<string, { count: number }>>;
}

function lintFixture({ files = {}, baseline = { 'tests/baselined.test.ts': 3 }, extraEntries = {} }: LintTree = {}): Fixture {
  const fixture = createFixture({
    'src/ok.ts': CLEAN,
    'tests/clean.test.ts': CLEAN,
    'tests/baselined.test.ts': anyUses(3),
    // The plugin package (#671): eslint exits 2 for a pattern that matches no file, so the fixture has some
    [`${PLUGIN}/src/ok.ts`]: CLEAN,
    [`${PLUGIN}/tests/clean.test.ts`]: CLEAN,
    ...files,
  });
  if (baseline !== null) {
    const entries: Record<string, Record<string, { count: number }>> = {};
    for (const [relative, count] of Object.entries(baseline)) entries[fixture.file(relative)] = { [ANY_RULE]: { count } };
    for (const [relative, rules] of Object.entries(extraEntries)) entries[fixture.file(relative)] = rules;
    fixture.write(SUPPRESSIONS, JSON.stringify(entries, null, 2));
  }
  return fixture;
}

/** Runs the real eslint with the arguments of the named package.json script, aimed at the fixture */
function runLint(script: 'lint' | 'lint:tighten' | 'lint:baseline', fixture: Fixture): Run {
  const [command, ...words] = scriptWords(script);
  if (command !== 'eslint') throw new Error(`the "${script}" script does not run eslint: ${command}`);
  const targets: Record<string, string> = {
    'src/': fixture.file('src'),
    'tests/': fixture.file('tests'),
    [`${PLUGIN}/src`]: fixture.file(`${PLUGIN}/src`),
    [`${PLUGIN}/tests`]: fixture.file(`${PLUGIN}/tests`),
  };
  return runProcess([ESLINT_BIN, ...words.map((word) => targets[word] ?? word), '--suppressions-location', fixture.file(SUPPRESSIONS)]);
}

const suppressionsOf = (fixture: Fixture): Record<string, Record<string, { count: number }>> =>
  JSON.parse(fixture.read(SUPPRESSIONS) ?? 'null') as Record<string, Record<string, { count: number }>>;

describe('npm run lint on a fixture tree (real eslint, repository config)', () => {
  test('a new test file with a forbidden any fails and is reported; the baselined file is not', () => {
    const fixture = lintFixture({ files: { 'tests/new-error.test.ts': anyUses(1) } });

    const run = runLint('lint', fixture);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(fixture.file('tests/new-error.test.ts'));
    expect(run.output).toContain(ANY_RULE);
    expect(run.output).not.toContain('baselined.test.ts');
  });

  test('the existing files, with their baselined errors, pass', () => {
    const run = runLint('lint', lintFixture());

    expect(run.code, run.output).toBe(0);
    expect(run.output).not.toContain(ANY_RULE);
  });

  test('a baselined file that gains an error of a baselined rule fails and every error of that rule in it is reported', () => {
    const fixture = lintFixture({ files: { 'tests/baselined.test.ts': anyUses(4) } });

    const run = runLint('lint', fixture);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(fixture.file('tests/baselined.test.ts'));
    expect(run.output.split(ANY_RULE).length - 1).toBe(4);
  });

  test('a baselined error that moves to another line passes', () => {
    const run = runLint('lint', lintFixture({ files: { 'tests/baselined.test.ts': `// moved down\n// by two lines\n${anyUses(3)}` } }));

    expect(run.code, run.output).toBe(0);
  });

  test('a fixed error still passes, and lint:tighten lowers the baseline to match and drops a fully fixed file', () => {
    const fixture = lintFixture({
      files: { 'tests/baselined.test.ts': anyUses(2), 'tests/fixed.test.ts': CLEAN },
      baseline: { 'tests/baselined.test.ts': 3, 'tests/fixed.test.ts': 1 },
    });

    const before = runLint('lint', fixture);
    expect(before.code, before.output).toBe(0);

    const tighten = runLint('lint:tighten', fixture);
    expect(tighten.code, tighten.output).toBe(0);
    expect(suppressionsOf(fixture)).toEqual({ [fixture.file('tests/baselined.test.ts')]: { [ANY_RULE]: { count: 2 } } });

    const after = runLint('lint', fixture);
    expect(after.code, after.output).toBe(0);
  });

  test('an error in src/ fails, because the baseline has no entry for it', () => {
    const fixture = lintFixture({ files: { 'src/bad.ts': anyUses(1) } });

    const run = runLint('lint', fixture);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(fixture.file('src/bad.ts'));
    expect(Object.keys(suppressionsOf(fixture)).filter((file) => file.startsWith(fixture.file('src/')))).toEqual([]);
  });

  test('an unused variable in the plugin src/ fails, because the baseline has no entry for it (#671)', () => {
    const fixture = lintFixture({ files: { [`${PLUGIN}/src/bad.ts`]: UNUSED_VARIABLE } });

    const run = runLint('lint', fixture);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(fixture.file(`${PLUGIN}/src/bad.ts`));
    expect(run.output).toContain('@typescript-eslint/no-unused-vars');
    expect(Object.keys(suppressionsOf(fixture)).filter((file) => file.startsWith(fixture.file(PLUGIN)))).toEqual([]);
  });

  test('a forbidden any in a plugin test fails, and the baselined file of tests/ is not reported (#671)', () => {
    const fixture = lintFixture({ files: { [`${PLUGIN}/tests/unit/bad.test.ts`]: anyUses(1) } });

    const run = runLint('lint', fixture);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(fixture.file(`${PLUGIN}/tests/unit/bad.test.ts`));
    expect(run.output).toContain(ANY_RULE);
    expect(run.output).not.toContain('baselined.test.ts');
  });
});

describe('npm run lint:baseline on a fixture tree (real eslint)', () => {
  test('creates the baseline file from the current errors of tests/, after which lint passes', () => {
    // An empty baseline records nothing, so the new error fails. (With an explicit
    // --suppressions-location, as here, eslint exits 2 for a file that does not exist; with the
    // default location, which the npm scripts use, it lints without suppressions. Either way the
    // file is created by lint:baseline, which is what this case drives from "no file".)
    const fixture = lintFixture({ files: { 'tests/new-error.test.ts': anyUses(1) }, baseline: {} });

    const before = runLint('lint', fixture);
    expect(before.code, before.output).toBe(1);

    fixture.remove(SUPPRESSIONS);
    const baseline = runLint('lint:baseline', fixture);
    expect(baseline.code, baseline.output).toBe(0);
    expect(suppressionsOf(fixture)).toEqual({
      [fixture.file('tests/baselined.test.ts')]: { [ANY_RULE]: { count: 3 } },
      [fixture.file('tests/new-error.test.ts')]: { [ANY_RULE]: { count: 1 } },
    });

    const after = runLint('lint', fixture);
    expect(after.code, after.output).toBe(0);
  });

  test('never records src/, and keeps the entries of files it did not lint', () => {
    const fixture = lintFixture({
      files: { 'src/bad.ts': anyUses(1) },
      baseline: { 'tests/baselined.test.ts': 1 },
      extraEntries: { 'tests/removed.test.ts': { 'no-console': { count: 5 } } },
    });

    const baseline = runLint('lint:baseline', fixture);
    expect(baseline.code, baseline.output).toBe(0);
    const entries = suppressionsOf(fixture);
    expect(entries[fixture.file('tests/removed.test.ts')]).toEqual({ 'no-console': { count: 5 } });
    expect(entries[fixture.file('tests/baselined.test.ts')]).toEqual({ [ANY_RULE]: { count: 3 } });
    expect(Object.keys(entries).filter((file) => file.startsWith(fixture.file('src/')))).toEqual([]);

    const after = runLint('lint', fixture);
    expect(after.code, after.output).toBe(1);
    expect(after.output).toContain(fixture.file('src/bad.ts'));
  });
});

/* ------------------------------------------------------------------------------ type-check */

const TYPE_BASELINE = 'typecheck-tests-baseline.json';
const TSCONFIG = {
  compilerOptions: { noEmit: true, strict: true, target: 'ES2022', module: 'esnext', moduleResolution: 'bundler', skipLibCheck: true, types: [] },
  include: ['src/**/*', 'tests/**/*.ts'],
};
/** `count` calls with an argument of the wrong type: one TS2345 error each */
const wrongCalls = (count: number): string =>
  `function take(value: number): number {\n  return value;\n}\n${Array.from({ length: count }, (_, index) => `take('${index + 1}');\n`).join('')}export {};\n`;
/** a file with exactly one TS2322 error */
const WRONG_ASSIGNMENT = "export const text: string = 1;\n";

interface TypeTree {
  files?: Record<string, string | null>;
  /** TS2345 count per file recorded by the fixture baseline; null for no file; default: baselined.test.ts with 2 */
  baseline?: Record<string, Record<string, number>> | null;
}

function typeFixture({ files = {}, baseline = { 'tests/baselined.test.ts': { TS2345: 2 } } }: TypeTree = {}): Fixture {
  const fixture = createFixture({
    'tsconfig.json': JSON.stringify(TSCONFIG),
    'src/ok.ts': 'export const ok: number = 1;\n',
    'tests/clean.test.ts': CLEAN,
    'tests/baselined.test.ts': wrongCalls(2),
    ...files,
  });
  if (baseline !== null) fixture.write(TYPE_BASELINE, formatBaseline(fixture, baseline));
  return fixture;
}

/** The baseline file as the update command writes it, with the fixture's path prefix on every file */
function formatBaseline(fixture: Fixture, baseline: Record<string, Record<string, number>>): string {
  const entries: Record<string, Record<string, number>> = {};
  for (const relative of Object.keys(baseline).sort()) entries[fixture.file(relative)] = baseline[relative];
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** Runs the real script with the arguments of the named package.json script, aimed at the fixture */
function runTypecheck(script: 'typecheck:tests' | 'typecheck:tests:update', fixture: Fixture, options: { extra?: string[]; tsconfig?: string } = {}): Run {
  const [command, ...words] = scriptWords(script);
  if (command !== 'node') throw new Error(`the "${script}" script does not run node: ${command}`);
  return runProcess([...words, ...(options.extra ?? [])], {
    TEST_TSCONFIG: options.tsconfig ?? fixture.file('tsconfig.json'),
    TEST_TYPE_BASELINE: path.join(REPO_ROOT, fixture.file(TYPE_BASELINE)),
  });
}

describe('npm run typecheck:tests on a fixture tree (real script, real tsc)', () => {
  test('the existing files, with their baselined errors, pass', () => {
    const run = runTypecheck('typecheck:tests', typeFixture());

    expect(run.code, run.output).toBe(0);
    expect(run.output).not.toMatch(/can be lowered/i);
  });

  test('a new test file with a type error fails and names the file and the error code', () => {
    const fixture = typeFixture({ files: { 'tests/new-error.test.ts': WRONG_ASSIGNMENT } });

    const run = runTypecheck('typecheck:tests', fixture);

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toContain(fixture.file('tests/new-error.test.ts'));
    expect(run.output).toContain('TS2322');
  });

  test('one more error of a baselined code in a baselined file fails and names the file and the code', () => {
    const fixture = typeFixture({ files: { 'tests/baselined.test.ts': wrongCalls(3) } });

    const run = runTypecheck('typecheck:tests', fixture);

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toContain(fixture.file('tests/baselined.test.ts'));
    expect(run.output).toContain('TS2345');
  });

  test('a type error in src/ fails the same way', () => {
    const fixture = typeFixture({ files: { 'src/bad.ts': "export const count: number = 'x';\n" } });

    const run = runTypecheck('typecheck:tests', fixture);

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toContain(fixture.file('src/bad.ts'));
    expect(run.output).toContain('TS2322');
  });

  test('a baselined error that moves to another line passes', () => {
    const run = runTypecheck('typecheck:tests', typeFixture({ files: { 'tests/baselined.test.ts': `// moved down\n// by two lines\n${wrongCalls(2)}` } }));

    expect(run.code, run.output).toBe(0);
  });

  test('fewer errors than the baseline pass and print that the baseline can be lowered, with the command', () => {
    const run = runTypecheck('typecheck:tests', typeFixture({ files: { 'tests/baselined.test.ts': wrongCalls(1) } }));

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/baseline can be lowered/i);
    expect(run.output).toContain('typecheck:tests:update');
  });

  test('a baseline entry for a file that no longer exists passes with the lowering note', () => {
    const fixture = typeFixture({ baseline: { 'tests/baselined.test.ts': { TS2345: 2 }, 'tests/removed.test.ts': { TS2322: 1 } } });

    const run = runTypecheck('typecheck:tests', fixture);

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/baseline can be lowered/i);
  });

  test('a tsconfig that does not exist fails (tsc reports an error that belongs to no file)', () => {
    const fixture = typeFixture();

    const run = runTypecheck('typecheck:tests', fixture, { tsconfig: fixture.file('no-such-tsconfig.json') });

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toContain('TS5058');
  });

  test('a tsconfig with an invalid option fails instead of passing, and the error is never recorded in the baseline', () => {
    const fixture = typeFixture();
    fixture.write('tsconfig.broken.json', JSON.stringify({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, declaration: false, declarationMap: true } }));
    const before = fixture.read(TYPE_BASELINE);

    const run = runTypecheck('typecheck:tests', fixture, { tsconfig: fixture.file('tsconfig.broken.json') });

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toContain('TS5069');

    // tsc attributes TS5069 to the tsconfig file, a path outside src/ and tests/, so it is a global error
    const forced = runTypecheck('typecheck:tests:update', fixture, { tsconfig: fixture.file('tsconfig.broken.json'), extra: ['--allow-increase'] });
    expect(forced.code, forced.output).toBeGreaterThan(0);
    expect(forced.output).toContain('TS5069');
    expect(fixture.read(TYPE_BASELINE)).toBe(before);
  });

  test('a missing baseline file fails', () => {
    const run = runTypecheck('typecheck:tests', typeFixture({ baseline: null }));

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(run.output).toMatch(/baseline/i);
  });
});

describe('npm run typecheck:tests:update on a fixture tree (real script, real tsc)', () => {
  test('lowers the baseline to match fewer errors, after which the check passes without the note', () => {
    const fixture = typeFixture({ files: { 'tests/baselined.test.ts': wrongCalls(1) } });

    const update = runTypecheck('typecheck:tests:update', fixture);
    expect(update.code, update.output).toBe(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(formatBaseline(fixture, { 'tests/baselined.test.ts': { TS2345: 1 } }));

    const after = runTypecheck('typecheck:tests', fixture);
    expect(after.code, after.output).toBe(0);
    expect(after.output).not.toMatch(/can be lowered/i);
  });

  test('refuses to raise the baseline for a new error, and accepts it only with --allow-increase', () => {
    const fixture = typeFixture({ files: { 'tests/new-error.test.ts': WRONG_ASSIGNMENT } });
    const before = fixture.read(TYPE_BASELINE);

    const refused = runTypecheck('typecheck:tests:update', fixture);
    expect(refused.code, refused.output).toBeGreaterThan(0);
    expect(refused.output).toContain(fixture.file('tests/new-error.test.ts'));
    expect(refused.output).toContain('TS2322');
    expect(fixture.read(TYPE_BASELINE)).toBe(before);

    const forced = runTypecheck('typecheck:tests:update', fixture, { extra: ['--allow-increase'] });
    expect(forced.code, forced.output).toBe(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(
      formatBaseline(fixture, { 'tests/baselined.test.ts': { TS2345: 2 }, 'tests/new-error.test.ts': { TS2322: 1 } }),
    );

    const after = runTypecheck('typecheck:tests', fixture);
    expect(after.code, after.output).toBe(0);
  });

  test('refuses to raise the count of a baselined code, and accepts it only with --allow-increase', () => {
    const fixture = typeFixture({ files: { 'tests/baselined.test.ts': wrongCalls(3) } });
    const before = fixture.read(TYPE_BASELINE);

    const refused = runTypecheck('typecheck:tests:update', fixture);
    expect(refused.code, refused.output).toBeGreaterThan(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(before);

    const forced = runTypecheck('typecheck:tests:update', fixture, { extra: ['--allow-increase'] });
    expect(forced.code, forced.output).toBe(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(formatBaseline(fixture, { 'tests/baselined.test.ts': { TS2345: 3 } }));
  });

  test('without a baseline file it refuses and creates nothing; --allow-increase is the only way to create it', () => {
    const fixture = typeFixture({ baseline: null });

    const refused = runTypecheck('typecheck:tests:update', fixture);
    expect(refused.code, refused.output).toBeGreaterThan(0);
    expect(fixture.read(TYPE_BASELINE)).toBeNull();

    const created = runTypecheck('typecheck:tests:update', fixture, { extra: ['--allow-increase'] });
    expect(created.code, created.output).toBe(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(formatBaseline(fixture, { 'tests/baselined.test.ts': { TS2345: 2 } }));

    const after = runTypecheck('typecheck:tests', fixture);
    expect(after.code, after.output).toBe(0);
  });

  test('does not rewrite the baseline when tsc cannot run', () => {
    const fixture = typeFixture();
    const before = fixture.read(TYPE_BASELINE);
    const control = runTypecheck('typecheck:tests:update', fixture);
    expect(control.code, control.output).toBe(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(before);

    const run = runTypecheck('typecheck:tests:update', fixture, { tsconfig: fixture.file('no-such-tsconfig.json') });

    expect(run.code, run.output).toBeGreaterThan(0);
    expect(fixture.read(TYPE_BASELINE)).toBe(before);
  });
});
