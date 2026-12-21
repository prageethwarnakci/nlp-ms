/**
 * Unit test: package-lock.json resolves protobufjs to a patched release (GitHub issue #569)
 *
 * The `Security Analysis` job runs `better-npm-audit audit --level moderate` and fails when the lock file resolves a package to
 * a version an advisory covers. protobufjs "Unbounded recursion in Any.fromObject conversion" (GHSA-vr58-973w-rrxh, npm
 * advisory 1252492) covers every release up to 7.6.5 and up to 8.7.x; it is fixed in 7.6.6 and in 8.8.0. protobufjs is not a
 * direct dependency: it comes in through `@grpc/proto-loader` (OpenTelemetry's OTLP gRPC exporter) and through `dockerode`
 * (testcontainers), so a plain `npm install` keeps the version the lock file already holds until the lock is updated.
 *
 * The audit needs the network, so this test reads the lock file instead: it fails the moment a pull request pins protobufjs
 * back to a covered release, before the audit job does, and it needs no network.
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const LOCK_FILE = join(__dirname, '../../../package-lock.json');

/** The first release that is not covered by the advisory, per major line. */
const FIRST_PATCHED: Record<number, [number, number, number]> = {
  7: [7, 6, 6],
  8: [8, 8, 0],
};

interface Lock {
  packages: Record<string, { version?: string }>;
}

function parse(version: string): [number, number, number] {
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
  return [major, minor, patch];
}

function atLeast(version: [number, number, number], floor: [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i] !== floor[i]) return version[i] > floor[i];
  }
  return true;
}

const lock = JSON.parse(readFileSync(LOCK_FILE, 'utf8')) as Lock;
const protobufjsEntries = Object.entries(lock.packages).filter(([path]) => /(^|\/)node_modules\/protobufjs$/.test(path));

describe('package-lock.json: protobufjs (GHSA-vr58-973w-rrxh)', () => {
  describe('Positive Cases', () => {
    test('resolves protobufjs at least once (the dependency is still there, so this test still guards something)', () => {
      expect(protobufjsEntries.length).toBeGreaterThan(0);
    });

    test.each(protobufjsEntries)('%s is a release the advisory does not cover', (path, entry) => {
      const version = entry.version ?? '';
      const [major] = parse(version);
      const floor = FIRST_PATCHED[major];
      // A major line the table does not know is a decision to make, not a pass: a new major may or may not be affected.
      expect(floor, `${path} is ${version}: add its first patched release to FIRST_PATCHED`).toBeDefined();
      expect(atLeast(parse(version), floor), `${path} is ${version}; the first release not covered is ${floor.join('.')}`).toBe(true);
    });
  });

  describe('Negative Cases (the helper itself)', () => {
    test.each([
      ['7.6.5', [7, 6, 6], false],
      ['7.6.6', [7, 6, 6], true],
      ['7.7.0', [7, 6, 6], true],
      ['7.10.0', [7, 6, 6], true],
      ['8.7.9', [8, 8, 0], false],
      ['8.8.0', [8, 8, 0], true],
    ] as Array<[string, [number, number, number], boolean]>)('%s against the first patched %j is %s', (version, floor, expected) => {
      expect(atLeast(parse(version), floor)).toBe(expected);
    });
  });
});
