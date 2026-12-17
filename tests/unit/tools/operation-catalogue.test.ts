import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getOperationCatalogue,
  getOperationMeta,
  isCatalogued,
  resetOperationCatalogue,
} from '../../../src/tools/operation-catalogue.js';
import { classifyOperation, isWriteOperation } from '../../../src/tools/operation-classifier.js';

afterEach(() => {
  delete process.env.INTENT_OPERATION_CATALOGUE;
  resetOperationCatalogue();
});

describe('operation catalogue — the real OAS', () => {
  test('loads classified operations with correct dispatch scope', () => {
    const cat = getOperationCatalogue();
    for (const op of ['createIntent', 'submitExistingDraft', 'createSpecification', 'authorSpecDraft']) {
      expect(cat.has(op as never)).toBe(true);
    }
    expect(getOperationMeta('submitExistingDraft')).toMatchObject({
      service: 'ic-ms', method: 'PATCH', path: '/intent/{id}',
      safetyClass: 'conditional', phase: 1, inScope: true, requiresTarget: true, ifMatch: true,
    });
    expect(getOperationMeta('createSpecification')).toMatchObject({
      service: 'id-ms', method: 'POST', path: '/intentSpecification',
      safetyClass: 'create', phase: 1, inScope: true,
    });
    expect(getOperationMeta('authorSpecDraft')).toMatchObject({
      service: 'id-ms', method: 'PATCH', path: '/intentSpecification/draft/{draftId}',
      safetyClass: 'conditional', phase: 1, inScope: true, requiresTarget: true, ifMatch: true,
    });
  });

  test('reads/deletes are catalogued and in scope (policy: NLP may dispatch every non-/hub op)', () => {
    expect(getOperationMeta('listIntents')).toMatchObject({ safetyClass: 'read', inScope: true });
    expect(getOperationMeta('deleteIntent')).toMatchObject({ safetyClass: 'destructive', inScope: true, ifMatch: true });
  });

  test('isWriteOperation is derived from the catalogue safety class', () => {
    expect(isWriteOperation('createIntent')).toBe(true);
    expect(isWriteOperation('submitExistingDraft')).toBe(true);
    expect(isWriteOperation('getIntent')).toBe(false);
    expect(isWriteOperation('deleteIntent')).toBe(false);
  });

  test('the unknown sentinel is not catalogued', () => {
    expect(isCatalogued('unknown')).toBe(false);
  });
});

describe('operation catalogue — manageIntent structured-tool operations (non-NLP)', () => {
  test('replaceIntent, getIntentReport, listIntentReports are valid catalogued operations', () => {
    for (const op of ['replaceIntent', 'getIntentReport', 'listIntentReports']) {
      expect(isCatalogued(op as never)).toBe(true);
    }
  });

  test('replaceIntent metadata: PUT /intent/{id}, conditional, If-Match', () => {
    expect(getOperationMeta('replaceIntent' as never)).toMatchObject({
      service: 'ic-ms', method: 'PUT', path: '/intent/{id}',
      safetyClass: 'conditional', requiresTarget: true, ifMatch: true,
    });
  });

  test('getIntentReport metadata: GET nested report path, read, no If-Match', () => {
    expect(getOperationMeta('getIntentReport' as never)).toMatchObject({
      service: 'ic-ms', method: 'GET', path: '/intent/{intentId}/intentReport/{id}',
      safetyClass: 'read', requiresTarget: true, ifMatch: false,
    });
  });

  test('listIntentReports metadata: GET nested list path, read, no If-Match', () => {
    expect(getOperationMeta('listIntentReports' as never)).toMatchObject({
      service: 'ic-ms', method: 'GET', path: '/intent/{intentId}/intentReport',
      safetyClass: 'read', requiresTarget: true, ifMatch: false,
    });
  });
});

describe('operation catalogue — manageIntentSpecification structured-tool operations (non-NLP)', () => {
  test('getDraft, listSpecifications, deleteDraft, getSpecification, retireSpecification, replaceDraft are valid catalogued operations', () => {
    for (const op of ['getDraft', 'listSpecifications', 'deleteDraft', 'getSpecification', 'retireSpecification', 'replaceDraft']) {
      expect(isCatalogued(op as never)).toBe(true);
    }
  });

  test('getDraft metadata: GET /intentSpecification/draft/{draftId}, read, no If-Match', () => {
    expect(getOperationMeta('getDraft' as never)).toMatchObject({
      service: 'id-ms', method: 'GET', path: '/intentSpecification/draft/{draftId}',
      safetyClass: 'read', requiresTarget: true, ifMatch: false,
    });
  });

  test('listSpecifications metadata: GET /intentSpecification, read, no target', () => {
    expect(getOperationMeta('listSpecifications' as never)).toMatchObject({
      service: 'id-ms', method: 'GET', path: '/intentSpecification',
      safetyClass: 'read', requiresTarget: false, ifMatch: false,
    });
  });

  test('deleteDraft metadata: DELETE /intentSpecification/draft/{draftId}, destructive, If-Match', () => {
    expect(getOperationMeta('deleteDraft' as never)).toMatchObject({
      service: 'id-ms', method: 'DELETE', path: '/intentSpecification/draft/{draftId}',
      safetyClass: 'destructive', requiresTarget: true, ifMatch: true,
    });
  });

  test('getSpecification metadata: GET /intentSpecification/{id}, read, no If-Match', () => {
    expect(getOperationMeta('getSpecification' as never)).toMatchObject({
      service: 'id-ms', method: 'GET', path: '/intentSpecification/{id}',
      safetyClass: 'read', requiresTarget: true, ifMatch: false,
    });
  });

  test('retireSpecification metadata: DELETE /intentSpecification/{id}, destructive, If-Match', () => {
    expect(getOperationMeta('retireSpecification' as never)).toMatchObject({
      service: 'id-ms', method: 'DELETE', path: '/intentSpecification/{id}',
      safetyClass: 'destructive', requiresTarget: true, ifMatch: true,
    });
  });

  test('replaceDraft metadata: PUT /intentSpecification/draft/{draftId}, conditional, If-Match', () => {
    expect(getOperationMeta('replaceDraft' as never)).toMatchObject({
      service: 'id-ms', method: 'PUT', path: '/intentSpecification/draft/{draftId}',
      safetyClass: 'conditional', requiresTarget: true, ifMatch: true,
    });
  });

  test('editDraft has no separate catalogue entry — manageIntentSpecification reuses authorSpecDraft', () => {
    expect(isCatalogued('editDraft' as never)).toBe(false);
    expect(getOperationMeta('authorSpecDraft')).toMatchObject({
      service: 'id-ms', method: 'PATCH', path: '/intentSpecification/draft/{draftId}',
      safetyClass: 'conditional', requiresTarget: true, ifMatch: true,
    });
  });
});

describe('operation metadata is data-driven (no code change)', () => {
  test('swapping the catalogue flips an operation\'s scope without touching the classifier', () => {
    process.env.INTENT_OPERATION_CATALOGUE = path.join(__dirname, 'fixtures', 'mini-catalogue.openapi.yaml');
    resetOperationCatalogue();

    // In the mini catalogue getIntent is (artificially) in-scope.
    expect(getOperationMeta('getIntent')?.inScope).toBe(true);
    // The classifier reflects it purely through the catalogue — same code path.
    const r = classifyOperation('what is the status of intent int-2231');
    expect(r.operation).toBe('getIntent');
    expect(r.inScope).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CR-009 group 7.2: everything above reads the real, well-formed catalogue.
// These cover the fail-loud paths and the per-field defaults, using throwaway
// catalogue files rather than the committed one.
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-catalogue-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Point INTENT_OPERATION_CATALOGUE at a throwaway file with the given contents. */
function useCatalogue(contents: string): string {
  const filePath = path.join(tmpDir, `catalogue-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(filePath, contents, 'utf8');
  process.env.INTENT_OPERATION_CATALOGUE = filePath;
  resetOperationCatalogue();
  return filePath;
}

describe('operation catalogue — invalid documents fail loud', () => {
  test('throws when the catalogue file does not exist', () => {
    process.env.INTENT_OPERATION_CATALOGUE = path.join(tmpDir, 'missing.yaml');
    resetOperationCatalogue();

    expect(() => getOperationCatalogue()).toThrow(/ENOENT/);
  });

  test('throws when the document has no "paths" key', () => {
    useCatalogue('openapi: 3.0.0\ninfo:\n  title: no paths here\n');

    expect(() => getOperationCatalogue()).toThrow(
      'Operation catalogue has no "paths" — invalid OpenAPI document.'
    );
  });

  test('throws when "paths" is a scalar rather than an object', () => {
    useCatalogue('paths: not-an-object\n');

    expect(() => getOperationCatalogue()).toThrow(/no "paths"/);
  });

  test('throws when the document is empty', () => {
    useCatalogue('');

    expect(() => getOperationCatalogue()).toThrow(/no "paths"/);
  });

  test('throws when paths exist but no operation carries an operationId', () => {
    useCatalogue(['paths:', '  /intent:', '    post:', '      summary: nameless', ''].join('\n'));

    expect(() => getOperationCatalogue()).toThrow(
      'Operation catalogue parsed but contained no operations.'
    );
  });

  test('throws when every path item has only non-HTTP-method keys', () => {
    useCatalogue(['paths:', '  /intent:', '    parameters: []', ''].join('\n'));

    expect(() => getOperationCatalogue()).toThrow(/contained no operations/);
  });

  test('throws on malformed YAML rather than silently degrading', () => {
    useCatalogue('paths:\n  /intent:\n   post: [unclosed\n');

    expect(() => getOperationCatalogue()).toThrow();
  });

  test('a broken catalogue also breaks the derived helpers (no silent empty map)', () => {
    useCatalogue('openapi: 3.0.0\n');

    expect(() => isCatalogued('createIntent')).toThrow(/no "paths"/);
    expect(() => getOperationMeta('createIntent')).toThrow(/no "paths"/);
  });
});

describe('operation catalogue — per-field defaults for a sparse entry', () => {
  const SPARSE = [
    'paths:',
    '  /thing:',
    '    post:',
    '      operationId: sparseOp',
    '',
  ].join('\n');

  test('applies every default when the x- extensions are absent', () => {
    useCatalogue(SPARSE);

    expect(getOperationMeta('sparseOp' as never)).toEqual({
      operationId: 'sparseOp',
      service: 'ic-ms',
      method: 'POST',
      path: '/thing',
      safetyClass: 'unknown',
      phase: 99,
      inScope: false,
      requiresTarget: false,
      ifMatch: false,
    });
  });

  test('omits summary entirely when it is not a string', () => {
    useCatalogue(
      ['paths:', '  /thing:', '    post:', '      operationId: sparseOp', '      summary: 42', ''].join('\n')
    );

    expect(getOperationMeta('sparseOp' as never)).not.toHaveProperty('summary');
  });

  test('boolean extensions are strict — only literal true counts', () => {
    useCatalogue(
      [
        'paths:',
        '  /thing:',
        '    post:',
        '      operationId: sparseOp',
        '      x-in-scope: "true"',
        '      x-requires-target: 1',
        '      x-if-match: yes-please',
        '',
      ].join('\n')
    );

    const meta = getOperationMeta('sparseOp' as never)!;
    expect(meta.inScope).toBe(false);
    expect(meta.requiresTarget).toBe(false);
    expect(meta.ifMatch).toBe(false);
  });

  test('a non-numeric x-phase falls back to 99', () => {
    useCatalogue(
      ['paths:', '  /thing:', '    post:', '      operationId: sparseOp', '      x-phase: "1"', ''].join('\n')
    );

    expect(getOperationMeta('sparseOp' as never)?.phase).toBe(99);
  });

  test('an operation without an operationId is skipped, siblings still load', () => {
    useCatalogue(
      [
        'paths:',
        '  /thing:',
        '    get:',
        '      summary: no operationId here',
        '    post:',
        '      operationId: keptOp',
        '',
      ].join('\n')
    );

    const cat = getOperationCatalogue();
    expect(cat.size).toBe(1);
    expect(isCatalogued('keptOp' as never)).toBe(true);
  });

  test('a duplicate operationId across paths — last one wins', () => {
    useCatalogue(
      [
        'paths:',
        '  /first:',
        '    post:',
        '      operationId: dupeOp',
        '  /second:',
        '    put:',
        '      operationId: dupeOp',
        '',
      ].join('\n')
    );

    const meta = getOperationMeta('dupeOp' as never)!;
    expect(meta.path).toBe('/second');
    expect(meta.method).toBe('PUT');
  });

  test('getOperationMeta returns undefined for an operation the catalogue lacks', () => {
    useCatalogue(SPARSE);

    expect(getOperationMeta('createIntent')).toBeUndefined();
    expect(isCatalogued('createIntent')).toBe(false);
  });
});

describe('operation catalogue — caching', () => {
  test('the file is read once; a later catalogue swap is ignored without a reset', () => {
    useCatalogue(['paths:', '  /a:', '    post:', '      operationId: firstOp', ''].join('\n'));
    expect(isCatalogued('firstOp' as never)).toBe(true);

    // Repoint the env var but deliberately do NOT reset.
    const second = path.join(tmpDir, 'second.yaml');
    fs.writeFileSync(second, ['paths:', '  /b:', '    post:', '      operationId: secondOp', ''].join('\n'));
    process.env.INTENT_OPERATION_CATALOGUE = second;

    expect(isCatalogued('firstOp' as never)).toBe(true);
    expect(isCatalogued('secondOp' as never)).toBe(false);
  });

  test('resetOperationCatalogue forces a re-read', () => {
    useCatalogue(['paths:', '  /a:', '    post:', '      operationId: firstOp', ''].join('\n'));
    getOperationCatalogue();

    useCatalogue(['paths:', '  /b:', '    post:', '      operationId: secondOp', ''].join('\n'));

    expect(isCatalogued('secondOp' as never)).toBe(true);
    expect(isCatalogued('firstOp' as never)).toBe(false);
  });

  test('a load failure is not cached — a later valid catalogue still loads', () => {
    process.env.INTENT_OPERATION_CATALOGUE = path.join(tmpDir, 'missing.yaml');
    resetOperationCatalogue();
    expect(() => getOperationCatalogue()).toThrow(/ENOENT/);

    useCatalogue(['paths:', '  /a:', '    post:', '      operationId: recoveredOp', ''].join('\n'));

    expect(isCatalogued('recoveredOp' as never)).toBe(true);
  });

  test('repeated calls return the identical Map instance', () => {
    useCatalogue(['paths:', '  /a:', '    post:', '      operationId: firstOp', ''].join('\n'));

    expect(getOperationCatalogue()).toBe(getOperationCatalogue());
  });
});
