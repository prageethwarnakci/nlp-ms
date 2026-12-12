/**
 * Spec ↔ catalogue drift check.
 *
 * The IC-MS / ID-MS markdown specs are the source of truth for endpoints; the
 * OAS catalogue (catalogue/intent-operations.openapi.yaml) is a thin policy
 * overlay on top of them (it adds goal operationIds, safety class, phase, scope
 * — none of which live in the specs). The ONE thing that can silently drift is
 * the catalogue's (method, path) list going stale against the specs.
 *
 * This test parses the spec "API endpoints" tables and asserts:
 *   - every catalogued (method, path) exists in the specs  → fails on drift
 *   - (warn only) spec WRITE endpoints not yet catalogued   → flags new surface
 *
 * Path-param NAMES are normalised ({id} ≡ {intentId} ≡ {}) so a naming
 * difference between spec and catalogue never causes a false failure.
 */

import { describe, expect, test, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getOperationCatalogue, resetOperationCatalogue } from '../../../src/tools/operation-catalogue.js';

const SPEC_BASE = '/intentManagement/v5';
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const SPEC_FILES = [
  'examples/knowledgebase/im/baseline/intent/ic-ms/ic_ms_specification.md',
  'examples/knowledgebase/im/baseline/intent/id-ms/id_ms_specification.md',
].map((p) => path.join(REPO_ROOT, p));

/** Strip the platform base path and collapse path params to `{}`. */
function normalizePath(p: string): string {
  const noBase = p.startsWith(SPEC_BASE) ? p.slice(SPEC_BASE.length) : p;
  return (noBase || '/').replace(/\{[^}]+\}/g, '{}');
}

/** Parse `| purpose | \`METHOD\` | \`/path\` | ...` rows from a spec markdown. */
function parseSpecEndpoints(md: string): Set<string> {
  const out = new Set<string>();
  const rowRe = /\|[^|]*\|\s*`?(GET|POST|PUT|PATCH|DELETE)`?\s*\|\s*`?(\/intentManagement\/v5[^\s|`]*)`?\s*\|/gi;
  for (const m of md.matchAll(rowRe)) {
    out.add(`${m[1].toUpperCase()} ${normalizePath(m[2])}`);
  }
  return out;
}

function loadSpecEndpoints(): Set<string> | null {
  const present = SPEC_FILES.filter((f) => fs.existsSync(f));
  if (!present.length) return null; // submodule not checked out
  const all = new Set<string>();
  for (const f of present) {
    for (const e of parseSpecEndpoints(fs.readFileSync(f, 'utf8'))) all.add(e);
  }
  return all;
}

describe('catalogue ↔ IC-MS/ID-MS spec drift', () => {
  const specEndpoints = loadSpecEndpoints();

  test('the spec parser actually found the endpoint tables', () => {
    if (!specEndpoints) {
      console.warn('im submodule specs not present — skipping spec drift check.');
      return;
    }
    // Sanity: the known core write endpoints must be parsed out of the specs.
    expect(specEndpoints.has('POST /intent')).toBe(true);
    expect(specEndpoints.has('PATCH /intent/{}')).toBe(true);
    expect(specEndpoints.has('POST /intentSpecification')).toBe(true);
  });

  test('every catalogued operation exists as an endpoint in the specs', () => {
    if (!specEndpoints) return;
    const drifted: string[] = [];
    for (const meta of getOperationCatalogue().values()) {
      const key = `${meta.method} ${normalizePath(meta.path)}`;
      if (!specEndpoints.has(key)) drifted.push(`${meta.operationId} → ${key}`);
    }
    expect(drifted, `Catalogue entries not found in the specs (drift):\n  ${drifted.join('\n  ')}`).toEqual([]);
  });

  test('(advisory) spec write endpoints not yet catalogued', () => {
    if (!specEndpoints) return;
    const catalogued = new Set(
      [...getOperationCatalogue().values()].map((m) => `${m.method} ${normalizePath(m.path)}`)
    );
    const WRITE = /^(POST|PUT|PATCH|DELETE) /;
    const missing = [...specEndpoints]
      .filter((e) => WRITE.test(e))
      .filter((e) => !e.includes('/hub')) // /hub is explicitly out of scope
      .filter((e) => !catalogued.has(e));
    if (missing.length) {
      console.warn(`Spec write endpoints not yet in the catalogue (informational):\n  ${missing.join('\n  ')}`);
    }
    // Advisory only — never fails the build.
    expect(true).toBe(true);
  });

  test('drift check FAILS on a typo\'d catalogue path (negative test)', () => {
    if (!specEndpoints) return;
    process.env.INTENT_OPERATION_CATALOGUE = path.join(__dirname, 'fixtures', 'bad-catalogue.openapi.yaml');
    resetOperationCatalogue();

    const drifted: string[] = [];
    for (const meta of getOperationCatalogue().values()) {
      const key = `${meta.method} ${normalizePath(meta.path)}`;
      if (!specEndpoints.has(key)) drifted.push(`${meta.operationId} → ${key}`);
    }
    // The bad catalogue has /intentTypo/{id} which is not in specs → should detect drift.
    expect(drifted.length).toBeGreaterThan(0);
    expect(drifted[0]).toContain('submitExistingDraft');
    expect(drifted[0]).toContain('/intentTypo/{}');

    // Cleanup.
    delete process.env.INTENT_OPERATION_CATALOGUE;
    resetOperationCatalogue();
  });
});
