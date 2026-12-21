/**
 * Unit test: scripts/audit-integration-test-coverage.sh and `--batch <name>` CI matrix entries
 * (OpenSpec change speed-up-ai-integration-jobs: design D8, risk R9).
 *
 * The audit expands each ci.yml matrix `tests:` value into filename stems and substring-matches
 * them against test file names. A `--batch intent-a` entry was therefore read as the stems
 * `--batch` (matches nothing) and `intent-a` (matches every file whose name contains it), and a
 * typo'd or missing batch name passed silently. The audit now resolves the name to its
 * BATCH_<NAME> line in run-integration-tests.sh, attributes that batch's files to the entry,
 * fails and names the entry when no such line exists, and no longer reads the name as a filename
 * filter. Its rule (every test file is claimed by a local batch, a matrix entry or a documented
 * exclusion) is unchanged.
 *
 * Each case runs the REAL script (copied, not re-implemented) in a temporary tree holding only a
 * fixture run-integration-tests.sh with BATCH_ lines, empty test files, and a `yq` stub on PATH
 * that answers the one query the script makes. No cluster, no real yq (precedent:
 * tests/integration/infrastructure/resource-check-bash.test.ts stubs kubectl the same way).
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REAL_SCRIPT = path.join(__dirname, '../../../scripts/audit-integration-test-coverage.sh');
const MATRIX_QUERY = '.jobs.integration-test.strategy.matrix.include[].tests';
const TOOLS = 'tests/integration/tools';

const YQ_STUB = [
  '#!/usr/bin/env bash',
  `if [ "$1" = '${MATRIX_QUERY}' ]; then`,
  '  printf "%s\\n" "$MOCK_MATRIX_TESTS"',
  'else',
  '  echo "stub yq: unrecognized args: $*" >&2',
  '  exit 1',
  'fi',
  '',
].join('\n');

interface Fixture {
  /** BATCH_<KEY> variable key (e.g. INTENT_A) -> test file stems (no directory, no suffix) on that line */
  batches?: Record<string, string[]>;
  /** One `tests:` value per matrix entry, as ci.yml has them */
  matrix: string[];
  /** Every integration test file that exists, as a stem under tests/integration/tools */
  files: string[];
}

interface AuditResult {
  code: number;
  output: string;
  /** Lines the audit listed under its "Orphaned integration tests" heading (empty when it printed none) */
  orphans: string[];
}

const trees: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) fs.rmSync(tree, { recursive: true, force: true });
});

const testFile = (stem: string): string => `${TOOLS}/${stem}.test.ts`;

// The script pipes the BATCH_ lines through `grep -oE` under `set -o pipefail`, so it needs at
// least one test file on some BATCH_ line (the real run script always has many). Every fixture
// therefore carries this one batch and file; they count toward the "N files" summary.
const BASE_BATCH = { BASE: ['base'] };

function runAudit({ batches = {}, matrix, files }: Fixture): AuditResult {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-coverage-'));
  trees.push(tree);

  const put = (relative: string, content: string, mode?: number): void => {
    const target = path.join(tree, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode });
  };

  put('scripts/audit-integration-test-coverage.sh', fs.readFileSync(REAL_SCRIPT, 'utf8'), 0o755);
  put('bin/yq', YQ_STUB, 0o755);
  put('.github/workflows/ci.yml', 'jobs: {}\n');
  for (const stem of ['base', ...files]) put(testFile(stem), '');
  put(
    'tests/integration/infrastructure/run-integration-tests.sh',
    Object.entries({ ...BASE_BATCH, ...batches })
      .map(([key, stems]) => `BATCH_${key}='${stems.map(testFile).join(' ')}%1%480000%fixture ${key}'\n`)
      .join(''),
  );

  const run = spawnSync('bash', [path.join(tree, 'scripts/audit-integration-test-coverage.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(tree, 'bin')}:${process.env.PATH}`, MOCK_MATRIX_TESTS: matrix.join('\n') },
  });
  const output = `${run.stdout}${run.stderr}`;
  const lines = run.stdout.split('\n');
  const heading = lines.findIndex((line) => line.startsWith('ERROR: Orphaned integration tests'));
  const blank = lines.findIndex((line, index) => index > heading && line === '');
  const orphans = heading === -1 ? [] : lines.slice(heading + 1, blank === -1 ? undefined : blank);
  return { code: run.status ?? -1, output, orphans };
}

describe('audit-integration-test-coverage.sh: plain stems and orphans (behavior unchanged)', () => {
  test('stems expand by substring and every claimed file passes', () => {
    const result = runAudit({ matrix: ['alpha beta'], files: ['alpha-1', 'alpha-2', 'beta'] });
    expect(result.code).toBe(0);
    expect(result.output).toContain('All integration tests are covered (4 files).');
  });

  test('a file claimed by no batch, stem or exclusion is reported as an orphan with exit 1', () => {
    const result = runAudit({ matrix: ['alpha'], files: ['alpha-1', 'orphan-file'] });
    expect(result.code).toBe(1);
    expect(result.orphans).toEqual([testFile('orphan-file')]);
  });

  // `plugin.test` is how CI names plugin.test.ts and nothing else (GitHub #811): vitest filters by a substring of the path.
  test('a <stem>.test entry claims that file and not another whose name starts with the stem', () => {
    const result = runAudit({ matrix: ['alpha.test'], files: ['alpha', 'alpha-tls'] });
    expect(result.code).toBe(1);
    expect(result.orphans).toEqual([testFile('alpha-tls')]);
  });

  test('a file listed on a BATCH_ line is covered without any matrix entry', () => {
    const result = runAudit({ batches: { KB: ['kb-1'] }, matrix: ['alpha'], files: ['alpha-1', 'kb-1'] });
    expect(result.code).toBe(0);
  });
});

describe('audit-integration-test-coverage.sh: --batch <name> entries', () => {
  test('a --batch entry whose batch exists passes', () => {
    const result = runAudit({ batches: { INTENT_A: ['a-1', 'a-2'] }, matrix: ['--batch intent-a'], files: ['a-1', 'a-2'] });
    expect(result.code).toBe(0);
    expect(result.output).toContain('All integration tests are covered (3 files).');
  });

  // The entry is attributed its batch's files and nothing else: a file that only happens to
  // contain the batch name is not claimed through the entry (the old substring expansion did).
  test.each([
    ['intent', 'INTENT', 'intent-extra'],
    ['intent-a', 'INTENT_A', 'intent-a-extra'],
  ])('--batch %s claims exactly the files of BATCH_%s, not %s', (name, key, lookalike) => {
    const result = runAudit({ batches: { [key]: ['intent-1', 'intent-2'] }, matrix: [`--batch ${name}`], files: ['intent-1', 'intent-2', lookalike] });
    expect(result.code).toBe(1);
    expect(result.orphans).toEqual([testFile(lookalike)]);
  });

  test('the batch name is resolved the way the runner resolves it (case and dashes)', () => {
    const result = runAudit({ batches: { INTENT_EDGE: ['edge-1'] }, matrix: ['--batch intent-edge'], files: ['edge-1'] });
    expect(result.code).toBe(0);
  });

  test('--batch intent does not resolve to BATCH_INTENT_A (the line is matched exactly)', () => {
    const result = runAudit({ batches: { INTENT_A: ['a-1'] }, matrix: ['--batch intent'], files: ['a-1'] });
    expect(result.code).toBe(1);
    expect(result.output).toContain('BATCH_INTENT=');
  });

  test('--batch entries and plain stems on the same entry and on different entries are all honored', () => {
    const result = runAudit({
      batches: { INTENT_A: ['a-1'], INTENT_B: ['b-1'] },
      matrix: ['--batch intent-a', 'alpha --batch intent-b beta'],
      files: ['a-1', 'b-1', 'alpha-1', 'beta-1', 'gamma-1'],
    });
    expect(result.code).toBe(1);
    expect(result.orphans).toEqual([testFile('gamma-1')]);
  });

  test('a --batch entry naming a missing batch fails and names the batch and the entry, even when every file is covered', () => {
    const result = runAudit({ batches: { INTENT_A: ['a-1'] }, matrix: ['--batch intent-a', '--batch intent-x'], files: ['a-1'] });
    expect(result.code).toBe(1);
    expect(result.output).toContain('--batch intent-x');
    expect(result.output).toContain('BATCH_INTENT_X=');
    expect(result.output).not.toContain('All integration tests are covered');
  });

  test('a --batch with no name after it fails', () => {
    const result = runAudit({ matrix: ['--batch'], files: [] });
    expect(result.code).toBe(1);
    expect(result.output).not.toContain('All integration tests are covered');
  });

  test('an unknown batch and an orphan are both reported in the same run', () => {
    const result = runAudit({ matrix: ['--batch intent-x'], files: ['orphan-file'] });
    expect(result.code).toBe(1);
    expect(result.output).toContain('BATCH_INTENT_X=');
    expect(result.orphans).toEqual([testFile('orphan-file')]);
  });
});

describe('audit-integration-test-coverage.sh: known limit (pinned, not a guarantee)', () => {
  // The audit unions every BATCH_* line. While the legacy BATCH_INTENT still lists a file, the
  // audit cannot see that the file was dropped from a shard: it is still claimed through
  // BATCH_INTENT. This test records that limit so a change that closes or widens it is
  // deliberate. Detecting a dropped or duplicated shard file is the job of the partition guard,
  // tests/unit/ci/ai-integration-shards.test.ts (design D8, risk R9).
  test('a file removed from one shard but still listed by the legacy batch does NOT fail the audit', () => {
    const result = runAudit({
      batches: { INTENT: ['i-1', 'i-2', 'i-3'], INTENT_A: ['i-1'], INTENT_B: ['i-3'] },
      matrix: ['--batch intent-a', '--batch intent-b'],
      files: ['i-1', 'i-2', 'i-3'],
    });
    expect(result.code).toBe(0);
    expect(result.orphans).toEqual([]);
  });
});
