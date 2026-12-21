/**
 * Unit test: repository state of the lint and type-check ratchets for test code
 * (OpenSpec change check-test-code-with-ratchet, design D2, D3, D4, D6 and D7).
 *
 * Pins what must be committed for the two checks to exist and to stay honest:
 *  - the baselines (`eslint-suppressions.json`, `typecheck-tests-baseline.json`): present, shaped as
 *    documented, no `src/` entry, every file they name still exists, and a total at most the
 *    ceiling below, so absorbing new errors into a regenerated baseline needs a visible edit to
 *    this file as well as to the baseline;
 *  - the `package.json` scripts, with exactly the documented commands (the build's own lint stays
 *    on `src/`, so the tests and the plugin package `packages/agentic-tools/` are linted once, in
 *    the standalone step);
 *  - `tsconfig.test.json` (via `tsc --showConfig`): lists every `tests/**` `.ts` file on disk, test
 *    files and helpers alike, and nothing outside `src/` and `tests/`;
 *  - the workflow shape: `ci.yml` (job `build`) runs the lint step and then, after the build step,
 *    `npm run typecheck:tests`, and a tests-only change is not path-ignored.
 *
 * Nothing in the repository is modified; every case reads files or runs `tsc --showConfig`.
 */

import { describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

/**
 * Ceilings (design D4): the totals the baselines had when they were created, measured on main
 * `3be37ac5`. Raising either number is the visible edit that lets a regenerated baseline grow.
 * Tightening a baseline never needs a change here; a burn-down change may lower the numbers.
 * TYPE_ERROR_CEILING was lowered from 107 to 80 on 2026-11-28, after the vitest 4 upgrade.
 */
const LINT_ERROR_CEILING = 806;
const TYPE_ERROR_CEILING = 80;

const REPO_ROOT = path.resolve(__dirname, '../../..');
const repoPath = (...segments: string[]): string => path.join(REPO_ROOT, ...segments);

const SUPPRESSIONS_FILE = 'eslint-suppressions.json';
const TYPE_BASELINE_FILE = 'typecheck-tests-baseline.json';

type SuppressionsFile = Record<string, Record<string, { count: number }>>;
type TypeBaselineFile = Record<string, Record<string, number>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPositiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Problems with the documented `{ "<file>": { "<rule>": { "count": N } } }` shape; empty when it is right */
function suppressionsProblems(data: unknown): string[] {
  if (!isRecord(data)) return ['not an object'];
  const problems: string[] = [];
  for (const [file, rules] of Object.entries(data)) {
    if (!isRecord(rules) || Object.keys(rules).length === 0) {
      problems.push(`${file}: no rules`);
      continue;
    }
    for (const [rule, entry] of Object.entries(rules)) {
      if (!isRecord(entry) || !isPositiveInteger(entry.count)) problems.push(`${file} ${rule}: count is not a positive integer`);
    }
  }
  return problems;
}

/** Problems with the documented `{ "<file>": { "TSnnnn": N } }` shape; empty when it is right */
function typeBaselineProblems(data: unknown): string[] {
  if (!isRecord(data)) return ['not an object'];
  const problems: string[] = [];
  for (const [file, codes] of Object.entries(data)) {
    if (!isRecord(codes) || Object.keys(codes).length === 0) {
      problems.push(`${file}: no error codes`);
      continue;
    }
    for (const [code, count] of Object.entries(codes)) {
      if (!/^TS\d+$/.test(code)) problems.push(`${file}: ${code} is not an error code`);
      if (!isPositiveInteger(count)) problems.push(`${file} ${code}: count is not a positive integer`);
    }
  }
  return problems;
}

const lintTotal = (data: SuppressionsFile): number =>
  Object.values(data).reduce((sum, rules) => sum + Object.values(rules).reduce((inner, entry) => inner + entry.count, 0), 0);
const typeTotal = (data: TypeBaselineFile): number =>
  Object.values(data).reduce((sum, codes) => sum + Object.values(codes).reduce((inner, count) => inner + count, 0), 0);

function readCommitted(file: string): { text: string; data: unknown } {
  const location = repoPath(file);
  expect(fs.existsSync(location), `${file} is not committed at the repository root`).toBe(true);
  const text = fs.readFileSync(location, 'utf8');
  return { text, data: JSON.parse(text) as unknown };
}

describe('baseline helpers (self-test: the checks below can fail)', () => {
  test('a wrong suppressions shape is reported, the documented one is not', () => {
    expect(suppressionsProblems({ 'tests/a.test.ts': { 'no-undef': { count: 2 } } })).toEqual([]);
    expect(suppressionsProblems([])).not.toEqual([]);
    expect(suppressionsProblems({ 'tests/a.test.ts': { 'no-undef': 2 } })).not.toEqual([]);
    expect(suppressionsProblems({ 'tests/a.test.ts': { 'no-undef': { count: 0 } } })).not.toEqual([]);
    expect(suppressionsProblems({ 'tests/a.test.ts': {} })).not.toEqual([]);
  });

  test('a wrong type baseline shape is reported, the documented one is not', () => {
    expect(typeBaselineProblems({ 'tests/a.test.ts': { TS2345: 3 } })).toEqual([]);
    expect(typeBaselineProblems([])).not.toEqual([]);
    expect(typeBaselineProblems({ 'tests/a.test.ts': { 2345: 3 } })).not.toEqual([]);
    expect(typeBaselineProblems({ 'tests/a.test.ts': { TS2345: '3' } })).not.toEqual([]);
    expect(typeBaselineProblems({ 'tests/a.test.ts': {} })).not.toEqual([]);
  });

  test('a baseline regenerated above its ceiling is above it, a tightened one is not', () => {
    expect(lintTotal({ 'tests/a.test.ts': { 'no-undef': { count: LINT_ERROR_CEILING + 1 } } })).toBeGreaterThan(LINT_ERROR_CEILING);
    expect(lintTotal({ 'tests/a.test.ts': { 'no-undef': { count: LINT_ERROR_CEILING - 1 } } })).toBeLessThanOrEqual(LINT_ERROR_CEILING);
    expect(typeTotal({ 'tests/a.test.ts': { TS2345: TYPE_ERROR_CEILING + 1 } })).toBeGreaterThan(TYPE_ERROR_CEILING);
    expect(typeTotal({ 'tests/a.test.ts': { TS2345: TYPE_ERROR_CEILING - 1 } })).toBeLessThanOrEqual(TYPE_ERROR_CEILING);
  });

  test('totals add up across files and rules', () => {
    expect(lintTotal({ 'tests/a.test.ts': { r1: { count: 2 }, r2: { count: 3 } }, 'tests/b.test.ts': { r1: { count: 4 } } })).toBe(9);
    expect(typeTotal({ 'tests/a.test.ts': { TS2345: 2, TS2322: 3 }, 'tests/b.test.ts': { TS2307: 4 } })).toBe(9);
  });
});

describe('eslint-suppressions.json (the lint baseline)', () => {
  test('is committed at the repository root with the documented shape', () => {
    expect(suppressionsProblems(readCommitted(SUPPRESSIONS_FILE).data)).toEqual([]);
  });

  test('has no entry for a file under src/ (an error in src/ must fail as it does today)', () => {
    const data = readCommitted(SUPPRESSIONS_FILE).data as SuppressionsFile;
    const srcEntries = Object.keys(data).filter((file) => file.startsWith('src/'));

    expect(srcEntries).toEqual([]);
  });

  test('names only files under tests/, with paths relative to the repository root', () => {
    const data = readCommitted(SUPPRESSIONS_FILE).data as SuppressionsFile;
    const elsewhere = Object.keys(data).filter((file) => !file.startsWith('tests/'));

    expect(elsewhere).toEqual([]);
  });

  test(`records at most ${LINT_ERROR_CEILING} errors in total (the ceiling of design D4)`, () => {
    const data = readCommitted(SUPPRESSIONS_FILE).data as SuppressionsFile;

    expect(lintTotal(data)).toBeLessThanOrEqual(LINT_ERROR_CEILING);
  });
});

describe('typecheck-tests-baseline.json (the type-check baseline)', () => {
  test('is committed at the repository root with the documented shape', () => {
    expect(typeBaselineProblems(readCommitted(TYPE_BASELINE_FILE).data)).toEqual([]);
  });

  test('is written the way the update command writes it: sorted keys, two-space indent, trailing newline', () => {
    const { text, data } = readCommitted(TYPE_BASELINE_FILE);
    // "Sorted" is the order of Array.prototype.sort() without a comparator (UTF-16 code units)
    const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = Object.fromEntries(
      Object.entries(data as TypeBaselineFile)
        .sort(byKey)
        .map(([file, codes]) => [file, Object.fromEntries(Object.entries(codes).sort(byKey))]),
    );

    expect(text).toBe(`${JSON.stringify(sorted, null, 2)}\n`);
  });

  test('names only files that exist on disk, under src/ or tests/', () => {
    const data = readCommitted(TYPE_BASELINE_FILE).data as TypeBaselineFile;
    const files = Object.keys(data);

    expect(files.filter((file) => !fs.existsSync(repoPath(file)))).toEqual([]);
    expect(files.filter((file) => !file.startsWith('src/') && !file.startsWith('tests/'))).toEqual([]);
  });

  test(`records at most ${TYPE_ERROR_CEILING} errors in total (the ceiling of design D4)`, () => {
    const data = readCommitted(TYPE_BASELINE_FILE).data as TypeBaselineFile;

    expect(typeTotal(data)).toBeLessThanOrEqual(TYPE_ERROR_CEILING);
  });
});

describe('package.json scripts', () => {
  const scripts = (): Record<string, string> =>
    (JSON.parse(fs.readFileSync(repoPath('package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

  test.each([
    // The plugin package (#671) is linted with the root config and the one shared suppressions file,
    // which has no entry for it, so an error there fails
    ['lint', 'eslint src/ tests/ packages/agentic-tools/src packages/agentic-tools/tests --pass-on-unpruned-suppressions'],
    ['lint:src', 'eslint src/'],
    ['prebuild', 'npm run clean && npm run lint:src'],
    ['lint:tighten', 'eslint src/ tests/ --prune-suppressions'],
    ['lint:baseline', 'eslint tests/ --suppress-all'],
    ['typecheck:tests', 'node scripts/check-test-types.js'],
    ['typecheck:tests:update', 'node scripts/check-test-types.js --update'],
  ])('%s is `%s`', (name, command) => {
    expect(scripts()[name]).toBe(command);
  });

  test('the build is unchanged and still compiles src/ only (the root tsconfig.json is not the test config)', () => {
    const rootConfig = JSON.parse(fs.readFileSync(repoPath('tsconfig.json'), 'utf8')) as { include: string[] };

    expect(scripts().build).toBe('tsc --sourceMap false');
    expect(rootConfig.include).toEqual(['src/**/*']);
  });
});

describe('tsconfig.test.json (the type-check configuration)', () => {
  interface ShowConfig {
    files?: string[];
    compilerOptions: Record<string, unknown>;
  }

  /** Files under `dir` (relative to the repository root, forward slashes) whose name ends in `.ts` */
  function listTypeScript(dir: string): string[] {
    return fs.readdirSync(repoPath(dir), { withFileTypes: true }).flatMap((entry) => {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return listTypeScript(relative);
      return entry.name.endsWith('.ts') ? [relative] : [];
    });
  }

  let resolved: { config: ShowConfig; files: string[] } | undefined;

  /** `tsc --showConfig` of the real configuration, run once (about a second) and shared by the cases */
  function showConfig(): { config: ShowConfig; files: string[] } {
    if (resolved) return resolved;
    const run = spawnSync(process.execPath, [repoPath('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.test.json', '--showConfig'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(run.status, `tsc -p tsconfig.test.json --showConfig failed:\n${run.stdout}${run.stderr}`).toBe(0);
    const config = JSON.parse(run.stdout) as ShowConfig;
    resolved = { config, files: (config.files ?? []).map((file) => file.replace(/^\.\//, '')) };
    return resolved;
  }

  test('lists every .ts file under tests/ that exists on disk, test files and helpers alike', () => {
    const { files } = showConfig();
    const onDisk = listTypeScript('tests');
    expect(onDisk.length).toBeGreaterThan(0);

    expect(onDisk.filter((file) => !files.includes(file))).toEqual([]);
  });

  test('lists every *.test.ts file (the root tsconfig.json excludes them, this one must not)', () => {
    const { files } = showConfig();
    const testFiles = listTypeScript('tests').filter((file) => file.endsWith('.test.ts'));
    expect(testFiles.length).toBeGreaterThan(0);

    expect(testFiles.filter((file) => !files.includes(file))).toEqual([]);
  });

  test('lists every .ts file under src/', () => {
    const { files } = showConfig();

    expect(listTypeScript('src').filter((file) => !files.includes(file))).toEqual([]);
  });

  test('lists no file outside src/ and tests/', () => {
    const { files } = showConfig();

    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => !file.startsWith('src/') && !file.startsWith('tests/'))).toEqual([]);
  });

  test('checks without emitting and without the options that make tsc report an error that belongs to no file', () => {
    const { config } = showConfig();

    expect(config.compilerOptions.noEmit).toBe(true);
    expect(Boolean(config.compilerOptions.declarationMap) && !config.compilerOptions.declaration).toBe(false);
  });

  test('uses module esnext and moduleResolution bundler (the 110 of the baseline ceiling was measured with them)', () => {
    const { config } = showConfig();

    expect(String(config.compilerOptions.module).toLowerCase()).toBe('esnext');
    expect(String(config.compilerOptions.moduleResolution).toLowerCase()).toBe('bundler');
  });
});

describe('workflows run both checks', () => {
  interface Step {
    name?: string;
    run?: string;
    if?: string | boolean;
    'continue-on-error'?: boolean | string;
  }
  interface Job {
    steps?: Step[];
    'continue-on-error'?: boolean | string;
  }
  interface Workflow {
    on?: Record<string, { 'paths-ignore'?: string[] } | null>;
    jobs?: Record<string, Job>;
  }

  const loadWorkflow = (file: string): Workflow =>
    yaml.load(fs.readFileSync(repoPath('.github/workflows', file), 'utf8')) as Workflow;

  /** Index of the first step whose command ends with `npm run <script>` (devbox prefix optional) */
  const stepRunning = (steps: Step[], script: string): number =>
    steps.findIndex((step) => new RegExp(`(^|\\s)npm run ${script.replace(/[:.]/g, '\\$&')}\\s*$`).test((step.run ?? '').trim()));

  const WORKFLOWS: Array<[string, string]> = [['ci.yml', 'build']];

  describe.each(WORKFLOWS)('%s (job %s)', (file, jobName) => {
    const steps = (): Step[] => loadWorkflow(file).jobs?.[jobName]?.steps ?? [];

    test('runs the lint step, then the build step, then `npm run typecheck:tests`', () => {
      const all = steps();
      const lint = stepRunning(all, 'lint');
      const build = stepRunning(all, 'build');
      const typecheck = stepRunning(all, 'typecheck:tests');

      expect(lint, 'no step runs `npm run lint`').toBeGreaterThanOrEqual(0);
      expect(build, 'no step runs `npm run build`').toBeGreaterThan(lint);
      expect(typecheck, 'no step runs `npm run typecheck:tests` after the build step').toBeGreaterThan(build);
    });

    test('a failure of the lint step or the type-check step fails the job (no condition, no continue-on-error)', () => {
      const all = steps();
      const lint = stepRunning(all, 'lint');
      const typecheck = stepRunning(all, 'typecheck:tests');
      expect(lint).toBeGreaterThanOrEqual(0);
      expect(typecheck).toBeGreaterThanOrEqual(0);

      for (const step of [all[lint], all[typecheck]]) {
        expect(step.if, `${step.name}: has an if condition`).toBeUndefined();
        expect(step['continue-on-error'], `${step.name}: continue-on-error`).toBeUndefined();
      }
      expect(loadWorkflow(file).jobs?.[jobName]?.['continue-on-error']).toBeUndefined();
    });
  });

  test('the retired manual fork-PR workflow is gone (issue #475)', () => {
    expect(fs.existsSync(repoPath('.github/workflows/test-fork-pr.yml'))).toBe(false);
  });

  /** The GitHub `paths-ignore` glob subset the workflow uses: `**`, `*` and literal text */
  function globToRegExp(glob: string): RegExp {
    let source = '';
    for (let index = 0; index < glob.length; index++) {
      if (glob.startsWith('**/', index)) {
        source += '(?:.*/)?';
        index += 2;
      } else if (glob.startsWith('**', index)) {
        source += '.*';
        index += 1;
      } else if (glob[index] === '*') {
        source += '[^/]*';
      } else {
        source += glob[index].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      }
    }
    return new RegExp(`^${source}$`);
  }
  const ignored = (patterns: string[], changedFile: string): boolean => patterns.some((pattern) => globToRegExp(pattern).test(changedFile));

  test('the path matcher ignores a documentation change and would ignore a tests change if a pattern covered it', () => {
    expect(ignored(['**/*.md', 'docs/**'], 'docs/guide/setup.md')).toBe(true);
    expect(ignored(['**/*.md', 'docs/**'], 'README.md')).toBe(true);
    expect(ignored(['**/*.md', 'docs/**'], 'tests/unit/ci/new-case.test.ts')).toBe(false);
    expect(ignored(['**/*.md', 'tests/**'], 'tests/unit/ci/new-case.test.ts')).toBe(true);
  });

  test.each(['pull_request'])('ci.yml does not path-ignore a change that touches only a file under tests/ (%s)', (event) => {
    const trigger = loadWorkflow('ci.yml').on?.[event];
    const patterns = trigger?.['paths-ignore'] ?? [];
    expect(patterns.length, `ci.yml has no paths-ignore for ${event}: the matcher below would prove nothing`).toBeGreaterThan(0);

    expect(ignored(patterns, 'tests/unit/ci/new-case.test.ts')).toBe(false);
    expect(ignored(patterns, 'tests/integration/helpers/new-helper.ts')).toBe(false);
  });

  test('ci.yml has no path filter on its push trigger, so a change that touches only a file under tests/ starts it (#570)', () => {
    // Since #570 a push runs CI in the mirror for every branch, and a path filter on a push would leave a pull
    // request head without a result after a docs-only commit (Cross-Agent Review CR-002). No filter ignores nothing.
    const trigger = loadWorkflow('ci.yml').on?.['push'] as { 'paths-ignore'?: string[]; paths?: string[] } | null | undefined;
    expect(trigger).toBeDefined();
    expect(trigger?.['paths-ignore']).toBeUndefined();
    expect(trigger?.paths).toBeUndefined();
  });
});
