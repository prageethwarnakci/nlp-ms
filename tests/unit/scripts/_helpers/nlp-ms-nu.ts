/**
 * Runs the real nushell scripts under scripts/ in nushell with stub `kubectl` and `helm` first on PATH, for the tests
 * that check what they give the cluster: `applyNlpMs` runs scripts/nlp-ms.nu (`main apply nlp-ms`, what `./nlp.nu setup`
 * runs) for nlp-ms-nu-embeddings.test.ts (GitHub issue #329) and nlp-ms-nu-secrets.test.ts (GitHub issue #500); `runNu`
 * runs any script for the rest, such as crossplane-nu-aws-creds.test.ts (GitHub issue #501).
 *
 * The scripts are copied byte for byte into a sandbox project root next to an entry script that sources them (for
 * nlp-ms.nu, just it and scripts/common.nu, as nlp.nu does). The child process gets an explicit, minimal env, never this
 * process's: every key a test passes is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json). `findNu` looks on PATH, then in this checkout's devbox profile.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { readStubCalls } from '../../ci/_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../../..');
/** The two `source` lines of nlp.nu that `main apply nlp-ms` needs, and its empty `main`. */
const ENTRY = 'source scripts/common.nu\nsource scripts/nlp-ms.nu\n\ndef main [] {}\n';

/** The absolute path of an executable `nu`: the first on this process's PATH, else this checkout's devbox profile. */
export function findNu(): string | undefined {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), path.join(REPO_ROOT, '.devbox/nix/profile/default/bin')];
  for (const dir of dirs) {
    const candidate = path.join(dir, 'nu');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** What one `runNu` run did. */
export interface NuRun {
  status: number | null;
  /** Everything the script wrote, stdout then stderr. */
  output: string;
  /** Every stub kubectl and helm call, each as [tool, ...arguments]. */
  calls: string[][];
  /** The file `runNu` was asked to read back from the project root, or '' when there is none. */
  written: string;
}

/** What one run of `main apply nlp-ms` did. */
export interface Apply extends Omit<NuRun, 'written'> {
  /** The .env file the script's dotenv-set calls wrote in the project root, or '' when there is none. */
  dotenv: string;
}

/** What `runNu` runs: the scripts (names under scripts/) copied into the sandbox, the entry script, and its nu arguments. */
export interface NuProject {
  scripts: string[];
  /** Written as `<entryName>`; `nu` is run on it. */
  entryName: string;
  entry: string;
  nuArgs?: string[];
  /** The file in the project root to read back into `written`. */
  readBack?: string;
  /** Files (name in the project root to content) to write before the run, e.g. an existing .env. Each is world-readable (mode 0644), whatever this process's umask is. */
  files?: Record<string, string>;
  /** The umask (such as '022') the script runs under, for a test of the mode of the files it creates. */
  umask?: string;
  /**
   * The `ulimit -f` value (the shell's block unit: 512 bytes under a POSIX sh, 1024 under macOS's) the script runs
   * under, so a write of more than that fails with "File too large" (SIGXFSZ is ignored, so nu gets the error rather than
   * being killed) deterministically: a test of what a failing write leaves behind.
   */
  fileSizeLimit?: number;
}

/** The sandbox project root `runNu` makes for case `caseName`. */
export function sandboxRoot(suiteDir: string, caseName: string): string {
  return path.join(suiteDir, `case-${caseName}`, 'project');
}

/** A file a script left in the sandbox project root of case `caseName`: its content and octal mode (such as '600'), or undefined when there is none. */
export function sandboxFile(suiteDir: string, caseName: string, file: string): { content: string; mode: string } | undefined {
  const full = path.join(sandboxRoot(suiteDir, caseName), file);
  return fs.existsSync(full) ? { content: fs.readFileSync(full, 'utf-8'), mode: (fs.statSync(full).mode & 0o777).toString(8) } : undefined;
}

/**
 * What `./nlp.nu <nuArgs>` runs: the repository's own nlp.nu, byte for byte, so the order in which it sources the scripts
 * is the real one, and every script under scripts/. `prelude` goes in front of it: a `def` there shadows a builtin (`sleep`,
 * `input`) for the scripts nlp.nu sources. Runs under umask 022, the usual default, under which a plain `save` makes a
 * world-readable file.
 */
export function nlpNuProject(nuArgs: string[], extra: Partial<NuProject> = {}, prelude = ''): NuProject {
  const scripts = fs.readdirSync(path.join(REPO_ROOT, 'scripts')).filter((name) => name.endsWith('.nu'));
  return { scripts, entryName: 'nlp.nu', entry: prelude + fs.readFileSync(path.join(REPO_ROOT, 'nlp.nu'), 'utf-8'), nuArgs, umask: '022', ...extra };
}

/**
 * A prelude (see `nlpNuProject`) that shadows nushell's `input`, which needs a terminal, with a command that answers each
 * prompt without one: the answer of the first entry of `answers` whose key is part of the prompt's text, else "". Keys are
 * matched in order, so name the more specific one first (`Secret` before `Access Key`). Neither a key nor an answer may
 * hold a single quote.
 */
export function answerPrompts(answers: Record<string, string>): string {
  const body = Object.entries(answers).reduceRight((rest, [part, answer]) => `if ($p | str contains '${part}') { '${answer}' } else { ${rest} }`, '""');
  return `def input [prompt?: string, --suppress-output] { let p = ($prompt | default ""); ${body} }\n`;
}

/**
 * Run a script in nushell in a fresh sandbox project under `suiteDir/case-<caseName>`, with the stub tools in
 * `suiteDir/stubs` first on PATH and exactly `env` (plus PATH, HOME, LC_ALL and STUB_CALLS) in its environment. Nothing
 * is on stdin, so a script that reads a missing value fails instead of hanging.
 */
export function runNu(nu: string, suiteDir: string, caseName: string, project: NuProject, env: Record<string, string>): NuRun {
  const root = sandboxRoot(suiteDir, caseName);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  for (const name of project.scripts) fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(root, 'scripts', name));
  fs.writeFileSync(path.join(root, project.entryName), project.entry);
  for (const [name, content] of Object.entries(project.files ?? {})) {
    fs.writeFileSync(path.join(root, name), content);
    fs.chmodSync(path.join(root, name), 0o644); // NOSONAR: a test fixture (fake values, in the git-ignored tmp/ sandbox) that must be world-readable whatever this process's umask is
  }
  const callsFile = path.join(root, '..', 'calls');

  const nuArgs = ['--no-config-file', project.entryName, ...(project.nuArgs ?? [])];
  const limits = [project.umask && `umask ${project.umask}`, project.fileSizeLimit && `trap '' XFSZ; ulimit -f ${project.fileSizeLimit}`].filter(Boolean);
  const [command, args] = limits.length ? ['/bin/sh', ['-c', `${limits.join('; ')}; exec "$0" "$@"`, nu, ...nuArgs]] : [nu, nuArgs];
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf-8',
    input: '',
    env: {
      PATH: [path.join(suiteDir, 'stubs'), path.dirname(nu), '/usr/bin', '/bin'].join(path.delimiter),
      HOME: path.dirname(root),
      LC_ALL: 'C',
      STUB_CALLS: callsFile,
      ...env,
    },
  });
  const writtenFile = path.join(root, project.readBack ?? '');
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: readStubCalls(callsFile),
    written: project.readBack && fs.existsSync(writtenFile) ? fs.readFileSync(writtenFile, 'utf-8') : '',
  };
}

/**
 * Run `nu nlp.nu apply nlp-ms [...args]` (see `runNu`) with the project root of scripts/nlp-ms.nu and scripts/common.nu.
 */
export function applyNlpMs(nu: string, suiteDir: string, caseName: string, env: Record<string, string>, args: string[] = []): Apply {
  const { written, ...run } = runNu(nu, suiteDir, caseName, { scripts: ['nlp-ms.nu', 'common.nu'], entryName: 'nlp.nu', entry: ENTRY, nuArgs: ['apply', 'nlp-ms', ...args], readBack: '.env' }, env);
  // miette wraps an error's message, continuing it on lines that start with "  | ".
  return { ...run, output: run.output.replace(/\n {2}\| /g, ' '), dotenv: written };
}
