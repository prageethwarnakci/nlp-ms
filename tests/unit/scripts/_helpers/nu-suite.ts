/**
 * The scaffolding every test file that runs the real nushell scripts under scripts/ shares: a fresh suite directory under
 * the git-ignored tmp/ with stub tools in it, the "nushell is available" check, and short readers of what a run left in
 * its sandbox project root. Call `nuSuite` once at the top level of a test file; it registers the vitest hooks.
 *
 * nushell comes from devbox (devbox.json). `findNu` looks on PATH, then in this checkout's devbox profile; CI's unit job
 * runs after "Install Devbox". Without nushell the suites are skipped locally (`describe.skipIf(!suite.nu)`) and the
 * availability test fails in CI (CI is set), so CI can never pass them silently.
 */

import { afterAll, beforeAll, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createSuiteDir, removeSuiteDir, writeExecutable } from '../../ci/_helpers/bash-function';
import { findNu, runNu, sandboxFile, sandboxRoot, type NuProject, type NuRun } from './nlp-ms-nu';

const REPO_ROOT = path.join(__dirname, '../../../..');

export interface NuSuite {
  /** The absolute path of `nu`, or undefined when there is none. */
  nu: string | undefined;
  /** Run `project` in the sandbox of case `caseName`, with exactly `env` (plus PATH, HOME, LC_ALL and STUB_CALLS) as its environment. */
  run(caseName: string, project: NuProject, env?: Record<string, string>): NuRun;
  /** A file the run left in the project root: its content and octal mode, or undefined when there is none. */
  file(caseName: string, file: string): { content: string; mode: string } | undefined;
  /** The names of everything the run left in the project root, or in its folder `dir`, sorted. */
  names(caseName: string, dir?: string): string[];
  /** What a stub saved at call time into `$STUB_CALLS.<suffix>` (next to the calls file), or undefined when it saved nothing. */
  saved(caseName: string, suffix: string): string | undefined;
}

/**
 * `stubs` are the tools (tool name to script text) that sit first on the PATH of every run. `name` names the folder under
 * tmp/ that holds the suite directory.
 */
export function nuSuite(name: string, stubs: Record<string, string> = {}): NuSuite {
  const nu = findNu();
  const baseDir = path.join(REPO_ROOT, 'tmp', `${name}-tests`); // tmp/ is git-ignored
  let suiteDir = '';

  beforeAll(() => {
    if (!nu) return;
    suiteDir = createSuiteDir(baseDir);
    fs.mkdirSync(path.join(suiteDir, 'stubs'));
    for (const [tool, script] of Object.entries(stubs)) writeExecutable(path.join(suiteDir, 'stubs', tool), script);
  });

  afterAll(() => {
    if (suiteDir) removeSuiteDir(suiteDir, baseDir);
  });

  // Locally, without nushell, this and the suites that use `nu` are skipped; in CI (CI is set) this fails instead.
  test.skipIf(!nu && !process.env.CI)(`nushell is available to run the scripts of ${name} (required in CI)`, () => {
    expect(nu, 'nu not found on PATH or in .devbox/nix/profile/default/bin (devbox install)').toBeDefined();
  });

  return {
    nu,
    run: (caseName, project, env = {}) => runNu(nu as string, suiteDir, caseName, project, env),
    file: (caseName, file) => sandboxFile(suiteDir, caseName, file),
    names: (caseName, dir = '') => fs.readdirSync(path.join(sandboxRoot(suiteDir, caseName), dir)).sort(),
    saved: (caseName, suffix) => {
      const full = path.join(suiteDir, `case-${caseName}`, `calls.${suffix}`);
      return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : undefined;
    },
  };
}
