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
import { spawnSync } from 'child_process';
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

// The lines of Step 2 that call the two preflight functions, copied out of the real script (not retyped here), so a
// test of the guard exercises the call sites as they are: from the log line that announces the preflight to the blank
// line after the second `|| { ...; exit 1; }` block.
function extractPreflightCallSites(source: string): string {
  const lines = source.split('\n');
  const startIdx = lines.findIndex((l) => l.includes('log_info "Running resource pressure preflight check..."'));
  if (startIdx === -1) {
    throw new Error(`The preflight call sites were not found in ${SCRIPT_PATH}`);
  }
  const endIdx = lines.findIndex((l, i) => i > startIdx && l.trim() === '');
  return lines.slice(startIdx, endIdx === -1 ? undefined : endIdx).join('\n');
}

let harnessDir: string;
let harnessScript: string;
let step2Script: string;

beforeAll(() => {
  const source = fs.readFileSync(SCRIPT_PATH, 'utf-8');
  const reserveLine = extractLine(source, 'RESOURCE_RESERVE_PERCENT=');
  const headroomFn = extractFunction(source, 'check_resource_headroom');
  const pressureFn = extractFunction(source, 'check_node_pressure_conditions');

  harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-check-bash-'));

  const common = [
    '#!/usr/bin/env bash',
    'log_info()  { echo "[INFO] $1"; }',
    'log_error() { echo "[ERROR] $1" >&2; }',
    reserveLine,
    '',
    headroomFn,
    '',
    pressureFn,
    '',
    // BREAK_FN=<name> replaces that function with one whose shell expansion fails (an arithmetic syntax error), for
    // a function that has no real input able to make bash itself fail.
    'broken_fn() { echo $((1 +)); }',
    '[[ -n "${BREAK_FN:-}" ]] && eval "${BREAK_FN}() { broken_fn; }"',
    '',
  ];

  // Calls one function, as the cases above and below need.
  harnessScript = path.join(harnessDir, 'harness.sh');
  fs.writeFileSync(harnessScript, [...common, '"$@"', ''].join('\n'));
  fs.chmodSync(harnessScript, 0o755);

  // The shape Step 2 has in the real script: `set -e`, a top-level if-block that makes the preflight calls, deploys,
  // and then, as a separate top-level command, the tests. A test that called the function bare would not show what
  // the script does when a function dies of a shell error rather than returning 1.
  step2Script = path.join(harnessDir, 'step2.sh');
  fs.writeFileSync(
    step2Script,
    [
      ...common,
      'set -e',
      'if true; then',
      extractPreflightCallSites(source),
      '  echo "STEP2: deployed"',
      'fi',
      'echo "STEP3: tests ran"',
      '',
    ].join('\n')
  );
  fs.chmodSync(step2Script, 0o755);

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
  stdout: string;
  stderr: string;
  // The memory figure of the preflight's own "node allocatable ... Mi memory" line, null when the line was not printed.
  allocatableMi: number | null;
}

function runScript(script: string, args: string[], env: Record<string, string>): RunResult {
  const result = spawnSync('bash', [script, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, PATH: `${harnessDir}:${process.env.PATH}`, ...env },
  });
  if (result.error) {
    throw result.error;
  }
  const line = /node allocatable \d+m CPU \/ (\d+)Mi memory/.exec(result.stdout);
  return {
    code: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    allocatableMi: line ? Number(line[1]) : null,
  };
}

function runFunction(fnName: string, env: Record<string, string>): RunResult {
  return runScript(harnessScript, [fnName], env);
}

// check_resource_headroom on a node with ample CPU and the given memory quantity (nodes are separated by spaces).
function runHeadroom(mem: string, env: Record<string, string> = {}): RunResult {
  return runFunction('check_resource_headroom', { MOCK_ALLOCATABLE_CPU: '10', MOCK_ALLOCATABLE_MEM: mem, ...env });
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
      MOCK_ALLOCATABLE_MEM: '204800Ki', // 200Mi, written in Ki, the form kubectl usually prints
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
  // (Written in Ki here, the form kubectl usually prints.) The other resource is ample (10 cores, 16000000Ki), so each row flips on the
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

// GitHub #770. Kubernetes prints a quantity in its canonical form: `Ki` usually, but `Mi`, `Gi` or `Ti` when the byte
// count is an exact multiple of that unit (a node of exactly 15883Mi is printed `15883Mi`), a plain number of bytes
// below that, and the decimal `k`/`M`/`G`/`T` for a quantity written that way. The function adds up whole MiB per node,
// rounding each node down (the rule it always had for Ki).
//
// Arithmetic of the rows (1 MiB = 1048576 bytes): 16264192Ki = 15883Mi exactly; 16Gi = 16384Mi; 2Ti = 2097152Mi;
// 17179869184 bytes = 16Gi; 16G = 16000000000 bytes = 15258.79Mi, so 15258; 1T = 10^12 bytes = 953674.3Mi, so 953674;
// 16264193Ki = 15883.0009Mi, so 15883; two nodes of 16265728Ki are 15884.5Mi each, rounded down to 15884 before the
// sum, so 31768 (summing first and rounding once would give 31769).
// Each row asserts the figure the function itself prints, so a run that dies of a bash error cannot pass: the harness
// exits 0 when bash abandons the call.
describe('check_resource_headroom reads every quantity form Kubernetes prints for node memory (#770)', () => {
  test.each([
    { form: 'Ki', mem: '16264192Ki', expectedMi: 15883 },
    { form: 'Mi', mem: '15883Mi', expectedMi: 15883 },
    { form: 'Gi', mem: '16Gi', expectedMi: 16384 },
    { form: 'Ti', mem: '2Ti', expectedMi: 2097152 },
    { form: 'a plain number of bytes', mem: '17179869184', expectedMi: 16384 },
    { form: 'decimal k', mem: '16000000k', expectedMi: 15258 },
    { form: 'decimal M', mem: '16000M', expectedMi: 15258 },
    { form: 'decimal G', mem: '16G', expectedMi: 15258 },
    { form: 'decimal T', mem: '1T', expectedMi: 953674 },
    { form: 'Ki that is not a whole number of MiB (rounded down)', mem: '16264193Ki', expectedMi: 15883 },
    { form: 'leading zeros (read as decimal, not octal)', mem: '0015883Mi', expectedMi: 15883 },
    { form: 'two nodes with different suffixes', mem: '16264192Ki 8Gi', expectedMi: 15883 + 8192 },
    { form: 'two nodes, each rounded down before the sum', mem: '16265728Ki 16265728Ki', expectedMi: 31768 },
  ])('sums $mem ($form) to $expectedMi Mi', ({ mem, expectedMi }) => {
    expect(runHeadroom(mem)).toMatchObject({ code: 0, stderr: '', allocatableMi: expectedMi });
  });

  // The verdict follows the memory, not the suffix. With SKIP_KYVERNO and SKIP_JAEGER true and AI_STUB unset the stack
  // needs 1370Mi, usable = allocatable * 90 / 100 (integer division): 1523Mi gives 1370 (passes), 1522Mi gives 1369
  // (fails). 1559552Ki = 1523Mi and 1558528Ki = 1522Mi.
  test.each([
    { mem: '1523Mi', sameMemInKi: '1559552Ki', code: 0 },
    { mem: '1522Mi', sameMemInKi: '1558528Ki', code: 1 },
  ])('gives the same verdict (exit $code) for $mem and for the same memory as $sameMemInKi', ({ mem, sameMemInKi, code }) => {
    const node = { SKIP_KYVERNO: 'true', SKIP_JAEGER: 'true', AI_STUB: '' };

    const inMi = runHeadroom(mem, node);
    const inKi = runHeadroom(sameMemInKi, node);

    expect(inMi).toMatchObject({ code, allocatableMi: inKi.allocatableMi });
    expect(inKi.code).toBe(code);
    if (code === 1) {
      expect(inMi.stderr).toContain('Insufficient node headroom');
    }
  });

  // A value it cannot read, or none at all, stops the check with a message that names it (or says there was none), rather
  // than a bash error or a silent 0Mi. `abc` used to count as 0; a node that reads fine does not hide one that does not.
  test.each([
    { mem: '1e9', says: "'1e9'" },
    { mem: '129e6', says: "'129e6'" },
    { mem: 'abc', says: "'abc'" },
    { mem: '15883.5Mi', says: "'15883.5Mi'" },
    { mem: '16Pi', says: "'16Pi'" },
    { mem: '16264192Ki abc', says: "'abc'" },
    { mem: '', says: 'no node memory quantity' },
    { mem: '   ', says: 'no node memory quantity' },
  ])('stops with a message that says $says when kubectl prints [$mem]', ({ mem, says }) => {
    const result = runHeadroom(mem);

    expect(result).toMatchObject({ code: 1, allocatableMi: null });
    expect(result.stderr).toContain(says);
    expect(result.stderr).toContain('memory quantity');
    expect(result.stderr).not.toContain('value too great for base');
  });
});

// GitHub #770, defect 2. When a function dies of a shell error (an arithmetic expansion error, here) rather than
// returning 1, bash abandons the whole top-level command that is running, which for Step 2 is the entire if-block, and
// carries on with the next top-level command: the tests, against a cluster with nothing deployed. `f || { ...; exit 1; }`
// never gets to run its right-hand side. These cases run the call sites copied from the real script, in the shape the
// script gives them (step2.sh above), and look at which of the two later steps printed.
describe('the preflight call sites in Step 2 stop the run before deploying and before the tests (#770)', () => {
  const ample = { MOCK_ALLOCATABLE_CPU: '10', MOCK_ALLOCATABLE_MEM: '16264192Ki' };

  test('goes on to deploy and to the tests when the preflight passes', () => {
    const result = runScript(step2Script, [], ample);

    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('STEP2: deployed');
    expect(result.stdout).toContain('STEP3: tests ran');
  });

  // 3.5 cores is not a form Kubernetes prints (it prints 3500m), which is what makes it a way to make bash itself fail
  // inside the real check_resource_headroom: `3.5 * 1000` is an arithmetic syntax error. check_node_pressure_conditions
  // has no input that can do that, so BREAK_FN gives it a body that fails (this tests its call site, not its body).
  test.each([
    {
      what: 'a function returns 1 (insufficient headroom)',
      env: { MOCK_ALLOCATABLE_CPU: '100m', MOCK_ALLOCATABLE_MEM: '204800Ki' },
      says: 'Insufficient node headroom',
    },
    {
      what: 'check_resource_headroom dies of a shell error',
      env: { MOCK_ALLOCATABLE_CPU: '3.5', MOCK_ALLOCATABLE_MEM: '16264192Ki' },
      says: 'arithmetic syntax error',
    },
    {
      what: 'check_node_pressure_conditions dies of a shell error',
      env: { ...ample, BREAK_FN: 'check_node_pressure_conditions' },
      says: 'arithmetic syntax error',
    },
  ])('stops, before deploying and before the tests, when $what', ({ env, says }) => {
    const result = runScript(step2Script, [], env);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(says);
    expect(result.stderr).toContain('Aborting before deploying');
    expect(result.stdout).not.toContain('STEP2: deployed');
    expect(result.stdout).not.toContain('STEP3: tests ran');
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
