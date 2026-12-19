#!/usr/bin/env node
//
// Type-check ratchet for test code (OpenSpec change check-test-code-with-ratchet, design D3).
//
// Runs `tsc -p tsconfig.test.json --pretty false` (src/ and tests/), counts the errors per file and
// per TypeScript error code, and compares the counts with the committed baseline
// `typecheck-tests-baseline.json` ({ "<file>": { "TS2345": 3 } }, sorted keys, two-space indent,
// trailing newline). Line numbers are not part of the count, so unrelated edits above an error never
// fail the check.
//
// Usage:
//   node scripts/check-test-types.js                              compare with the baseline
//   node scripts/check-test-types.js --update                     lower the baseline to the current errors
//   node scripts/check-test-types.js --update --allow-increase    also let it rise, and create it when missing
//
// Check: fails when a file and error-code pair has more errors than the baseline records or is not in
// it; passes, with a note that the baseline can be lowered, when counts are below the baseline.
// Update: rewrites the baseline from the current errors, atomically, and refuses (non-zero, offenders
// printed, file unchanged) when a count would rise, a pair would appear or the baseline file does not
// exist, unless --allow-increase is given. --allow-increase is the reviewable override and the only way
// to create the file.
//
// Fails closed, whatever the mode, and never rewrites the baseline in these cases: tsc cannot be run, tsc
// exits with a status other than 0, 1 or 2, tsc exits non-zero without reporting an error that belongs to
// a file, tsc reports an error that belongs to no file (a config error such as TS5058, TS5069 or
// TS5083) or to a file outside src/ and tests/ (for example the tsconfig itself or an imported
// scripts/ file), and the baseline is missing or malformed.
//
// A baseline is malformed unless it is a JSON object whose every key is a normalised, repository-relative,
// forward-slash file path in scope (no empty string, no absolute path, no backslash, no `..` or `.`
// segment, no doubled or trailing slash) and whose value is a non-empty object of TypeScript error codes
// (`TS` and digits only) with counts that are positive safe integers (1 up to Number.MAX_SAFE_INTEGER).
// `{}` is a valid, empty baseline.
//
// Scope rule, one for both directions: a file is in scope when its path is under `src/` or `tests/` of the
// repository root, or under `src/` or `tests/` next to the tsconfig given by TEST_TSCONFIG (so a fixture tree
// under tmp/ works). It decides which tsc errors are file errors (everything else is a global error) and
// which paths a baseline may name.
//
// Environment (how the unit tests point the script at fixtures and stubs; both default to the repository):
//   TEST_TSC            the tsc command, split on whitespace (default: npx tsc)
//   TEST_TSCONFIG       the tsconfig passed to -p (default: tsconfig.test.json)
//   TEST_TYPE_BASELINE  the baseline file (default: typecheck-tests-baseline.json)
// Paths are resolved against the working directory, which must be the repository root.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_TSC = 'npx tsc';
const DEFAULT_TSCONFIG = 'tsconfig.test.json';
const DEFAULT_BASELINE = 'typecheck-tests-baseline.json';
const UPDATE_COMMAND = 'npm run typecheck:tests:update';
const CEILING_TEST = 'tests/unit/ci/static-check-baselines.test.ts';
const USAGE = 'Usage: node scripts/check-test-types.js [--update [--allow-increase]]';

/** Errors are attributed to a file, and a baseline may name a file, only under these directories (see the scope rule above) */
const DEFAULT_ROOTS = ['src/', 'tests/'];

/** The exit statuses tsc documents for "ran, and reported diagnostics or none" */
const TSC_COMPLETED_STATUSES = new Set([0, 1, 2]);

const EXIT_REFUSED = 1;
const EXIT_CANNOT_VERIFY = 2;

/** `path(line,col): error TSnnnn: message`; the path may hold spaces and parentheses */
const FILE_DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): error (TS\d+):/;
/** an `error TSnnnn:` that is not a file diagnostic, e.g. `error TS5058: The specified path does not exist` */
const ANY_DIAGNOSTIC = /\berror TS\d+:/;
/** the keys of a baseline file entry */
const ERROR_CODE = /^TS\d+$/;

/** A reason to stop with EXIT_CANNOT_VERIFY; the message is printed as it is */
class CannotVerify extends Error {}

/** UTF-16 code unit order, the order of `Array.prototype.sort()` without a comparator, spelled out */
function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const sortedKeys = (object) => Object.keys(object).sort(compareCodeUnits);
const countOf = (counts, file, code) => (Object.hasOwn(counts, file) && Object.hasOwn(counts[file], code) ? counts[file][code] : 0);
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** A count a baseline may record: a positive safe integer (Number.isInteger alone accepts 9007199254740992 and 1e21, which no real count can reach) */
const isCount = (value) => Number.isSafeInteger(value) && value > 0;
const inScope = (file, roots) => roots.some((root) => file.startsWith(root));
const totalOf = (counts) => Object.values(counts).reduce((sum, codes) => sum + Object.values(codes).reduce((inner, count) => inner + count, 0), 0);

/** One more error of `code` in `file`, at `row`: the count goes up, the first line stays the lowest seen */
function addError(counts, firstLines, file, code, row) {
  counts[file] ??= {};
  counts[file][code] = (counts[file][code] ?? 0) + 1;
  firstLines[file] ??= {};
  firstLines[file][code] = Math.min(firstLines[file][code] ?? row, row);
}

/**
 * Parses the output of `tsc --pretty false`.
 *
 * - counts:       { "<file>": { "<code>": n } }, only for files under `roots`
 * - firstLines:   { "<file>": { "<code>": line } }, the first line of each counted pair, as a hint
 * - globalErrors: the lines of every `error TS` that belongs to no file, or to a file outside `roots`
 *
 * Continuation lines (two leading spaces) and lines that are not diagnostics are ignored, and
 * backslashes in a path become forward slashes.
 */
function parseTscOutput(text, roots = DEFAULT_ROOTS) {
  const counts = {};
  const firstLines = {};
  const globalErrors = [];

  for (const raw of String(text).split(/\r?\n/)) {
    if (raw.startsWith('  ')) continue;
    const line = raw.trim();
    const match = FILE_DIAGNOSTIC.exec(line);
    const file = match?.[1].replaceAll('\\', '/').replace(/^\.\//, '');

    if (file !== undefined && inScope(file, roots)) {
      addError(counts, firstLines, file, match[4], Number(match[2]));
    } else if (match || ANY_DIAGNOSTIC.test(line)) {
      globalErrors.push(line);
    }
  }

  return { counts, firstLines, globalErrors };
}

/**
 * Compares the current counts with the baseline.
 *
 * - offenders: pairs above the baseline, or absent from it (baseline 0); they fail the check
 * - lowered:   pairs below the baseline, or that no longer occur (current 0); they only add a note
 * Both are lists of { file, code, current, baseline }.
 */
function compareToBaseline(current, baseline) {
  const offenders = [];
  const lowered = [];

  for (const file of sortedKeys(current)) {
    for (const code of sortedKeys(current[file])) {
      const now = current[file][code];
      const was = countOf(baseline, file, code);
      if (now > was) offenders.push({ file, code, current: now, baseline: was });
    }
  }

  for (const file of sortedKeys(baseline)) {
    for (const code of sortedKeys(baseline[file])) {
      const was = baseline[file][code];
      const now = countOf(current, file, code);
      if (now < was) lowered.push({ file, code, current: now, baseline: was });
    }
  }

  return { ok: offenders.length === 0, offenders, lowered };
}

/** The baseline for the counts: keys sorted (code unit order) at both levels, no zero counts */
function buildBaseline(counts) {
  const baseline = {};
  for (const file of sortedKeys(counts)) {
    const codes = {};
    for (const code of sortedKeys(counts[file])) {
      if (counts[file][code] > 0) codes[code] = counts[file][code];
    }
    if (Object.keys(codes).length > 0) baseline[file] = codes;
  }
  return baseline;
}

/* ------------------------------------------------------------------------------------ the baseline file */

const serialize = (baseline) => `${JSON.stringify(baseline, null, 2)}\n`;

/** A reason a baseline path is unusable, or null: normalised, repository-relative, forward slashes, in scope */
function pathProblem(file, roots) {
  if (file === '') return 'the path is empty';
  if (file.includes('\\')) return 'the path has a backslash';
  if (file.startsWith('/') || /^[A-Za-z]:/.test(file)) return 'the path is absolute';
  if (file.split('/').includes('..')) return 'the path has a ".." segment';
  if (file.endsWith('/') || path.posix.normalize(file) !== file) return 'the path is not a normalised file path (no "." segment, doubled slash or trailing slash)';
  if (!inScope(file, roots)) return `the path is not under ${roots.join(' or ')}`;
  return null;
}

/** A reason a baseline file entry is unusable, or null: a non-empty object of TSnnnn codes with positive integer counts */
function entryProblem(file, codes) {
  if (!isPlainObject(codes) || Object.keys(codes).length === 0) return `the entry of ${file} is not a non-empty object of error codes`;
  for (const [code, count] of Object.entries(codes)) {
    if (!ERROR_CODE.test(code)) return `${code} under ${file} is not a TypeScript error code (TS and digits)`;
    if (!isCount(count)) return `the count of ${file} ${code} is not a positive safe integer (1 to ${Number.MAX_SAFE_INTEGER})`;
  }
  return null;
}

/** A reason the parsed baseline is unusable, or null when it has the documented shape */
function baselineProblem(data, roots) {
  if (!isPlainObject(data)) return 'it is not a JSON object';
  for (const [file, codes] of Object.entries(data)) {
    const problem = pathProblem(file, roots);
    if (problem) return `${problem} (${JSON.stringify(file)})`;
    const entry = entryProblem(file, codes);
    if (entry) return entry;
  }
  return null;
}

/** { text, data } of a JSON file, or { problem } when it cannot be read or parsed */
function readJson(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { text, data: JSON.parse(text) };
  } catch (error) {
    const what = error instanceof SyntaxError ? 'it is not valid JSON' : 'it cannot be read';
    return { problem: `${what}: ${error.message}` };
  }
}

/**
 * { text, data } of the baseline, or null when the file does not exist and may be created. Throws
 * CannotVerify when the file is missing and may not be created, or cannot be used.
 */
function readBaseline(file, name, roots, creatable) {
  if (!fs.existsSync(file)) {
    if (creatable) return null;
    throw new CannotVerify(
      `The baseline ${name} does not exist. The check cannot run without it, and only \`${UPDATE_COMMAND} -- --allow-increase\` creates it.`,
    );
  }
  const read = readJson(file);
  const problem = read.problem ?? baselineProblem(read.data, roots);
  if (problem) {
    throw new CannotVerify(
      `The baseline ${name} cannot be used: ${problem}. Fix or delete it, then regenerate it with \`${UPDATE_COMMAND} -- --allow-increase\`.`,
    );
  }
  return read;
}

/** Writes the file whole or not at all: a temporary file in the same directory, then a rename */
function writeAtomically(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/* ------------------------------------------------------------------------------------ running tsc */

/** The directories in scope: src/ and tests/ of the repository root, and those next to the tsconfig */
function scopeRoots(tsconfig, cwd) {
  const relativeDir = path.relative(cwd, path.dirname(path.resolve(cwd, tsconfig))).split(path.sep).join('/');
  if (relativeDir === '') return DEFAULT_ROOTS;
  return [...DEFAULT_ROOTS, ...DEFAULT_ROOTS.map((root) => `${relativeDir}/${root}`)];
}

/** Runs tsc; returns { output, status } when it ran to completion, else throws CannotVerify */
function runTsc(tscCommand, tsconfig, cwd) {
  const words = (tscCommand || DEFAULT_TSC).trim().split(/\s+/);
  const [command, ...leading] = words;
  const result = spawnSync(command, [...leading, '-p', tsconfig, '--pretty', 'false'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new CannotVerify(`The type-check cannot run: could not run "${words.join(' ')}": ${result.error.message}.`);
  if (result.status === null) throw new CannotVerify(`The type-check cannot run: "${words.join(' ')}" was stopped by signal ${result.signal}.`);
  return { output: `${result.stdout}\n${result.stderr}`, status: result.status };
}

function globalErrorsMessage(globalErrors) {
  const header =
    'tsc reported errors that belong to no file under src/ and tests/ (a configuration or import problem). ' +
    'They fail the check and can never be recorded in the baseline:';
  return [header, ...globalErrors.map((line) => `  ${line}`)].join('\n');
}

/** { counts, firstLines } of a tsc run that completed and can be trusted, else throws CannotVerify */
function runTypeCheck(tscCommand, tsconfig, cwd, roots) {
  const run = runTsc(tscCommand, tsconfig, cwd);
  const { counts, firstLines, globalErrors } = parseTscOutput(run.output, roots);

  if (globalErrors.length > 0) throw new CannotVerify(globalErrorsMessage(globalErrors));
  if (!TSC_COMPLETED_STATUSES.has(run.status)) {
    throw new CannotVerify(`The type-check cannot run: tsc exited with status ${run.status} (expected 0, 1 or 2).`);
  }
  if (run.status !== 0 && Object.keys(counts).length === 0) {
    const lines = [`The type-check cannot run: tsc exited with status ${run.status} and reported no error that belongs to a file.`];
    const text = run.output.trim();
    if (text) lines.push(text);
    throw new CannotVerify(lines.join('\n'));
  }
  return { counts, firstLines };
}

/* ------------------------------------------------------------------------------------ the CLI */

function parseArguments(argv) {
  const options = { update: false, allowIncrease: false };
  for (const argument of argv) {
    if (argument === '--update') options.update = true;
    else if (argument === '--allow-increase') options.allowIncrease = true;
    else throw new CannotVerify(`unknown argument: ${argument}\n${USAGE}`);
  }
  if (options.allowIncrease && !options.update) {
    throw new CannotVerify(`--allow-increase only applies together with --update\n${USAGE}`);
  }
  return options;
}

function printOffenders(offenders, firstLines, tsconfig) {
  for (const { file, code, current, baseline } of offenders) {
    const row = firstLines[file]?.[code];
    const where = row ? `, first at line ${row}` : '';
    console.error(`  ${file}: ${code} has ${current}, baseline ${baseline}${where}`);
  }
  console.error(`Run \`npx tsc -p ${tsconfig} --pretty false\` for the full messages.`);
}

/** The check: exit 0, with a note when the baseline can be lowered, or EXIT_REFUSED when a pair is above it */
function reportCheck({ firstLines, comparison, baselineName, tsconfig, total }) {
  const { ok, offenders, lowered } = comparison;
  if (!ok) {
    console.error(`Type errors above the baseline ${baselineName}:`);
    printOffenders(offenders, firstLines, tsconfig);
    console.error(`Fix the new errors. Raising the baseline needs \`${UPDATE_COMMAND} -- --allow-increase\`, a reviewer, and a ceiling edit in ${CEILING_TEST}.`);
    return EXIT_REFUSED;
  }

  console.log(`Type-check of src/ and tests/: ${total} error(s), none above the baseline ${baselineName}.`);
  if (lowered.length > 0) {
    console.log(`The baseline can be lowered: ${lowered.length} file/code pair(s) now have fewer errors than it records. Run \`${UPDATE_COMMAND}\` and commit the result.`);
  }
  return 0;
}

/** The update: writes the baseline from the current errors, or refuses to raise it without --allow-increase */
function updateBaseline({ counts, firstLines, existing, comparison, allowIncrease, baselineFile, baselineName, tsconfig, total }) {
  const { ok, offenders } = comparison;
  if (!ok && !allowIncrease) {
    console.error(`Refusing to raise the baseline ${baselineName}: these would rise or appear (file unchanged):`);
    printOffenders(offenders, firstLines, tsconfig);
    console.error(`Fix the errors, or rerun with \`--allow-increase\` and edit the ceiling in ${CEILING_TEST} in the same change.`);
    return EXIT_REFUSED;
  }

  const text = serialize(buildBaseline(counts));
  if (existing?.text === text) {
    console.log(`The baseline ${baselineName} already matches the ${total} current error(s); left unchanged.`);
    return 0;
  }

  writeAtomically(baselineFile, text);
  const created = existing === null ? ' (created)' : '';
  console.log(`Wrote the baseline ${baselineName}${created}: ${total} error(s) in ${Object.keys(counts).length} file(s).`);
  if (!ok && existing !== null) console.log(`It was raised for ${offenders.length} file/code pair(s) because of --allow-increase.`);
  return 0;
}

/** Everything the CLI does; throws CannotVerify for every reason the type-check cannot be trusted */
function execute(argv, env, cwd) {
  const { update, allowIncrease } = parseArguments(argv);

  const tsconfig = env.TEST_TSCONFIG || DEFAULT_TSCONFIG;
  const roots = scopeRoots(tsconfig, cwd);
  const baselineFile = path.resolve(cwd, env.TEST_TYPE_BASELINE || DEFAULT_BASELINE);
  const baselineName = path.relative(cwd, baselineFile) || baselineFile;

  const existing = readBaseline(baselineFile, baselineName, roots, update && allowIncrease);
  const { counts, firstLines } = runTypeCheck(env.TEST_TSC, tsconfig, cwd, roots);

  const comparison = compareToBaseline(counts, existing?.data ?? {});
  const context = { counts, firstLines, existing, comparison, baselineFile, baselineName, tsconfig, total: totalOf(counts) };
  return update ? updateBaseline({ ...context, allowIncrease }) : reportCheck(context);
}

function main(argv, env, cwd) {
  try {
    return execute(argv, env, cwd);
  } catch (error) {
    if (!(error instanceof CannotVerify)) throw error;
    console.error(error.message);
    return EXIT_CANNOT_VERIFY;
  }
}

module.exports = { parseTscOutput, compareToBaseline, buildBaseline };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.env, process.cwd());
}
