/**
 * Shell-Level Test: Resource Pressure Preflight (bash implementation)
 *
 * resource-check.test.ts unit-tests a TypeScript *mirror* of the arithmetic
 * in check_resource_headroom()/check_node_pressure_conditions() -- it never
 * calls the real bash functions, so a regression in the actual bash parser,
 * integer rounding, reserve calculation, conditional component totals, or
 * pressure-condition parsing in run-integration-tests.sh would leave every
 * one of those tests green (PR #81 cross-agent review, CR-002).
 *
 * This file closes that gap by extracting the real function bodies out of
 * run-integration-tests.sh at test-run time (not a hand-copied duplicate --
 * if the real functions change, this test picks up the change automatically
 * and either still passes or fails for the right reason) and executing them
 * in bash with a stub `kubectl` script placed first on PATH, controlled
 * entirely via env vars. No live cluster needed.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT_PATH = path.join(__dirname, 'run-integration-tests.sh');

function extractFunction(source: string, name: string): string {
  const lines = source.split('\n');
  const startIdx = lines.findIndex((l) => l.startsWith(`${name}() {`));
  if (startIdx === -1) {
    throw new Error(`Function "${name}" not found in ${SCRIPT_PATH}`);
  }
  // The real closing brace always sits alone at column 0; inner `|| { ...; }`
  // blocks are indented, so an exact `}` match never fires on those.
  const endIdx = lines.findIndex((l, i) => i > startIdx && l === '}');
  if (endIdx === -1) {
    throw new Error(`Closing brace for "${name}" not found in ${SCRIPT_PATH}`);
  }
  return lines.slice(startIdx, endIdx + 1).join('\n');
}

function extractLine(source: string, prefix: string): string {
  const line = source.split('\n').find((l) => l.startsWith(prefix));
  if (!line) {
    throw new Error(`Line starting with "${prefix}" not found in ${SCRIPT_PATH}`);
  }
  return line;
}

let harnessDir: string;
let harnessScript: string;

beforeAll(() => {
  const source = fs.readFileSync(SCRIPT_PATH, 'utf-8');
  const reserveLine = extractLine(source, 'RESOURCE_RESERVE_PERCENT=');
  const headroomFn = extractFunction(source, 'check_resource_headroom');
  const pressureFn = extractFunction(source, 'check_node_pressure_conditions');

  harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-check-bash-'));

  harnessScript = path.join(harnessDir, 'harness.sh');
  fs.writeFileSync(
    harnessScript,
    [
      '#!/usr/bin/env bash',
      'log_info()  { :; }',
      'log_error() { echo "[ERROR] $1" >&2; }',
      reserveLine,
      '',
      headroomFn,
      '',
      pressureFn,
      '',
      '"$@"',
      '',
    ].join('\n')
  );
  fs.chmodSync(harnessScript, 0o755);

  // Stub kubectl, controlled entirely via env vars set per test case below.
  const stubKubectl = path.join(harnessDir, 'kubectl');
  fs.writeFileSync(
    stubKubectl,
    [
      '#!/usr/bin/env bash',
      'if [[ "${MOCK_KUBECTL_FAIL:-}" == "true" ]]; then',
      '  echo "stub kubectl: simulated failure" >&2',
      '  exit 1',
      'fi',
      'args="$*"',
      'case "$args" in',
      '  *allocatable.cpu*) printf "%s" "${MOCK_ALLOCATABLE_CPU:-}" ;;',
      '  *allocatable.memory*) printf "%s" "${MOCK_ALLOCATABLE_MEM:-}" ;;',
      '  *status.conditions*) printf "%s" "${MOCK_NODE_CONDITIONS:-}" ;;',
      '  *) echo "stub kubectl: unrecognized args: $args" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n')
  );
  fs.chmodSync(stubKubectl, 0o755);
});

afterAll(() => {
  fs.rmSync(harnessDir, { recursive: true, force: true });
});

interface RunResult {
  code: number;
  stderr: string;
}

function runFunction(fnName: string, env: Record<string, string>): RunResult {
  try {
    execFileSync('bash', [harnessScript, fnName], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${harnessDir}:${process.env.PATH}`, ...env },
    });
    return { code: 0, stderr: '' };
  } catch (error) {
    const e = error as { status: number; stderr: Buffer | string };
    return { code: e.status, stderr: e.stderr?.toString() ?? '' };
  }
}

describe('check_resource_headroom (bash, mocked kubectl)', () => {
  test('passes when allocatable headroom covers the batch stack', () => {
    const result = runFunction('check_resource_headroom', {
      MOCK_ALLOCATABLE_CPU: '10',
      MOCK_ALLOCATABLE_MEM: '16000000Ki',
    });
    expect(result.code).toBe(0);
  });

  test('fails with a clear message when allocatable headroom is insufficient', () => {
    const result = runFunction('check_resource_headroom', {
      MOCK_ALLOCATABLE_CPU: '100m',
      MOCK_ALLOCATABLE_MEM: '204800Ki', // 200Mi -- real kubectl reports memory in Ki, never Mi directly
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Insufficient node headroom');
  });

  test('fails with a clear message when kubectl itself fails', () => {
    const result = runFunction('check_resource_headroom', {
      MOCK_KUBECTL_FAIL: 'true',
      MOCK_ALLOCATABLE_CPU: '10',
      MOCK_ALLOCATABLE_MEM: '16000000Ki',
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('kubectl get nodes');
    expect(result.stderr.toLowerCase()).toContain('failed');
  });

  // AI_STUB opt-in (OpenSpec change add-ai-provider-stub-for-integration-tests, requirement "The stub is selected
  // only on an explicit opt-in"): the runner deploys the stub pod (requests 100m CPU / 128Mi memory) only when
  // AI_STUB=true, so the headroom check must reserve exactly that much more, and only then.
  //
  // Arithmetic. With SKIP_KYVERNO=true and SKIP_JAEGER=true the always-deployed stack is the function's base
  // totals, 750m CPU / 1370Mi. With AI_STUB=true it is 750+100 = 850m / 1370+128 = 1498Mi. The reserve is the
  // runner's own RESOURCE_RESERVE_PERCENT line (10, extracted in beforeAll; an environment variable cannot
  // override it), so usable = allocatable * 90 / 100 with integer division, and the check fails when
  // usable < required:
  //   CPU row:    allocatable 900m                    -> usable 810m.    810 >= 750 passes; 810 < 850 fails.
  //   Memory row: allocatable 1638400Ki = 1600Mi      -> usable 1440Mi.  1440 >= 1370 passes; 1440 < 1498 fails.
  // (kubectl reports memory in Ki.) The other resource is ample (10 cores, 16000000Ki), so each row flips on the
  // stub's reservation of that one resource alone.
  test.each([
    { resource: 'CPU (100m)', cpu: '900m', mem: '16000000Ki' },
    { resource: 'memory (128Mi)', cpu: '10', mem: '1638400Ki' },
  ])('reserves $resource for the AI stub only when AI_STUB=true', ({ cpu, mem }) => {
    const node = { SKIP_KYVERNO: 'true', SKIP_JAEGER: 'true', MOCK_ALLOCATABLE_CPU: cpu, MOCK_ALLOCATABLE_MEM: mem };

    // AI_STUB is set to empty rather than left out: runFunction inherits process.env, and a developer's own
    // AI_STUB=true must not leak into the "without the opt-in" half.
    expect(runFunction('check_resource_headroom', { ...node, AI_STUB: '' }).code).toBe(0);

    const withStub = runFunction('check_resource_headroom', { ...node, AI_STUB: 'true' });
    expect(withStub.code).toBe(1);
    expect(withStub.stderr).toContain('Insufficient node headroom');
  });
});

describe('check_node_pressure_conditions (bash, mocked kubectl)', () => {
  test('passes when no node reports pressure', () => {
    const result = runFunction('check_node_pressure_conditions', {
      MOCK_NODE_CONDITIONS: 'node-a\tMemoryPressure=False DiskPressure=False PIDPressure=False \n',
    });
    expect(result.code).toBe(0);
  });

  test.each(['MemoryPressure', 'DiskPressure', 'PIDPressure'] as const)(
    'fails when a node reports %s=True',
    (condType) => {
      const conditions = (['MemoryPressure', 'DiskPressure', 'PIDPressure'] as const)
        .map((c) => `${c}=${c === condType ? 'True' : 'False'}`)
        .join(' ');
      const result = runFunction('check_node_pressure_conditions', {
        MOCK_NODE_CONDITIONS: `node-a\t${conditions} \n`,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('node-a');
      expect(result.stderr).toContain(condType);
    }
  );

  test('fails with a clear message when kubectl itself fails', () => {
    const result = runFunction('check_node_pressure_conditions', {
      MOCK_KUBECTL_FAIL: 'true',
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('kubectl get nodes');
    expect(result.stderr.toLowerCase()).toContain('failed');
  });
});
