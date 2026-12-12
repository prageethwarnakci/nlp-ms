/**
 * Unit test: devbox pins a kind release whose `kind load` accepts a containerd config v4 node (GitHub issue #583)
 *
 * `devbox.json` pins the `kind` binary that `scripts/kubernetes.nu` (the dev cluster) and `run-integration-tests.sh` (the
 * integration clusters, which CI runs under `devbox run`) call. No cluster config in this repository names a node image, so the
 * node image a new cluster gets is the default of the pinned kind release. `kind load` of kind v0.31.0 knows only containerd
 * config versions 2 and 3 and stops with "ERROR: unknown containerd config version: 4 (supported versions: 2 and 3)" against a node
 * whose containerd reports version 4, such as kind v0.32.0's default node image (kindest/node:v1.36.1, containerd 2.3.1). kind
 * v0.32.0 is the first release whose `kind load` accepts version 4 (its release notes: "Support for containerd config v4 format").
 *
 * Checking the pin alone is not enough: devbox resolves the pin to nix store paths when it writes `devbox.lock`, so a bump that
 * edits only devbox.json, or edits the version in the lock by hand and leaves the old store paths, still installs the old
 * binary. The test therefore reads the lock entry too. It needs no network, no devbox and no nix.
 *
 * Limit: the guard reads the version of the kind entry in devbox.json, not its `platforms` or `excluded_platforms` lists. An
 * `excluded_platforms` that names a system the CI runner or a developer uses (`x86_64-linux`, `aarch64-darwin`) still passes it
 * (GitHub issue #607).
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../..');

/** The first kind release whose `kind load` accepts a containerd config v4 node. */
const FIRST_KIND_WITH_CONTAINERD_V4_LOAD = '0.32.0';

/**
 * The systems the kind lock entry must resolve: the dev Mac (Apple Silicon, `kind version` prints darwin/arm64) and the CI runner
 * (`ubuntu-latest`, x86_64-linux). `devbox search kind` (2026-12-11) lists kind 0.32.0 and newer for aarch64-darwin, aarch64-linux
 * and x86_64-linux only, so unlike the other entries of this lock the kind entry has no x86_64-darwin (Intel Mac) system.
 */
const REQUIRED_SYSTEMS = ['aarch64-darwin', 'x86_64-linux'];

interface DevboxConfig {
  /** An array of `name@version` strings, or an object keyed by package name whose values are a version string or an object (see kindEntries). */
  packages: string[] | Record<string, string | { version?: string }>;
}

interface DevboxLock {
  packages: Record<string, { version?: string; systems?: Record<string, { store_path?: string; outputs?: Array<{ path?: string }> }> }>;
}

/** Negative when release `a` is older than `b`, zero when they are the same, positive when newer. Both are `major.minor.patch`. */
function compareReleases(a: string, b: string): number {
  const [a1, a2, a3] = a.split('.').map(Number);
  const [b1, b2, b3] = b.split('.').map(Number);
  return a1 - b1 || a2 - b2 || a3 - b3;
}

const isKind = (name: string): boolean => name === 'kind' || name.startsWith('kind@');

/**
 * The kind entries of devbox.json's `packages`, as `kind@<version>`. devbox accepts `packages` as an array of `name@version` strings
 * (`["kind@0.32.0"]`) or as an object keyed by package name, whose value is the version (`{ "kind": "0.32.0" }`: what `devbox add`
 * writes into an object, and what it turns an array into when an option first needs an object) or an object with the `version` and
 * options (`{ "kind": { "version": "0.32.0", "excluded_platforms": ["x86_64-darwin"] } }`: what `devbox add --exclude-platform` leaves
 * for that package). It also accepts the version in the key (`{ "kind@0.32.0": {} }`). `devbox list` (0.23.0) reads each of these as
 * kind@0.32.0. A flake reference is not read here: it names a nixpkgs revision, not a kind release.
 */
function kindEntries(config: DevboxConfig): string[] {
  if (Array.isArray(config.packages)) return config.packages.filter(isKind);
  return Object.entries(config.packages)
    .filter(([name]) => isKind(name))
    .map(([name, value]) => (name.includes('@') ? name : `${name}@${(typeof value === 'string' ? value : value.version) ?? ''}`));
}

/** The version a `kind@<version>` entry pins ('' when it pins none). */
const pinnedVersion = (entry: string | undefined): string => entry?.split('@')[1] ?? '';

/** What is wrong with the way devbox.json pins kind; an empty list means the pin is a release that `kind load`s containerd v4. */
function pinProblems(entries: string[]): string[] {
  if (entries.length !== 1) return [`devbox.json lists kind ${entries.length} times (${entries.join(', ')}); list it once`];
  const version = pinnedVersion(entries[0]);
  if (!/^\d+\.\d+\.\d+$/.test(version)) return [`kind is pinned as "${entries[0]}"; pin an exact major.minor.patch release, as every other package is`];
  if (compareReleases(version, FIRST_KIND_WITH_CONTAINERD_V4_LOAD) < 0) {
    return [`kind is pinned to ${version}; the first release whose \`kind load\` accepts containerd config v4 is ${FIRST_KIND_WITH_CONTAINERD_V4_LOAD}`];
  }
  return [];
}

/** What is wrong with the way devbox.lock resolves the kind release `pin`; an empty list means it installs exactly that release. */
function lockProblems(pin: string, lock: DevboxLock): string[] {
  const keys = Object.keys(lock.packages).filter(isKind);
  const entry = lock.packages[`kind@${pin}`];
  if (!entry) return [`devbox.lock has no entry kind@${pin} (its kind entries: ${keys.join(', ') || 'none'})`];

  const problems: string[] = [];
  const stale = keys.filter((key) => key !== `kind@${pin}`);
  if (stale.length > 0) problems.push(`devbox.lock still holds ${stale.join(', ')}`);
  if (entry.version !== pin) problems.push(`entry kind@${pin} says version ${entry.version}`);

  const systems = entry.systems ?? {};
  for (const system of REQUIRED_SYSTEMS) {
    if (!systems[system]) problems.push(`entry kind@${pin} has no ${system} system`);
  }

  // Every system the entry does list must point at kind <pin>: the store path is what devbox installs.
  const storePath = new RegExp(`^/nix/store/[0-9a-z]{32}-kind-${pin.replace(/\./g, '\\.')}$`);
  for (const [system, resolved] of Object.entries(systems)) {
    const paths = [resolved.store_path, ...(resolved.outputs ?? []).map((output) => output.path)];
    for (const path of paths) {
      if (!storePath.test(path ?? '')) problems.push(`${system}: ${path} is not the nix store path of kind ${pin}`);
    }
  }
  return problems;
}

const config = JSON.parse(readFileSync(join(ROOT, 'devbox.json'), 'utf8')) as DevboxConfig;
const lock = JSON.parse(readFileSync(join(ROOT, 'devbox.lock'), 'utf8')) as DevboxLock;

/** The systems devbox resolved kind 0.32.0 for (see REQUIRED_SYSTEMS), for a lock built by `lockOf`. */
const RESOLVED_SYSTEMS = ['aarch64-darwin', 'aarch64-linux', 'x86_64-linux'];

/** A lock with one kind entry: key `kind@<key>`, version field `version`, store paths of kind `built` on every system in `systems`. */
function lockOf(key: string, version: string, built: string, systems: string[] = RESOLVED_SYSTEMS): DevboxLock {
  const systemEntries = Object.fromEntries(
    systems.map((system, i) => {
      const path = `/nix/store/${String(i).padStart(32, 'a')}-kind-${built}`;
      return [system, { outputs: [{ path }], store_path: path }];
    }),
  );
  return { packages: { [`kind@${key}`]: { version, systems: systemEntries } } };
}

describe('devbox.json and devbox.lock: the kind pin (GitHub issue #583)', () => {
  describe('Positive Cases', () => {
    test('devbox.json pins kind once, to an exact release whose `kind load` accepts a containerd config v4 node', () => {
      expect(pinProblems(kindEntries(config))).toEqual([]);
    });

    test('devbox.lock resolves exactly the release devbox.json pins, to nix store paths of that release on the dev Mac and the CI runner', () => {
      const pin = pinnedVersion(kindEntries(config)[0]);
      expect(pin, 'devbox.json must pin kind to a version').not.toBe('');
      expect(lockProblems(pin, lock)).toEqual([]);
    });
  });

  describe('Negative Cases (the helpers themselves)', () => {
    test.each([
      [[], 'lists kind 0 times'],
      [['kind@0.32.0', 'kind@0.33.0'], 'lists kind 2 times'],
      [['kind'], 'pin an exact major.minor.patch release'],
      [['kind@latest'], 'pin an exact major.minor.patch release'],
      [['kind@0.32'], 'pin an exact major.minor.patch release'],
      [['kind@0.31.0'], 'kind is pinned to 0.31.0; the first release whose `kind load` accepts containerd config v4 is 0.32.0'],
      [['kind@0.9.0'], 'kind is pinned to 0.9.0'],
    ] as Array<[string[], string]>)('%j is refused: %s', (entries, expected) => {
      const problems = pinProblems(entries);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(expected);
    });

    test.each(['0.32.0', '0.32.1', '0.33.0', '0.100.0', '1.0.0'])('kind@%s is accepted (a numeric comparison, not a text one)', (version) => {
      expect(pinProblems([`kind@${version}`])).toEqual([]);
    });

    test.each([
      [{ packages: ['jq@1.8.1', 'kind@0.32.0', 'kind-lang@0.1.0'] }, ['kind@0.32.0']],
      [{ packages: { 'kind@0.32.0': {}, jq: { version: '1.8.1' } } }, ['kind@0.32.0']],
      [{ packages: { kind: { version: '0.32.0' }, jq: { version: '1.8.1' } } }, ['kind@0.32.0']],
      [{ packages: { kind: { version: '0.32.0', excluded_platforms: ['x86_64-darwin'] }, jq: '1.8.1' } }, ['kind@0.32.0']],
      [{ packages: { kind: '0.32.0', jq: '1.8.1' } }, ['kind@0.32.0']],
      [{ packages: { kind: {} } }, ['kind@']],
      [{ packages: { kind: '' } }, ['kind@']],
      [{ packages: ['jq@1.8.1'] }, []],
    ] as Array<[DevboxConfig, string[]]>)('the kind entries of %j are %j', (devboxConfig, expected) => {
      expect(kindEntries(devboxConfig)).toEqual(expected);
    });

    test('a lock that has only the old release, for a bumped pin, is refused (devbox.json edited, lock not regenerated)', () => {
      expect(lockProblems('0.32.0', lockOf('0.31.0', '0.31.0', '0.31.0'))).toEqual([
        'devbox.lock has no entry kind@0.32.0 (its kind entries: kind@0.31.0)',
      ]);
    });

    test('a lock entry whose version field was edited but whose store paths are the old release is refused', () => {
      const problems = lockProblems('0.32.0', lockOf('0.32.0', '0.32.0', '0.31.0'));
      expect(problems).toHaveLength(RESOLVED_SYSTEMS.length * 2); // store_path and the one output, per system
      expect(problems.every((problem) => problem.endsWith('is not the nix store path of kind 0.32.0'))).toBe(true);
    });

    test('a lock entry whose version field disagrees with its key is refused', () => {
      expect(lockProblems('0.32.0', lockOf('0.32.0', '0.31.0', '0.32.0'))).toEqual(['entry kind@0.32.0 says version 0.31.0']);
    });

    test.each(REQUIRED_SYSTEMS)('a lock entry that lacks %s is refused', (missing) => {
      const without = RESOLVED_SYSTEMS.filter((system) => system !== missing);
      expect(lockProblems('0.32.0', lockOf('0.32.0', '0.32.0', '0.32.0', without))).toEqual([`entry kind@0.32.0 has no ${missing} system`]);
    });

    test('a lock entry that lists only the required systems is accepted (the index has no x86_64-darwin build of kind 0.32.0)', () => {
      expect(lockProblems('0.32.0', lockOf('0.32.0', '0.32.0', '0.32.0', REQUIRED_SYSTEMS))).toEqual([]);
    });

    test('a lock that keeps the old entry next to the new one is refused', () => {
      const both = lockOf('0.32.0', '0.32.0', '0.32.0');
      both.packages['kind@0.31.0'] = lockOf('0.31.0', '0.31.0', '0.31.0').packages['kind@0.31.0'];
      expect(lockProblems('0.32.0', both)).toEqual(['devbox.lock still holds kind@0.31.0']);
    });

    test('a well-formed lock entry for the pinned release is accepted', () => {
      expect(lockProblems('0.32.0', lockOf('0.32.0', '0.32.0', '0.32.0'))).toEqual([]);
    });
  });
});
