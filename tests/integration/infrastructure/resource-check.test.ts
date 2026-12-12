/**
 * Unit Test: Resource Pressure Preflight — pure calculation helpers
 *
 * The live preflight (querying kubectl for node allocatable/conditions and
 * failing fast before any pod deploys) lives in check_resource_headroom()
 * in run-integration-tests.sh, not here — a Vitest file cannot run early
 * enough to preflight anything: by the time Step 3 (Vitest) starts, Step 2
 * of that script has already either fully deployed the stack or already
 * exited on a stuck rollout/wait timeout. This file only unit-tests the
 * pure arithmetic/parsing logic that bash function's math mirrors, so a
 * regression in the reserve-percent math or unit parsing is caught fast,
 * without needing a live cluster.
 */

import { describe, test, expect } from 'vitest';

// "100m" -> 100, "1" -> 1000, "2" -> 2000 (millicores).
export function parseCpuMillis(value: string): number {
  const v = value.trim();
  return v.endsWith('m') ? Number(v.slice(0, -1)) : Number(v) * 1000;
}

// "128974848" (bytes) / "8022204Ki" / "512Mi" / "2Gi" -> Mi.
export function parseMemoryMi(value: string): number {
  const v = value.trim();
  if (v.endsWith('Ki')) return Number(v.slice(0, -2)) / 1024;
  if (v.endsWith('Mi')) return Number(v.slice(0, -2));
  if (v.endsWith('Gi')) return Number(v.slice(0, -2)) * 1024;
  // Bare number: bytes.
  return Number(v) / 1024 / 1024;
}

export interface ResourceRequest {
  name: string;
  cpuM: number;
  memMi: number;
}

export interface HeadroomResult {
  ok: boolean;
  message: string;
}

export function checkHeadroom(
  allocatableCpuM: number,
  allocatableMemMi: number,
  requests: ResourceRequest[],
  reservedFraction: number
): HeadroomResult {
  const usableCpuM = allocatableCpuM * (1 - reservedFraction);
  const usableMemMi = allocatableMemMi * (1 - reservedFraction);
  const totalCpuM = requests.reduce((sum, r) => sum + r.cpuM, 0);
  const totalMemMi = requests.reduce((sum, r) => sum + r.memMi, 0);

  const message =
    `Node allocatable: ${allocatableCpuM}m CPU / ${allocatableMemMi.toFixed(0)}Mi memory. ` +
    `Usable after ${reservedFraction * 100}% system reserve: ${usableCpuM.toFixed(0)}m CPU / ${usableMemMi.toFixed(0)}Mi memory. ` +
    `Batch stack requires: ${totalCpuM}m CPU / ${totalMemMi}Mi memory.`;

  return { ok: usableCpuM >= totalCpuM && usableMemMi >= totalMemMi, message };
}

describe('parseCpuMillis', () => {
  test('parses millicore strings', () => {
    expect(parseCpuMillis('100m')).toBe(100);
  });

  test('parses whole-core strings as cores * 1000', () => {
    expect(parseCpuMillis('2')).toBe(2000);
  });
});

describe('parseMemoryMi', () => {
  test('parses Ki', () => {
    expect(parseMemoryMi('8022204Ki')).toBeCloseTo(7834.18, 1);
  });

  test('parses Mi', () => {
    expect(parseMemoryMi('512Mi')).toBe(512);
  });

  test('parses Gi', () => {
    expect(parseMemoryMi('2Gi')).toBe(2048);
  });

  test('parses bare bytes', () => {
    expect(parseMemoryMi('134217728')).toBe(128);
  });
});

describe('checkHeadroom', () => {
  test('passes when usable headroom covers the requested stack', () => {
    const requests: ResourceRequest[] = [{ name: 'a', cpuM: 100, memMi: 128 }];

    const result = checkHeadroom(2000, 4096, requests, 0.1);

    expect(result.ok).toBe(true);
  });

  test('fails clearly when allocatable headroom is artificially constrained', () => {
    const requests: ResourceRequest[] = [
      { name: 'a', cpuM: 500, memMi: 512 },
      { name: 'b', cpuM: 500, memMi: 512 },
    ];
    const constrainedCpuM = 500; // ~0.5 vCPU allocatable
    const constrainedMemMi = 2048; // ~2Gi allocatable

    const result = checkHeadroom(constrainedCpuM, constrainedMemMi, requests, 0.1);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('Batch stack requires:');
  });
});
