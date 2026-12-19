/**
 * Operation Dispatcher — helpers that bind an executed request to the signed confirmation body.
 *
 * OpenSpec change: dispatch-bind-request-to-signed-body
 * Capability:      dispatch-confirmation-gate
 *
 * dispatchIntent verifies a confirmation token against a body and must then run exactly the request that
 * body describes. These tests pin the pieces that make that possible without going through the handler:
 *
 *  - canonicalConfirmationBody: the object the token signature really covers (the parse of the JSON text
 *    that was signed, so a member the signature drops, such as a null, is not in it);
 *  - differingConfirmationParts: which of method, path, operation, requestBody and target differ between two
 *    bodies, ignoring key order and null members, which the signature does not see either;
 *  - differingRequestParts: the last check before a request is sent;
 *  - one path builder: buildConfirmationBody and dispatchOperation must fill a catalogue path for the same
 *    operation and target with the same id, or the signed path could never equal the executed one.
 */

import { describe, test, expect } from 'vitest';
import {
  buildConfirmationBody,
  canonicalConfirmationBody,
  differingConfirmationParts,
  differingRequestParts,
  dispatchOperation,
  type ConfirmationBody,
  type DispatchRequest,
} from '../../../src/tools/operation-dispatcher';
import { getOperationCatalogue } from '../../../src/tools/operation-catalogue';
import { signConfirmation, verifyConfirmation } from '../../../src/tools/confirmation-tokens';
import type { OperationClassification, OperationTarget } from '../../../src/tools/operation-classifier';

const SECRET = 'test-secret-123';

function classificationFor(operation: string): OperationClassification {
  const meta = getOperationCatalogue().get(operation as never)!;
  return {
    service: meta.service,
    operation: operation as OperationClassification['operation'],
    operationClass: meta.safetyClass,
    inScope: true,
    confidence: 1,
  };
}

describe('canonicalConfirmationBody', () => {
  const signedAsIssued = {
    method: 'PATCH',
    path: '/intentManagement/v5/intentSpecification/draft/draft-1',
    operation: 'authorSpecDraft',
    requestBody: { description: 'kept', note: null, nested: { gone: null, kept: 1 }, list: [1, null, 3] },
    target: { draftId: 'draft-1' },
  };

  test('drops null members at every depth, the way the signature does, and keeps null array elements', () => {
    expect(canonicalConfirmationBody(signedAsIssued)).toEqual({
      method: 'PATCH',
      path: '/intentManagement/v5/intentSpecification/draft/draft-1',
      operation: 'authorSpecDraft',
      requestBody: { description: 'kept', nested: { kept: 1 }, list: [1, null, 3] },
      target: { draftId: 'draft-1' },
    });
  });

  test('is the object the token covers: it signs to the same token as the body it came from', () => {
    // Guards against drifting from confirmation-tokens.ts's own null-stripping replacer.
    const canonical = canonicalConfirmationBody(signedAsIssued);

    // The same signed text: a token issued for one verifies for the other (a token carries a nonce, so two signatures of one
    // body differ; issue #237 Phase 2).
    expect(verifyConfirmation(signConfirmation(signedAsIssued, SECRET), canonical, SECRET)).toBe(true);
    expect(verifyConfirmation(signConfirmation(canonical, SECRET), signedAsIssued, SECRET)).toBe(true);
  });

  test('keeps the key order it was given (the signature is over that text)', () => {
    const canonical = canonicalConfirmationBody({ path: '/p', method: 'GET', operation: 'listIntents' });

    expect(Object.keys(canonical)).toEqual(['path', 'method', 'operation']);
  });

  test('does not share nested objects with the input', () => {
    const input = { method: 'POST', requestBody: { name: 'x' } };
    const canonical = canonicalConfirmationBody(input) as ConfirmationBody & { requestBody: { name: string } };

    canonical.requestBody.name = 'changed';

    expect(input.requestBody.name).toBe('x');
  });

  test('a value that cannot be serialised is an error, not a body', () => {
    expect(() => canonicalConfirmationBody(undefined)).toThrow();
  });
});

describe('differingConfirmationParts', () => {
  const base = {
    method: 'PUT',
    path: '/intentManagement/v5/intent/int-1',
    operation: 'replaceIntent',
    requestBody: { name: 'one', description: 'two' },
    target: { intentId: 'int-1' },
  };

  test('two identical bodies differ in nothing', () => {
    expect(differingConfirmationParts(base, structuredClone(base))).toEqual([]);
  });

  test.each([
    ['method', { ...base, method: 'PATCH' }],
    ['path', { ...base, path: '/intentManagement/v5/intent/int-2' }],
    ['operation', { ...base, operation: 'deleteIntent' }],
    ['requestBody', { ...base, requestBody: { name: 'one', description: 'changed' } }],
    ['target', { ...base, target: { intentId: 'int-2' } }],
  ])('names %s when only that part differs', (part, other) => {
    expect(differingConfirmationParts(base, other)).toEqual([part]);
  });

  test('names every part that differs, in a fixed order', () => {
    const other = { ...base, target: { intentId: 'int-2' }, method: 'DELETE', requestBody: undefined };

    expect(differingConfirmationParts(base, other)).toEqual(['method', 'requestBody', 'target']);
  });

  test('ignores key order inside requestBody and target', () => {
    const reordered = {
      ...base,
      requestBody: { description: 'two', name: 'one' },
      target: { intentId: 'int-1' },
    };

    expect(differingConfirmationParts(base, reordered)).toEqual([]);
    expect(
      differingConfirmationParts(
        { ...base, target: { draftId: 'a', intentId: 'b' } },
        { ...base, target: { intentId: 'b', draftId: 'a' } }
      )
    ).toEqual([]);
  });

  test('ignores a null member, which the signature does not see, but not a changed one', () => {
    expect(differingConfirmationParts(base, { ...base, requestBody: { ...base.requestBody, extra: null } })).toEqual([]);
    expect(differingConfirmationParts(base, { ...base, requestBody: { ...base.requestBody, extra: 'x' } })).toEqual(['requestBody']);
  });

  test('treats an absent part and an undefined one alike', () => {
    const withoutTarget = { method: base.method, path: base.path, operation: base.operation, requestBody: base.requestBody };

    expect(differingConfirmationParts(withoutTarget, { ...withoutTarget, target: undefined })).toEqual([]);
    expect(differingConfirmationParts(withoutTarget, base)).toEqual(['target']);
  });

  test('array order still matters', () => {
    const one = { ...base, requestBody: { list: [1, 2] } };
    const other = { ...base, requestBody: { list: [2, 1] } };

    expect(differingConfirmationParts(one, other)).toEqual(['requestBody']);
  });

  test('a body that is not an object differs in every part', () => {
    expect(differingConfirmationParts('not a body', base)).toEqual(['method', 'path', 'operation', 'requestBody', 'target']);
    expect(differingConfirmationParts(null, base)).toEqual(['method', 'path', 'operation', 'requestBody', 'target']);
  });
});

describe('differingRequestParts', () => {
  const signed: ConfirmationBody = {
    method: 'PUT',
    path: '/intentManagement/v5/intent/int-1',
    operation: 'replaceIntent',
    requestBody: { name: 'one' },
    target: { intentId: 'int-1' },
  };
  const request: DispatchRequest = {
    method: 'PUT',
    path: '/intentManagement/v5/intent/int-1',
    headers: { 'Content-Type': 'application/json' },
    body: { name: 'one' },
  };

  test('a request with the signed method, path and body differs in nothing; headers are not part of the body', () => {
    expect(differingRequestParts(request, signed)).toEqual([]);
    expect(differingRequestParts({ ...request, headers: { Authorization: 'Bearer other' } }, signed)).toEqual([]);
  });

  test('a different method is named', () => {
    expect(differingRequestParts({ ...request, method: 'PATCH' }, signed)).toEqual(['method']);
  });

  test('a different path is named', () => {
    expect(differingRequestParts({ ...request, path: '/intentManagement/v5/intent/int-2' }, signed)).toEqual(['path']);
  });

  test('a body that is not the signed requestBody is named as requestBody', () => {
    expect(differingRequestParts({ ...request, body: { name: 'two' } }, signed)).toEqual(['requestBody']);
    expect(differingRequestParts({ ...request, body: { name: 'one', extra: true } }, signed)).toEqual(['requestBody']);
  });

  test('several differences are named in the fixed order', () => {
    expect(differingRequestParts({ ...request, method: 'DELETE', path: '/x', body: { y: 1 } }, signed)).toEqual(['method', 'path', 'requestBody']);
  });

  test('a request with no body differs in nothing (a DELETE sends none even when the body carries an empty requestBody)', () => {
    const bodiless: DispatchRequest = { method: request.method, path: request.path, headers: request.headers };

    expect(differingRequestParts({ ...bodiless, method: 'DELETE' }, { ...signed, method: 'DELETE', requestBody: {} })).toEqual([]);
  });

  test('a body the signed body does not carry is named', () => {
    expect(differingRequestParts({ ...request, method: 'DELETE' }, { ...signed, method: 'DELETE', requestBody: undefined })).toEqual(['requestBody']);
  });

  test('the same body in a different key order differs in nothing', () => {
    expect(differingRequestParts({ ...request, body: { b: 1, a: 2 } }, { ...signed, requestBody: { a: 2, b: 1 } })).toEqual([]);
  });
});

describe('one path builder: the signed path is the path the dispatcher builds', () => {
  const TARGETS: Array<[string, OperationTarget & { id?: string }]> = [
    ['intentId only', { intentId: 'tid-1' }],
    ['draftId only', { draftId: 'tid-2' }],
    ['specId only', { specId: 'tid-3' }],
    ['id only', { id: 'tid-4' }],
    ['intentId and draftId, different ids', { intentId: 'tid-5', draftId: 'tid-6' }],
    ['draftId and specId, different ids', { draftId: 'tid-7', specId: 'tid-8' }],
    ['intentId and specId, different ids', { intentId: 'tid-9', specId: 'tid-10' }],
  ];

  // The report reads (`{intentId}` in the path) are left out: each of their placeholders takes the target key of its own name, not
  // the first id of several (issue #328; dispatch-report-reads.test.ts covers them), and they are reads, so nothing is signed.
  const operations = [...getOperationCatalogue().entries()]
    .filter(([, meta]) => !/\{(?!(?:id|draftId)\})[^{}]+\}/.test(meta.path))
    .map(([operation]) => operation);

  test('the catalogue has the operations this test is meant to cover', () => {
    expect(operations).toEqual(
      expect.arrayContaining([
        'createIntent', 'createSpecification', 'submitExistingDraft', 'replaceIntent', 'replaceDraft',
        'authorSpecDraft', 'deleteIntent', 'retireSpecification', 'deleteDraft', 'getIntent', 'getDraft',
      ])
    );
  });

  test.each(operations.map((operation): [string] => [operation]))(
    '%s: same method and path in the signed body and in the dispatched request, for every shape of target',
    async (operation) => {
      const disagreements: Array<{ target: string; signed: string; dispatched: string | undefined }> = [];

      for (const [label, target] of TARGETS) {
        const classification = { ...classificationFor(operation), target };
        const signed = buildConfirmationBody(classification, { name: 'x' });
        const outcome = await dispatchOperation(
          classification,
          { body: { name: 'x' }, target, confirmationToken: 'a-token' },
          {}
        );

        expect(outcome.status).toBe('dispatched');
        if (outcome.request?.method !== signed.method || outcome.request?.path !== signed.path) {
          disagreements.push({
            target: label,
            signed: `${signed.method} ${signed.path}`,
            dispatched: outcome.request && `${outcome.request.method} ${outcome.request.path}`,
          });
        }
      }

      expect(disagreements).toEqual([]);
    }
  );

  test('an operation with a path id and no target keeps the empty id segment in the signed body (nothing dispatches it)', () => {
    const signed = buildConfirmationBody(classificationFor('deleteIntent'), undefined);

    expect(signed.path).toBe('/intentManagement/v5/intent/');
  });
});
