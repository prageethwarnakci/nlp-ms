/**
 * Unit test: the Qdrant client belongs to the agentic-tools plugin, not to the root package (GitHub issue #384).
 *
 * The server reaches Qdrant only through the plugin's `vector_*` tools (`src/core/base-vector-service.ts`
 * calls `invokePluginTool`); the plugin (`packages/agentic-tools/`) has its own `@qdrant/js-client-rest` in its
 * own lockfile. The root package declared the client as well, locked at 1.16.2 with `undici` 6, although no root
 * code loaded it: an unused HTTP client in the image and in the root `npm audit`, and one that fails every call on
 * Node 26 (`fetch failed`, `UND_ERR_INVALID_ARG invalid onError method`, #379) if root code ever started using it.
 *
 * Pinned here, reading files only:
 * - the root `package.json` declares no `@qdrant/*` package in any dependency field;
 * - the root `package-lock.json` declares none for the root package and installs none;
 * - no file under `src/`, `scripts/`, `tests/` or `examples/` loads an `@qdrant/*` module: static `import`,
 *   `export ... from`, dynamic `import()`, `require()`, `require.resolve()` or a `vi.mock()`/`vi.doMock()`.
 *   Root code that needs Qdrant goes through the plugin; a direct import would also fail to resolve, since the
 *   root no longer installs the client.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '../../..');
const SCANNED_DIRS = ['src', 'scripts', 'tests', 'examples'];
const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.sh']);
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage']);
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
] as const;

/**
 * Matches a module load of an `@qdrant/*` package (subpaths included), whatever the quote character:
 * `from '@qdrant/…'`, a bare `import '@qdrant/…'`, and `import(`, `require(`, `require.resolve(`,
 * `vi.mock(`, `vi.doMock(` called with an `@qdrant/…` specifier. Prose that only names the package does not match.
 */
const QDRANT_MODULE_LOAD =
  /(?:\bfrom\s*|\bimport\s*|\b(?:import|require|require\.resolve|vi\.mock|vi\.doMock|jest\.mock)\s*\(\s*)['"`]@qdrant\//;

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')) as Record<string, unknown>;
}

function qdrantNamesIn(fields: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const field of DEPENDENCY_FIELDS) {
    const value = fields[field];
    const declared = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.keys(value) : [];
    for (const name of declared) {
      if (typeof name === 'string' && name.startsWith('@qdrant/')) names.push(`${field}: ${name}`);
    }
  }
  return names;
}

function filesUnder(relativeDir: string): string[] {
  const absoluteDir = path.join(REPO_ROOT, relativeDir);
  if (!fs.existsSync(absoluteDir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) found.push(...filesUnder(relativePath));
    } else if (entry.isFile() && SCANNED_EXTENSIONS.has(path.extname(entry.name))) {
      found.push(relativePath);
    }
  }
  return found;
}

function qdrantLoadsIn(relativePath: string): string[] {
  return fs
    .readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
    .split('\n')
    .flatMap((line, index) => (QDRANT_MODULE_LOAD.test(line) ? [`${relativePath}:${index + 1}: ${line.trim()}`] : []));
}

describe('the Qdrant client is the plugin\'s, not the root package\'s (#384)', () => {
  describe('the module-load matcher', () => {
    test.each([
      ["import { QdrantClient } from '@qdrant/js-client-rest';"],
      ['import type { Schemas } from "@qdrant/js-client-rest";'],
      ["export { QdrantClient } from '@qdrant/js-client-rest';"],
      ["import '@qdrant/js-client-rest';"],
      ["const { QdrantClient } = await import('@qdrant/js-client-rest');"],
      ['const mod = await import(`@qdrant/js-client-rest`);'],
      ["const { QdrantClient } = require('@qdrant/js-client-rest');"],
      ["const entry = require.resolve('@qdrant/js-client-rest/package.json');"],
      ["vi.mock('@qdrant/js-client-rest', () => ({ QdrantClient: vi.fn() }));"],
      ["vi.doMock('@qdrant/openapi-typescript-fetch');"],
      ["node -e \"require('@qdrant/js-client-rest')\""],
    ])('flags a load: %s', (line) => {
      expect(QDRANT_MODULE_LOAD.test(line)).toBe(true);
    });

    test.each([
      [' * `@qdrant/js-client-rest` keeps idle connections for 10 s.'],
      ['// the plugin locks @qdrant/js-client-rest 1.20.0 in its own lockfile'],
      ["const url = 'https://kb-admin:secret@qdrant.internal:6333';"],
      ["import { invokePluginTool } from './plugin-registry';"],
      ["const client = require('qdrant-adjacent-package');"],
    ])('does not flag prose or other modules: %s', (line) => {
      expect(QDRANT_MODULE_LOAD.test(line)).toBe(false);
    });
  });

  test('the root package.json declares no @qdrant package', () => {
    expect(qdrantNamesIn(readJson('package.json'))).toEqual([]);
  });

  test('the root package-lock.json neither declares nor installs an @qdrant package', () => {
    const lock = readJson('package-lock.json');
    const packages = (lock.packages ?? {}) as Record<string, Record<string, unknown>>;
    expect(qdrantNamesIn(packages[''] ?? {})).toEqual([]);
    expect(Object.keys(packages).filter((key) => key.includes('node_modules/@qdrant/'))).toEqual([]);
  });

  test('no file under src/, scripts/, tests/ or examples/ loads an @qdrant module', () => {
    // This file is left out: its matcher samples above are module loads on purpose.
    const thisFile = path.relative(REPO_ROOT, __filename);
    const scanned = SCANNED_DIRS.flatMap(filesUnder).filter((file) => file !== thisFile);
    // The scan reaches the code that does talk to Qdrant, through the plugin, so an empty result means something.
    expect(scanned).toContain(path.join('src', 'core', 'base-vector-service.ts'));
    expect(scanned).toContain(path.join('scripts', 'check-test-types.js'));
    expect(scanned.length).toBeGreaterThan(100);
    expect(scanned.flatMap(qdrantLoadsIn)).toEqual([]);
  });

  test('the agentic-tools plugin still declares its own client, so Qdrant access is not lost', () => {
    const plugin = readJson('packages/agentic-tools/package.json');
    const dependencies = (plugin.dependencies ?? {}) as Record<string, string>;
    expect(dependencies['@qdrant/js-client-rest']).toMatch(/^\^1\.(2\d|[3-9]\d)\./);
  });
});
