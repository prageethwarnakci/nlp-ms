/**
 * OpenSpec change check-ai-operation-object-in-resolve-intent (GitHub issue #271): `checkAiOperationObject`, the one pass
 * `validateAIResolvedResult` gives an AI-written top-level `operation` object after the existing three-field check. A broken
 * required field gets the service's own value (design D2, D3), `reason` is kept only if the identifier bound leaves it
 * unchanged (D4), `confidenceReason` is bounded as AI text (D5), each target id is validated, never rewritten (D6), and any
 * other key is removed (D7).
 *
 * The handler-level behaviour (every sink, every path, the output schema, the request path under an override) is in
 * intent-resolution-operation-object-shape.test.ts; this file pins the helper's own contract: identity for an honest object
 * and for every object the deterministic classifier writes, each rule at its edges, and that `defined` (the one reason a gate
 * reads) is neither forged nor lost.
 *
 * The service's values and the bounds are written out, not read from the production code, so a change to them has to change
 * this file too.
 */
import { describe, expect, test } from 'vitest';
import { checkAiOperationObject, classifyOperation, type OperationClassification } from '../../../src/tools/operation-classifier.js';

const LONG_TEXT = `OBJCANARY-${'z'.repeat(5000)}`;
const CREDENTIAL = 'Authorization: Bearer sk-live-OBJCRED123 password=hunter2OBJCRED';
const UUID = '958c5c98-1f83-4b53-ac83-7244fa9e4800';

/** An operation object in the prompt's shape. */
const honest = (extra: Record<string, unknown> = {}): OperationClassification =>
  ({ service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined', ...extra }) as OperationClassification;

/** The checked object as a plain record, so a test can read any key. */
const checked = (extra: Record<string, unknown>): Record<string, unknown> => checkAiOperationObject(honest(extra)).operation as unknown as Record<string, unknown>;

describe('checkAiOperationObject', () => {
  describe('an object that needs no change (positive)', () => {
    test.each([
      ['the prompt\'s shape', {}],
      ['the prompt\'s own example, with its target and `candidates: null`', { target: { draftId: 'optional-explicit-id' }, candidates: null }],
      ['`reason: null`, as the prompt\'s field list allows', { reason: null }],
      ['a null confidenceReason and target', { confidenceReason: null, target: null }],
      ['a null target id', { target: { draftId: null, intentId: 'int-1' } }],
      ['an empty target', { target: {} }],
      ['a candidate list, which is #269\'s to check', { candidates: [{ operation: 'launchMissiles', confidence: 'x' }] }],
      ['an id-ms operation', { service: 'id-ms', operation: 'createSpecification' }],
      ['an operation the catalogue holds outside the prompt\'s seven', { operation: 'replaceIntent', operationClass: 'conditional' }],
      ['the unknown sentinel and class', { operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0 }],
    ])('%s comes back as the same object, with nothing changed', (_name, extra) => {
      const operation = honest(extra);
      const result = checkAiOperationObject(operation);

      expect(result.operation).toBe(operation);
      expect(result).toMatchObject({ fields: {}, keysRemoved: 0 });
    });

    test.each([
      'create a surgical slice in Sydney',
      'submit draft int-4821',
      'activate spec draft ispec-edge-001',
      'show intent int-1234',
      'list all intents',
      'delete intent 958c5c98-1f83-4b53-ac83-7244fa9e4800',
      'create an intent specification for hospital connectivity',
      'surgical slice',
      'hi',
      'blorp the frobnicator',
    ])('the deterministic classifier\'s own object for "%s" comes back as the same object', (intent) => {
      const operation = classifyOperation(intent);
      expect(checkAiOperationObject(operation).operation).toBe(operation);
    });
  });

  describe('a broken required field gets the service\'s own value (D2, D3)', () => {
    test.each([
      ['missing', undefined, 'undefined'],
      ['null', null, 'null'],
      ['a string', '0.9', 'string'],
      ['NaN', Number.NaN, 'number'],
      ['Infinity', Number.POSITIVE_INFINITY, 'number'],
      ['-Infinity', Number.NEGATIVE_INFINITY, 'number'],
      ['an object', { value: 0.9 }, 'object'],
      // Issue #327 (OpenSpec trim-ai-answer-to-contract D2): the range of every AI confidence, 0 to 1, never clamped.
      ['above 1 (1.5)', 1.5, 'number'],
      ['above 1 (7)', 7, 'number'],
      ['just above 1', 1.000001, 'number'],
      ['below 0 (-0.2)', -0.2, 'number'],
      ['below 0 (-3)', -3, 'number'],
    ])('a confidence that is %s becomes 0', (_kind, confidence, receivedType) => {
      const result = checkAiOperationObject(honest({ confidence }));

      expect(result.operation.confidence).toBe(0);
      expect(result.fields).toEqual({ confidence: { outcome: 'replaced', receivedType } });
    });

    test.each([0, 1, 0.5, 0.05])('a confidence from 0 to 1 (%s) is kept as written, and the object is the same one', (confidence) => {
      const operation = honest({ confidence });
      const result = checkAiOperationObject(operation);

      expect(result.operation).toBe(operation);
      expect(result.fields).toEqual({});
    });

    test.each([
      ['missing, for an ic-ms operation', { service: undefined }, 'ic-ms'],
      ['missing, for an id-ms operation', { service: undefined, operation: 'createSpecification' }, 'id-ms'],
      ['unknown, for an id-ms operation', { service: 'evil-ms', operation: 'authorSpecDraft', operationClass: 'conditional' }, 'id-ms'],
      ['in another case', { service: 'IC-MS' }, 'ic-ms'],
      ['a number', { service: 7 }, 'ic-ms'],
      ['an array', { service: ['ic-ms'] }, 'ic-ms'],
      ['missing, for an operation the check replaced with unknown', { service: undefined, operation: 'updateIntent' }, 'ic-ms'],
    ])('a service that is %s becomes the catalogue\'s', (_kind, extra, service) => {
      const result = checkAiOperationObject(honest(extra));

      expect(result.operation.service).toBe(service);
      expect(result.fields).toMatchObject({ service: { outcome: 'replaced' } });
    });

    test('a valid service is kept even when the catalogue names the other one (not this check\'s to decide)', () => {
      expect(checkAiOperationObject(honest({ service: 'id-ms' })).operation.service).toBe('id-ms');
    });

    test.each([
      ['a name the catalogue does not hold', 'updateIntent'],
      ['another case of a catalogued name', 'CreateIntent'],
      ['a catalogued name with whitespace', ' createIntent'],
      ['5,000 characters', LONG_TEXT],
      ['credential-shaped', CREDENTIAL],
      ['empty', ''],
      ['an Object.prototype key', 'constructor'],
    ])('an operation that is %s becomes unknown', (_kind, operation) => {
      const result = checkAiOperationObject(honest({ operation }));

      expect(result.operation.operation).toBe('unknown');
      expect(result.fields).toEqual({ operation: { outcome: 'replaced', receivedType: 'string' } });
    });

    test.each(['create', 'conditional', 'read', 'destructive', 'unknown'])('the class %s is kept', (operationClass) => {
      expect(checkAiOperationObject(honest({ operationClass })).operation.operationClass).toBe(operationClass);
    });

    test.each([
      ['another case', 'CREATE'],
      ['a synonym', 'write'],
      ['an Object.prototype key', 'toString'],
      ['5,000 characters', LONG_TEXT],
      ['credential-shaped', CREDENTIAL],
      ['empty', ''],
    ])(
      'a class that is %s becomes unknown, never the catalogue\'s class',
      (_kind, operationClass) => {
        const result = checkAiOperationObject(honest({ operationClass }));

        expect(result.operation.operationClass).toBe('unknown');
        expect(result.fields).toEqual({ operationClass: { outcome: 'replaced', receivedType: 'string' } });
      }
    );
  });

  describe('reason is kept as written or removed, never rewritten (D4)', () => {
    test.each(['defined', 'inferred', 'AMBIGUOUS_OPERATION', 'too vague', 'unresolvable', 'x'.repeat(64)])('%s is kept', (reason) => {
      expect(checked({ reason }).reason).toBe(reason);
    });

    test.each([
      ['"defined" with a leading space', ' defined', 'string'],
      ['"defined" with a trailing newline', 'defined\n', 'string'],
      ['split across lines', 'def\nined', 'string'],
      ['65 characters', 'x'.repeat(65), 'string'],
      ['5,000 characters', LONG_TEXT, 'string'],
      ['credential-shaped', CREDENTIAL, 'string'],
      ['a short key=value credential', 'password=hunter2', 'string'],
      ['a number', 42, 'number'],
      ['a boolean', true, 'boolean'],
      ['an object', { reason: 'defined' }, 'object'],
      ['an array', ['defined'], 'array'],
    ])('a reason that is %s is removed, so it never reads as "defined"', (_kind, reason, receivedType) => {
      const result = checkAiOperationObject(honest({ reason }));

      expect(result.operation).not.toHaveProperty('reason');
      expect(result.fields).toEqual({ reason: { outcome: 'removed', receivedType } });
    });
  });

  describe('confidenceReason is bounded as AI text (D5)', () => {
    test('a short one-line sentence is kept as written', () => {
      expect(checked({ confidenceReason: 'No explicit verb detected' }).confidenceReason).toBe('No explicit verb detected');
    });

    test('5,000 characters are cut to 500, marker included', () => {
      const result = checkAiOperationObject(honest({ confidenceReason: LONG_TEXT }));

      expect(result.operation.confidenceReason).toBe(`${LONG_TEXT.slice(0, 486)}...(truncated)`);
      expect(result.fields).toEqual({ confidenceReason: { outcome: 'bounded', receivedType: 'string' } });
    });

    test('a credential is masked and several lines become one', () => {
      const shown = checked({ confidenceReason: `line one\n${CREDENTIAL}` }).confidenceReason as string;

      expect(shown).not.toMatch(/OBJCRED|\n/);
      expect(shown.startsWith('line one ')).toBe(true);
    });

    test.each([['a number', 42, 'number'], ['an object', {}, 'object'], ['blank', ' \n ', 'string'], ['empty', '', 'string']])(
      'one that is %s is removed',
      (_kind, confidenceReason, receivedType) => {
        const result = checkAiOperationObject(honest({ confidenceReason }));

        expect(result.operation).not.toHaveProperty('confidenceReason');
        expect(result.fields).toEqual({ confidenceReason: { outcome: 'removed', receivedType } });
      }
    );
  });

  describe('a target id is validated, never rewritten (D6)', () => {
    // A `.` inside an id and a trailing `-` or `_` are kept, as the deterministic extractor keeps them (issue #295).
    test.each(['a', '42', 'int-4821', 'ispec-hss-001', 'INT-4821', 'draft_77', 'v1.2.3', 'ispec.v1', 'int-1.2.3', 'int-123-', 'int_', UUID, 'a'.repeat(64)])('the id %s is kept under every key', (id) => {
      for (const key of ['id', 'intentId', 'draftId', 'specId']) {
        const target = { [key]: id };
        expect(checkAiOperationObject(honest({ target })).operation.target, key).toBe(target);
      }
    });

    test.each([
      ['empty', ''],
      ['a dot', '.'],
      ['two dots', '..'],
      ['a leading dot', '.hidden'],
      ['a leading hyphen', '-x'],
      ['a leading underscore', '_x'],
      // A sentence's full stop is not part of an id: the extractor drops it (#284), the shape check refuses it (#295).
      ['a trailing dot', 'int-123.'],
      ['two trailing dots', 'int-123..'],
      ['one character and a dot', 'a.'],
      ['an inner and a trailing dot', 'ispec.v1.'],
      ['a slash', 'int/1'],
      ['a traversal', '../../admin/x?y=1'],
      ['a query', 'int-1?x=1'],
      ['a fragment', 'int-1#x'],
      ['a percent escape', 'int%2F1'],
      ['a tilde', 'int~1'],
      ['a space', 'int 1'],
      ['a non-ASCII letter', 'inté'],
      ['65 characters', 'a'.repeat(65)],
      ['5,000 characters', LONG_TEXT],
      ['credential-shaped', CREDENTIAL],
      ['a number', 1234],
      ['an object', { id: 'int-1' }],
      ['an array', ['int-1']],
      ['a boolean', true],
    ])('an id that is %s is removed, and a target it empties is removed', (_kind, id) => {
      const result = checkAiOperationObject(honest({ target: { intentId: id } }));

      expect(result.operation).not.toHaveProperty('target');
      expect(result.fields).toEqual({ target: { outcome: 'removed', receivedType: 'object' } });
    });

    // Issue #295: the AI shape check and the deterministic extractor agree on a sentence's full stop. For "cancel intent int-123."
    // the extractor writes `int-123`, which the check keeps; an AI that copies `int-123.` from the sentence is refused, so neither
    // path can carry the full stop into the request path.
    test('the check keeps the id the extractor takes from a sentence, and refuses the same id with the full stop', () => {
      const extracted = classifyOperation('cancel intent int-123.').target;
      expect(extracted).toEqual({ intentId: 'int-123' });

      expect(checkAiOperationObject(honest({ target: extracted })).operation.target).toBe(extracted);
      expect(checkAiOperationObject(honest({ target: { intentId: 'int-123.' } })).operation).not.toHaveProperty('target');
    });

    test('an id with a trailing dot is removed beside a well-shaped one, which is kept', () => {
      const result = checkAiOperationObject(honest({ target: { id: 'int-123.', intentId: 'int-123' } }));

      expect(result.operation.target).toEqual({ intentId: 'int-123' });
      expect(result.fields).toEqual({ target: { outcome: 'trimmed', receivedType: 'object' } });
    });

    test('a malformed id is removed and a well-shaped one beside it kept', () => {
      const result = checkAiOperationObject(honest({ target: { draftId: '../x', intentId: 'int-1' } }));

      expect(result.operation.target).toEqual({ intentId: 'int-1' });
      expect(result.fields).toEqual({ target: { outcome: 'trimmed', receivedType: 'object' } });
    });

    test('a key that is not an id is removed and counted', () => {
      const result = checkAiOperationObject(honest({ target: { draftId: 'draft-77', note: CREDENTIAL, path: '/admin' } }));

      expect(result.operation.target).toEqual({ draftId: 'draft-77' });
      expect(result).toMatchObject({ fields: { target: { outcome: 'trimmed' } }, keysRemoved: 2 });
    });

    test.each([['a string', 'int-1234', 'string'], ['a number', 7, 'number'], ['an array', [{ intentId: 'int-1' }], 'array'], ['a boolean', true, 'boolean']])(
      'a target that is %s is removed',
      (_kind, target, receivedType) => {
        const result = checkAiOperationObject(honest({ target }));

        expect(result.operation).not.toHaveProperty('target');
        expect(result.fields).toEqual({ target: { outcome: 'removed', receivedType } });
      }
    );
  });

  describe('any other key is removed (D7)', () => {
    test('an extra key is removed and counted; the nine keys and the candidates are kept', () => {
      const candidates = [{ operation: 'createIntent', confidence: 0.5 }];
      const result = checkAiOperationObject(honest({ note: CREDENTIAL, extra: 1, candidates, confidenceReason: 'ok', target: { draftId: 'd-1' } }));

      expect(result.operation).toEqual(honest({ candidates, confidenceReason: 'ok', target: { draftId: 'd-1' } }));
      expect(result.operation.candidates).toBe(candidates);
      expect(result).toMatchObject({ fields: {}, keysRemoved: 2 });
    });

    test('a "__proto__" key parsed from JSON is removed and nothing is inherited from it', () => {
      const parsed = JSON.parse('{"service":"ic-ms","operation":"createIntent","operationClass":"create","inScope":true,"confidence":1,"__proto__":{"polluted":true}}');
      const result = checkAiOperationObject(parsed);

      expect(Object.keys(result.operation)).not.toContain('__proto__');
      expect((result.operation as unknown as Record<string, unknown>).polluted).toBeUndefined();
      expect(result.keysRemoved).toBe(1);
    });
  });

  // OpenSpec change keep-ai-operation-on-broken-core-fields (issue #275): the three fields the old check dropped the object for.
  describe('operation, operationClass and inScope of any type get the service\'s value; the object is kept (issue #275)', () => {
    const broken: Array<[string, unknown, string]> = [
      ['missing', undefined, 'undefined'],
      ['null', null, 'null'],
      ['a number', 42, 'number'],
      ['a boolean', true, 'boolean'],
      ['an object', { operation: 'createIntent' }, 'object'],
      ['an array', ['createIntent'], 'array'],
    ];

    test.each(broken)('an operation that is %s becomes unknown', (_kind, operation, receivedType) => {
      const result = checkAiOperationObject(honest({ operation }));

      expect(result.operation.operation).toBe('unknown');
      expect(result.fields).toMatchObject({ operation: { outcome: 'replaced', receivedType } });
    });

    test.each(broken)('an operationClass that is %s becomes unknown', (_kind, operationClass, receivedType) => {
      const result = checkAiOperationObject(honest({ operationClass }));

      expect(result.operation.operationClass).toBe('unknown');
      expect(result.fields).toEqual({ operationClass: { outcome: 'replaced', receivedType } });
    });

    test.each([
      ['missing', undefined, 'undefined'],
      ['null', null, 'null'],
      ['the string "true"', 'true', 'string'],
      ['the string "false"', 'false', 'string'],
      ['1', 1, 'number'],
      ['0', 0, 'number'],
      ['an object', { value: true }, 'object'],
      ['an array', [true], 'array'],
    ])('an inScope that is %s becomes the catalogue\'s scope for the operation', (_kind, inScope, receivedType) => {
      for (const [operation, operationClass, scope] of [
        ['createIntent', 'create', true],
        ['submitExistingDraft', 'conditional', true],
        ['createSpecification', 'create', true],
        ['getIntent', 'read', true],
        ['unknown', 'unknown', false],
      ] as const) {
        const result = checkAiOperationObject(honest({ operation, operationClass, inScope }));

        expect(result.operation.inScope, operation).toBe(scope);
        expect(result.fields, operation).toEqual({ inScope: { outcome: 'replaced', receivedType } });
      }
    });

    test.each([
      ['a name the catalogue does not hold', 'updateIntent'],
      ['an Object.prototype key', 'constructor'],
      ['missing', undefined],
      ['null', null],
    ])('a missing inScope beside an operation that is %s is false: the scope is the checked operation\'s', (_kind, operation) => {
      const result = checkAiOperationObject(honest({ operation, inScope: undefined }));

      expect(result.operation).toMatchObject({ operation: 'unknown', inScope: false });
      expect(result.fields).toMatchObject({ inScope: { outcome: 'replaced', receivedType: 'undefined' } });
    });

    test.each([true, false])('a boolean inScope (%s) is kept even where the catalogue says otherwise: not this check\'s to decide', (inScope) => {
      const operation = honest({ inScope });
      expect(checkAiOperationObject(operation).operation).toBe(operation);
      expect(checkAiOperationObject(honest({ operation: 'unknown', operationClass: 'unknown', inScope })).operation.inScope).toBe(inScope);
    });

    test('the confirmed-live object (operation null, no class or scope) is kept with the service\'s values, its own valid fields as written', () => {
      const raw = { operation: null, confidence: 0.5, reason: 'ambiguous', service: 'id-ms' };
      const result = checkAiOperationObject(raw as unknown as OperationClassification);

      expect(result.operation).toEqual({ operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.5, reason: 'ambiguous', service: 'id-ms' });
      expect(result).toMatchObject({
        fields: {
          operation: { outcome: 'replaced', receivedType: 'null' },
          operationClass: { outcome: 'replaced', receivedType: 'undefined' },
          inScope: { outcome: 'replaced', receivedType: 'undefined' },
        },
        keysRemoved: 0,
      });
      expect(Object.keys(result.fields).sort()).toEqual(['inScope', 'operation', 'operationClass']);
    });

    test.each([
      ['a string', 'submitExistingDraft'],
      ['a long string, whose characters are not read as keys', LONG_TEXT],
      ['a number', 7],
      ['true', true],
      ['an array of operation objects', [honest()]],
    ])('a value that is %s becomes the service\'s unknown operation', (_kind, raw) => {
      const result = checkAiOperationObject(raw as unknown as OperationClassification);

      expect(result.operation).toEqual({ service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0 });
      expect(result.keysRemoved).toBe(0);
      expect(Object.keys(result.fields).sort()).toEqual(['confidence', 'inScope', 'operation', 'operationClass', 'service']);
      expect(JSON.stringify(result)).not.toContain('OBJCANARY');
    });
  });

  describe('every rule together (negative)', () => {
    test('a fully malformed object gets each field\'s outcome, and its input is not written to', () => {
      const input = {
        service: 'evil-ms', operation: CREDENTIAL, operationClass: LONG_TEXT, inScope: true, confidence: 'high', reason: ' defined ',
        confidenceReason: LONG_TEXT, target: { intentId: '../x', note: 'n' }, note: CREDENTIAL,
      };
      const before = JSON.stringify(input);
      const result = checkAiOperationObject(input as unknown as OperationClassification);

      expect(JSON.stringify(input)).toBe(before);
      expect(result.operation).toEqual({
        service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: true, confidence: 0,
        confidenceReason: `${LONG_TEXT.slice(0, 486)}...(truncated)`,
      });
      expect(result).toEqual({
        operation: result.operation,
        fields: {
          service: { outcome: 'replaced', receivedType: 'string' },
          operation: { outcome: 'replaced', receivedType: 'string' },
          operationClass: { outcome: 'replaced', receivedType: 'string' },
          confidence: { outcome: 'replaced', receivedType: 'string' },
          reason: { outcome: 'removed', receivedType: 'string' },
          confidenceReason: { outcome: 'bounded', receivedType: 'string' },
          target: { outcome: 'removed', receivedType: 'object' },
        },
        keysRemoved: 2,
      });
      expect(JSON.stringify(result.fields)).not.toMatch(/OBJCRED|OBJCANARY|evil-ms|defined/);
    });
  });
});
