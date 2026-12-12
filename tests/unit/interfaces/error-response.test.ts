/**
 * Unit Tests: Shared HTTP error response formatting (CR-009 group 5.2)
 *
 * This is the one place the REST API and the MCP server agree on an error
 * envelope, so the tests pin the exact serialized shape — including which
 * `details` values are omitted versus emitted — rather than just asserting
 * that something error-shaped came back.
 */

import { describe, test, expect, vi } from 'vitest';
import type { ServerResponse } from 'node:http';
import {
  formatErrorResponse,
  sendErrorResponse,
} from '../../../src/interfaces/error-response';

function fakeResponse() {
  const writeHead = vi.fn();
  const end = vi.fn();
  const res = { writeHead, end } as unknown as ServerResponse;
  return {
    res,
    writeHead,
    end,
    /** Parse whatever was written to res.end() back into an object. */
    body: () => JSON.parse(end.mock.calls[0][0] as string),
    headers: () => writeHead.mock.calls[0][1] as Record<string, string>,
    status: () => writeHead.mock.calls[0][0] as number,
  };
}

describe('formatErrorResponse', () => {
  test('builds the standard envelope with success:false and the given code/message', () => {
    expect(formatErrorResponse('UNAUTHORIZED', 'Authentication required.')).toEqual({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
  });

  test('omits `details` entirely when it is not supplied (no undefined key)', () => {
    const body = formatErrorResponse('INTERNAL_ERROR', 'boom');

    expect('details' in body.error).toBe(false);
    expect(JSON.stringify(body)).toBe(
      '{"success":false,"error":{"code":"INTERNAL_ERROR","message":"boom"}}'
    );
  });

  test('omits `details` when explicitly passed as undefined', () => {
    const body = formatErrorResponse('INTERNAL_ERROR', 'boom', undefined);

    expect('details' in body.error).toBe(false);
  });

  test('includes an object `details` verbatim', () => {
    const details = { field: 'intent', reason: 'required' };
    const body = formatErrorResponse('VALIDATION_ERROR', 'Invalid request', details);

    expect(body.error.details).toEqual(details);
  });

  test('includes falsy-but-defined `details` (null, empty string, 0, false)', () => {
    // The guard is `details !== undefined`, not a truthiness check — a caller
    // that deliberately sends `null` or `0` must see it in the response.
    for (const details of [null, '', 0, false] as const) {
      const body = formatErrorResponse('CODE', 'msg', details);
      expect('details' in body.error).toBe(true);
      expect(body.error.details).toBe(details);
    }
  });

  test('includes an array `details` without flattening it', () => {
    const body = formatErrorResponse('VALIDATION_ERROR', 'multiple problems', [
      'a',
      'b',
    ]);

    expect(body.error.details).toEqual(['a', 'b']);
  });

  test('does not mutate or share the supplied details object', () => {
    const details = { nested: { deep: true } };
    const body = formatErrorResponse('CODE', 'msg', details);

    expect(body.error.details).toBe(details);
    expect(details).toEqual({ nested: { deep: true } });
  });

  test('passes empty code/message strings through unchanged (no defaulting)', () => {
    expect(formatErrorResponse('', '')).toEqual({
      success: false,
      error: { code: '', message: '' },
    });
  });
});

describe('sendErrorResponse', () => {
  test('writes the status code, JSON content type, and the formatted body', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 401, 'UNAUTHORIZED', 'Authentication required.');

    expect(f.status()).toBe(401);
    expect(f.headers()).toEqual({ 'Content-Type': 'application/json' });
    expect(f.body()).toEqual({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
    expect(f.end).toHaveBeenCalledTimes(1);
  });

  test('pretty-prints nothing — the body is compact JSON', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 500, 'INTERNAL_ERROR', 'boom');

    expect(f.end.mock.calls[0][0]).toBe(
      '{"success":false,"error":{"code":"INTERNAL_ERROR","message":"boom"}}'
    );
  });

  test('merges extra headers alongside Content-Type (e.g. WWW-Authenticate)', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 401, 'UNAUTHORIZED', 'nope', undefined, {
      'WWW-Authenticate': 'Bearer realm="nlp-ms"',
    });

    expect(f.headers()).toEqual({
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer realm="nlp-ms"',
    });
  });

  test('a caller-supplied Content-Type wins — extra headers are spread last', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 500, 'INTERNAL_ERROR', 'boom', undefined, {
      'Content-Type': 'application/problem+json',
    });

    expect(f.headers()['Content-Type']).toBe('application/problem+json');
  });

  test('serializes `details` into the sent body', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 400, 'VALIDATION_ERROR', 'Invalid request', {
      field: 'intent',
    });

    expect(f.body().error.details).toEqual({ field: 'intent' });
  });

  test('sends any status code it is given, including a 2xx (no validation)', () => {
    const f = fakeResponse();

    sendErrorResponse(f.res, 200, 'NOT_REALLY_AN_ERROR', 'caller decides');

    expect(f.status()).toBe(200);
  });

  test('throws before writing anything when details cannot be serialized (circular)', () => {
    const f = fakeResponse();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() =>
      sendErrorResponse(f.res, 500, 'INTERNAL_ERROR', 'boom', circular)
    ).toThrow(TypeError);

    // writeHead already ran (it precedes JSON.stringify), but nothing was sent —
    // the response is left unfinished rather than half-written.
    expect(f.end).not.toHaveBeenCalled();
  });
});
