/**
 * The helper that builds the fields of a refusal's log line (GitHub issue #617, OpenSpec change ingest-job-content-byte-limit,
 * design D6, audit AU-001; capability knowledge-ingestion-job-content-limit, "Every refusal under these rules is logged without
 * the request").
 *
 * A uri has no length of its own below the body cap (the REST pattern allows any length), and a refusal is cheap for a caller:
 * content of one character is refused by the minimum rule. A refusal line that carried the whole uri would let one request write
 * tens of megabytes to the log. So a refusal line holds at most the first 2,048 characters of the uri, and a refusal because
 * the uri is too large holds `uriBytes` and no uri at all. The numbers are written out, not read from the module, so a change to
 * either fails here.
 */
import { describe, expect, test } from 'vitest';
import {
  REFUSAL_LOG_URI_MAX_CHARS,
  boundedUri,
  envValueBytes,
  escapeEnvValue,
  ingestRefusalLogFields,
  invalidFrontmatterMessage,
} from '../../../src/core/knowledge-ingestion-limits.js';
import { kubeletExpand } from './_helpers/kubelet-env-expansion';

const MEGABYTE = 1024 * 1024;

/** The bytes of the line as a JSON logger would write its fields. */
const serializedBytes = (fields: unknown): number => Buffer.byteLength(JSON.stringify(fields));

/** A uri of exactly `length` characters, which starts with a namespace and a marker the tests can look for. */
const uriOfLength = (length: number): string => `github:${'b'.repeat(length - 'github:'.length)}`;

describe('ingestRefusalLogFields', () => {
  // Review CR-002: a uri the refusal is about is not written, and one holding U+0000 is refused for that.
  test('holds no uri that has a U+0000, whichever rule refused', () => {
    expect(ingestRefusalLogFields('req-nul', 'docs:a\u0000b', { contentLength: 1, minLength: 50 })).toEqual({
      requestId: 'req-nul',
      contentLength: 1,
      minLength: 50,
    });
  });

  test('the cut is 2,048 characters', () => {
    expect(REFUSAL_LOG_URI_MAX_CHARS).toBe(2048);
  });

  test('holds the request id, the uri and the numbers of an ordinary refusal, as the lines held them before', () => {
    const uri = 'https://github.com/test-org/test-repo/blob/main/docs/guide.md';

    expect(ingestRefusalLogFields('req-1', uri, { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 })).toEqual({
      requestId: 'req-1',
      uri,
      contentLength: 131_044,
      contentBytes: 131_044,
      maxBytes: 131_043,
    });
  });

  test('keeps a uri of exactly 2,048 characters whole and cuts one of 2,049 to its first 2,048', () => {
    const exactly = uriOfLength(2048);
    const over = uriOfLength(2049);

    expect(ingestRefusalLogFields('req-1', exactly, { contentLength: 1 }).uri === exactly).toBe(true);
    const cut = ingestRefusalLogFields('req-1', over, { contentLength: 1 }).uri as string;
    expect(cut.length).toBe(2048);
    expect(cut === over.slice(0, 2048)).toBe(true);
  });

  test('a 60 MB uri leaves a line of a few KB that still holds the request id and the numbers', () => {
    const uri = uriOfLength(60 * MEGABYTE);

    const fields = ingestRefusalLogFields('req-60mb', uri, { contentLength: 1, minLength: 50 });

    expect(serializedBytes(fields)).toBeLessThan(2560);
    expect(fields.requestId).toBe('req-60mb');
    expect(fields.contentLength).toBe(1);
    expect(fields.minLength).toBe(50);
    expect((fields.uri as string) === uri.slice(0, 2048)).toBe(true);
  });

  test('the logged uri never grows with the uri: 3 KB, 300 KB and 60 MB of uri leave the same size of line', () => {
    const sizes = [3 * 1024, 300 * 1024, 60 * MEGABYTE].map((length) =>
      serializedBytes(ingestRefusalLogFields('req-1', uriOfLength(length), { contentLength: 1, contentBytes: 1, maxBytes: 131_043 }))
    );

    expect(sizes[1]).toBe(sizes[0]);
    expect(sizes[2]).toBe(sizes[0]);
  });

  test.each([
    ['a short uri', 'github:org/repo/doc.md'],
    ['a uri of 131,048 bytes', uriOfLength(131_048)],
    ['a 60 MB uri', uriOfLength(60 * MEGABYTE)],
  ])('a refusal that carries uriBytes logs it and no uri at all (%s)', (_label, uri) => {
    const details = { contentLength: 100, uriBytes: Buffer.byteLength(uri), maxBytes: 131_047 };

    const fields = ingestRefusalLogFields('req-uri', uri, details);

    expect(fields).toEqual({ requestId: 'req-uri', contentLength: 100, uriBytes: Buffer.byteLength(uri), maxBytes: 131_047 });
    expect(Object.keys(fields)).not.toContain('uri');
    expect(serializedBytes(fields)).toBeLessThan(512);
  });

  test('a cut never splits a surrogate pair: no lone surrogate is written', () => {
    // U+1F600 is two UTF-16 units, and the first of them is the 2,048th character.
    const uri = `${'b'.repeat(2047)}\u{1F600}${'b'.repeat(100)}`;

    const cut = ingestRefusalLogFields('req-1', uri, { contentLength: 1 }).uri as string;

    expect(Buffer.from(cut, 'utf8').toString('utf8') === cut).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(2048);
    expect(uri.startsWith(cut)).toBe(true);
  });

  test('a uri that is not a string is not logged and does not throw', () => {
    for (const uri of [undefined, null, 42, { toString: () => 'x'.repeat(1_000_000) }]) {
      const fields = ingestRefusalLogFields('req-1', uri as never, { contentLength: 1 });

      expect(fields).toEqual({ requestId: 'req-1', contentLength: 1 });
    }
  });

  test('copies the numbers it is given and changes none of them', () => {
    const details = { contentLength: 7, contentBytes: 9, annotationBytes: 300_000, maxAnnotationBytes: 262_144 };

    const fields = ingestRefusalLogFields('req-1', 'github:a/b', details);

    expect(fields).toMatchObject(details);
    expect(details).toEqual({ contentLength: 7, contentBytes: 9, annotationBytes: 300_000, maxAnnotationBytes: 262_144 });
  });
});

describe('boundedUri (GitHub issue #633)', () => {
  test('a uri of at most 2,048 characters is returned as it is', () => {
    for (const uri of ['github:a/b', uriOfLength(2048)]) {
      expect(boundedUri(uri) === uri).toBe(true);
    }
  });

  test('a 60 MB uri is cut to its first 2,048 characters', () => {
    const uri = uriOfLength(60 * MEGABYTE);

    const cut = boundedUri(uri) as string;

    expect(cut.length).toBe(2048);
    expect(cut === uri.slice(0, 2048)).toBe(true);
  });

  test('a cut never splits a surrogate pair', () => {
    const uri = `${'b'.repeat(2047)}\u{1F600}${'b'.repeat(100)}`;

    expect(boundedUri(uri) === 'b'.repeat(2047)).toBe(true);
  });

  test('a value that is not a string gives nothing: the generic tool route does not check types', () => {
    for (const uri of [undefined, null, 42, ['x'.repeat(1_000_000)], { uri: 'x'.repeat(1_000_000) }, { toString: 1 }]) {
      expect(boundedUri(uri)).toBeUndefined();
    }
  });
});

describe('invalidFrontmatterMessage (GitHub issue #633)', () => {
  test('a short uri is in the message whole, with and without validation errors', () => {
    expect(invalidFrontmatterMessage('github:a/b')).toBe('Invalid frontmatter in document: github:a/b');
    expect(invalidFrontmatterMessage('github:a/b', ['one', 'two'])).toBe('Invalid frontmatter in document: github:a/b (one; two)');
  });

  test('a long uri is cut, and the validation errors are still there', () => {
    const uri = uriOfLength(60 * MEGABYTE);

    const message = invalidFrontmatterMessage(uri, ['one']);

    expect(message === `Invalid frontmatter in document: ${uri.slice(0, 2048)} (one)`).toBe(true);
  });

  test('a uri that is not a string is not written into the message', () => {
    expect(invalidFrontmatterMessage(['x'.repeat(1_000_000)])).toBe('Invalid frontmatter in document: (uri is not a string)');
  });
});

/**
 * GitHub issue #712: Kubernetes expands `$$` and `$(NAME)` in an env `value` before the process gets it, and the Job carries the
 * caller's uri, content and metadata in env values. Each `$` is written as `$$`, which the expansion turns back into one `$`.
 */
describe('escapeEnvValue: the text the worker reads is the text the caller sent', () => {
  const VARIABLES = { EMBEDDINGS_PROVIDER: 'openai', SOME_SERVICE_HOST: '10.0.0.7' };
  const CHANGED_WHEN_UNESCAPED = [
    'echo $$',
    'kill -9 $$; echo $$$',
    'provider is $(EMBEDDINGS_PROVIDER)',
    'host: $(SOME_SERVICE_HOST):80',
    // A `$` before a non-ASCII character: up to Kubernetes 1.35 the expansion writes back one BYTE of it.
    'the price is $€ and $é',
  ];

  test.each(CHANGED_WHEN_UNESCAPED)('%j is changed by the expansion as it is, and unchanged once escaped', (text) => {
    expect(kubeletExpand(text, VARIABLES)).not.toBe(text);
    expect(kubeletExpand(escapeEnvValue(text), VARIABLES)).toBe(text);
  });

  test.each([
    'a lone $ in a sentence, $HOME, ${HOME} and a last one $',
    '$(NOT_A_VARIABLE) and $( with no closer',
    '$$(EMBEDDINGS_PROVIDER)',
    'no dollar at all',
    '',
  ])('%j comes back unchanged once escaped', (text) => {
    expect(kubeletExpand(escapeEnvValue(text), VARIABLES)).toBe(text);
  });

  test('writes each $ as two, a lone one too, and nothing else', () => {
    expect(escapeEnvValue('a $ b $$ c $(NAME)')).toBe('a $$ b $$$$ c $$(NAME)');
    expect(escapeEnvValue('no dollar, <&> \\ "')).toBe('no dollar, <&> \\ "');
  });
});

describe('envValueBytes: the UTF-8 bytes of the value as the Job writes it, each $ counted twice', () => {
  test.each([
    ['', 0],
    ['abc', 3],
    ['$', 2],
    ['a$$b', 6],
    ['€$', 5],
    ['😀$(X)', 9],
  ])('%j takes %i bytes', (value, bytes) => {
    expect(envValueBytes(value)).toBe(bytes);
    expect(Buffer.byteLength(escapeEnvValue(value))).toBe(bytes);
  });
});
