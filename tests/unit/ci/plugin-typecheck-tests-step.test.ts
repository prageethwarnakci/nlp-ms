/**
 * Unit Test: CI type-checks the agentic-tools plugin's tests, and a type error fails the build job
 *
 * Regression guard for GitHub issue #372. Nothing type-checked `packages/agentic-tools/tests/`:
 * - the plugin's `tsconfig.json` excludes `tests`, so its `npm run build` (`tsc`) checks only `src/`;
 * - the root `npm run typecheck:tests` (`scripts/check-test-types.js`, the root `tsconfig.test.json`)
 *   covers only the root `src/` and `tests/`;
 * - vitest transpiles without type-checking, so since #363 CI runs the plugin's tests but a type error
 *   in them still passes. Four had built up.
 *
 * The plugin now has `npm run typecheck:tests` (`tsc -p tsconfig.test.json`), whose `tsconfig.test.json`
 * extends the plugin's own `tsconfig.json`, adds `tests/` to `src/` and sets `noEmit`. This parses
 * ci.yml with js-yaml, as plugin-unit-tests-step.test.ts does, and the two plugin files with JSON.parse,
 * and pins:
 * - the plugin script is exactly `tsc -p tsconfig.test.json` (tsc exits non-zero on any error);
 * - `tsconfig.test.json` extends `./tsconfig.json`, sets `noEmit: true`, overrides no type-checking
 *   option (only output and layout ones: the check uses the plugin's own compiler settings, strict
 *   included), and its `include`/`exclude` reach the plugin's source and every test file;
 * - the `build` job has one step, in `packages/agentic-tools`, whose script is exactly
 *   `npm run typecheck:tests`, with no step `if:`, no `continue-on-error`, no `shell:` override and no
 *   inherited `defaults.run.shell`, so a type error fails the job;
 * - it runs after the step that installs the plugin's dependencies from its lockfile ("Run agentic-tools
 *   plugin unit tests", pinned by plugin-unit-tests-step.test.ts, which also pins that `build` has no
 *   job-level `if:` and that no plugin file is in `paths-ignore`) and, if this job builds the Docker images at
 *   all, before that build. It does not since GitHub issue #746: the image build moved to the `images` job
 *   (ci-job-dependencies.test.ts pins that `build` holds no Docker step).
 *
 * It does not run tsc: the root unit tests run before the plugin's dependencies are installed. CI's
 * step itself is what proves the check starts at zero errors.
 */

import { describe, test, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join, matchesGlob } from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = join(__dirname, '../../..');
const PLUGIN_DIR = 'packages/agentic-tools';
const PLUGIN_ROOT = join(REPO_ROOT, PLUGIN_DIR);

const CHECK = 'npm run typecheck:tests';
const SCRIPT = 'tsc -p tsconfig.test.json';
const INSTALL = 'npm ci --ignore-scripts';

/**
 * The compiler options tsconfig.test.json may set over the plugin's tsconfig.json: output and layout only.
 * Anything else (strict, noImplicitAny, skipLibCheck, lib, types, paths, ...) changes what the check accepts.
 */
const OUTPUT_OPTIONS = new Set(['noEmit', 'rootDir', 'outDir', 'declaration', 'declarationMap', 'sourceMap', 'incremental', 'tsBuildInfoFile']);

interface WorkflowStep {
  name?: string;
  if?: string;
  run?: string;
  shell?: string;
  'working-directory'?: string;
  'continue-on-error'?: boolean | string;
}
interface RunDefaults {
  defaults?: { run?: { shell?: string } };
}
interface WorkflowFile extends RunDefaults {
  jobs: Record<string, RunDefaults & { steps?: WorkflowStep[] }>;
}
interface TsConfig {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  exclude?: string[];
}

const workflow = yaml.load(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as WorkflowFile;
const buildSteps = workflow.jobs.build.steps ?? [];

/** A plugin file parsed as JSON, or undefined when it does not exist (so one missing file fails its own tests, not the file). */
function readPluginJson<T>(file: string): T | undefined {
  const path = join(PLUGIN_ROOT, file);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined;
}

/** The step's script, one trimmed command per line; blank lines and comments dropped. */
function linesOf(step: WorkflowStep): string[] {
  return (step.run ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function inPlugin(step: WorkflowStep): boolean {
  return step['working-directory'] === PLUGIN_DIR;
}

/** A step that type-checks the plugin's tests: in the plugin's directory, mentioning `npm run typecheck:tests`. */
function isPluginTypecheckStep(step: WorkflowStep): boolean {
  return inPlugin(step) && (step.run ?? '').includes(CHECK);
}

/** A step that installs the plugin's dependencies from its lockfile. */
function isPluginInstallStep(step: WorkflowStep): boolean {
  return inPlugin(step) && linesOf(step).includes(INSTALL);
}

/**
 * Why a failing type check could pass this step, or null. The script must be exactly `npm run typecheck:tests`
 * under the default `bash -e`: any other shape (`|| true`, `; echo`, a second command) is rejected rather than
 * reasoned about.
 */
function failureEscape(step: WorkflowStep): string | null {
  if (step.if !== undefined) return `the step has \`if: ${step.if}\`, so it can be skipped`;
  if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
    return 'the step has `continue-on-error`, so its failure does not fail the job';
  }
  if (step.shell !== undefined) return `the step overrides \`shell: ${step.shell}\`, which may not stop on a failing command`;
  const lines = linesOf(step);
  if (lines.length !== 1 || lines[0] !== CHECK) return `the script is not exactly \`${CHECK}\`: ${JSON.stringify(lines)}`;
  return null;
}

/** Why the step could inherit a shell other than GitHub's default `bash -e {0}`, or null. */
function inheritedShellEscape(workflowFile: RunDefaults, job: RunDefaults): string | null {
  const shell = workflowFile.defaults?.run?.shell ?? job.defaults?.run?.shell;
  return shell === undefined ? null : `a \`defaults.run.shell: ${shell}\` is inherited by the step and may not stop on a failing command`;
}

/** Why this tsconfig.test.json does not check the plugin's src and tests with the plugin's own settings, or null. */
function tsconfigEscape(config: TsConfig, files: string[]): string | null {
  if (config.extends !== './tsconfig.json') return `it extends ${JSON.stringify(config.extends)}, not the plugin's ./tsconfig.json`;
  const options = config.compilerOptions ?? {};
  if (options.noEmit !== true) return 'it does not set `noEmit: true`, so the check could write output';
  const loosened = Object.keys(options).filter((option) => !OUTPUT_OPTIONS.has(option));
  if (loosened.length > 0) return `it overrides type-checking options of the plugin's tsconfig.json: ${loosened.join(', ')}`;
  const include = config.include ?? [];
  const exclude = config.exclude ?? [];
  const missed = files.filter((file) => !include.some((p) => matchesGlob(file, p)) || exclude.some((p) => matchesGlob(file, p) || file.startsWith(`${p}/`)));
  if (missed.length > 0) return `its include/exclude leave out ${missed.join(', ')}`;
  return null;
}

/** Plugin files the check must reach: source, a top-level test and a test in a sub-folder. */
const CHECKED_FILES = ['src/index.ts', 'src/qdrant/types.ts', 'tests/unit/server.test.ts', 'tests/unit/vector-tools.test.ts', 'tests/unit/tools/knowledge.test.ts'];

describe('ci.yml build job type-checks the agentic-tools plugin tests (#372)', () => {
  describe('Positive Cases', () => {
    test('the plugin has a typecheck:tests script that runs tsc on tsconfig.test.json', () => {
      const pkg = readPluginJson<{ scripts?: Record<string, string> }>('package.json');
      expect(pkg?.scripts?.['typecheck:tests']).toBe(SCRIPT);
    });

    test('the checked files exist, so the include check below is about real files', () => {
      expect(CHECKED_FILES.filter((file) => !existsSync(join(PLUGIN_ROOT, file)))).toEqual([]);
    });

    test("tsconfig.test.json checks src and tests with the plugin's own compiler settings and emits nothing", () => {
      const config = readPluginJson<TsConfig>('tsconfig.test.json');
      expect(config, `${PLUGIN_DIR}/tsconfig.test.json`).toBeDefined();
      expect(tsconfigEscape(config as TsConfig, CHECKED_FILES)).toBeNull();
    });

    test("the plugin's own tsconfig.json, which the check extends, is strict", () => {
      expect(readPluginJson<TsConfig>('tsconfig.json')?.compilerOptions?.strict).toBe(true);
    });

    test('the build job has exactly one step that type-checks the plugin tests in packages/agentic-tools', () => {
      expect(buildSteps.filter(isPluginTypecheckStep).map((step) => step.name)).toHaveLength(1);
    });

    test('a failure of that step fails the build job', () => {
      const step = buildSteps.find(isPluginTypecheckStep);
      expect(step, 'a build step that runs `npm run typecheck:tests` in packages/agentic-tools').toBeDefined();
      expect(failureEscape(step as WorkflowStep)).toBeNull();
      expect(inheritedShellEscape(workflow, workflow.jobs.build)).toBeNull();
    });

    test("it runs after the plugin's dependencies are installed from its lockfile and, if this job builds Docker images (it does not since #746), before that build", () => {
      const check = buildSteps.findIndex(isPluginTypecheckStep);
      const install = buildSteps.findIndex(isPluginInstallStep);
      const images = buildSteps.findIndex((step) => step.name === 'Build Docker images');
      expect(install, `a build step that runs \`${INSTALL}\` in packages/agentic-tools`).toBeGreaterThanOrEqual(0);
      expect(check).toBeGreaterThan(install);
      if (images >= 0) expect(check).toBeLessThan(images);
    });
  });

  describe('Negative Cases (self-test: the detectors catch what they claim to)', () => {
    const good: WorkflowStep = {
      name: 'Type-check agentic-tools plugin tests',
      'working-directory': PLUGIN_DIR,
      run: `${CHECK}\n`,
    };
    const goodConfig: TsConfig = {
      extends: './tsconfig.json',
      compilerOptions: { noEmit: true, rootDir: '.', declaration: false, declarationMap: false, sourceMap: false },
      include: ['src/**/*', 'tests/**/*.ts'],
      exclude: ['node_modules', 'dist'],
    };

    test('the step and the tsconfig as they should be pass every detector', () => {
      expect(isPluginTypecheckStep(good)).toBe(true);
      expect(failureEscape(good)).toBeNull();
      expect(tsconfigEscape(goodConfig, CHECKED_FILES)).toBeNull();
    });

    test('a step outside the plugin directory is not the plugin type-check step (it would run the root ratchet)', () => {
      expect(isPluginTypecheckStep({ ...good, 'working-directory': undefined })).toBe(false);
    });

    test('a plugin step that installs without --ignore-scripts is not the lockfile install the check waits for', () => {
      expect(isPluginInstallStep({ ...good, run: 'npm ci\nnpm run test:unit\n' })).toBe(false);
      expect(isPluginInstallStep({ ...good, run: `${INSTALL}\nnpm run test:unit\n` })).toBe(true);
    });

    test.each<[string, WorkflowStep, RegExp]>([
      ['a step `if`', { ...good, if: "${{ github.event_name == 'push' }}" }, /can be skipped/],
      ['continue-on-error', { ...good, 'continue-on-error': true }, /continue-on-error/],
      ['a shell override', { ...good, shell: 'bash {0}' }, /overrides `shell/],
      ['`|| true`', { ...good, run: `${CHECK} || true\n` }, /not exactly/],
      ['a command after the check', { ...good, run: `${CHECK}\necho done\n` }, /not exactly/],
      ['the check in a pipeline', { ...good, run: `${CHECK} | tee typecheck.log\n` }, /not exactly/],
    ])('flags %s on the step', (_label, step, reason) => {
      expect(failureEscape(step)).toMatch(reason);
    });

    test('flags a default shell the step would inherit from the workflow or the job', () => {
      expect(inheritedShellEscape({ defaults: { run: { shell: 'bash {0}' } } }, {})).toMatch(/bash \{0\}/);
      expect(inheritedShellEscape({}, { defaults: { run: { shell: 'bash {0}' } } })).toMatch(/bash \{0\}/);
    });

    test.each<[string, TsConfig, RegExp]>([
      ['extending another tsconfig', { ...goodConfig, extends: '../../tsconfig.json' }, /not the plugin's/],
      ['no noEmit', { ...goodConfig, compilerOptions: { rootDir: '.' } }, /noEmit/],
      ['strict turned off', { ...goodConfig, compilerOptions: { noEmit: true, strict: false } }, /overrides type-checking options.*strict/],
      ['noImplicitAny turned off', { ...goodConfig, compilerOptions: { noEmit: true, noImplicitAny: false } }, /noImplicitAny/],
      ['src only (the plugin build tsconfig)', { ...goodConfig, include: ['src/**/*'] }, /leave out tests\/unit\/server\.test\.ts/],
      ['top-level tests only', { ...goodConfig, include: ['src/**/*', 'tests/unit/*.ts'] }, /leave out tests\/unit\/tools\/knowledge\.test\.ts/],
      ['tests excluded', { ...goodConfig, exclude: ['node_modules', 'dist', 'tests'] }, /leave out tests\/unit\/server\.test\.ts/],
    ])('flags a tsconfig.test.json with %s', (_label, config, reason) => {
      expect(tsconfigEscape(config, CHECKED_FILES)).toMatch(reason);
    });
  });
});
