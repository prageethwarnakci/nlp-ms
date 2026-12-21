/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit, design D3): the INVALID_CONTENT error of
 * `PUT`/`POST /api/v1/knowledge` describes the numbers a Job-mode refusal carries, as optional fields: every response that
 * was valid before stays valid, and `contentLength` stays required in every refusal.
 */
import { describe, expect, test } from 'vitest';
import { INVALID_CONTENT_DETAIL_KEYS } from '../../../src/core/knowledge-ingest-conflict';
import { KnowledgeIngestInvalidContentErrorSchema } from '../../../src/interfaces/schemas/knowledge';

const answer = (details?: Record<string, unknown>) => ({
  success: false,
  error: { code: 'INVALID_CONTENT', message: 'Content must not exceed 131,043 bytes.', ...(details ? { details } : {}) },
  meta: { timestamp: '2026-12-12T00:00:00.000Z', requestId: 'req-1', version: 'v1' },
});

describe('KnowledgeIngestInvalidContentErrorSchema (#617)', () => {
  test.each([
    ['too short', { contentLength: 49, minLength: 50 }],
    ['too long (characters)', { contentLength: 10_485_761, maxLength: 10_485_760 }],
    ['no details at all', undefined],
  ])('a response that was valid before stays valid: %s', (_label, details) => {
    expect(KnowledgeIngestInvalidContentErrorSchema.safeParse(answer(details)).success).toBe(true);
  });

  test.each([
    ['too many bytes', { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 }],
    ['a metadata over its limit', { contentLength: 4_000, metadataBytes: 131_043, maxBytes: 131_042 }],
    ['a uri over its limit', { contentLength: 4_000, uriBytes: 131_048, maxBytes: 131_047 }],
    ['an annotation over its limit', { contentLength: 131_000, contentBytes: 131_000, annotationBytes: 786_000, maxAnnotationBytes: 262_144 }],
    ['a content with U+0000 (#629)', { contentLength: 60, contentNulIndex: 0 }],
    ['a uri with U+0000 (#629)', { contentLength: 60, uriNulIndex: 6 }],
  ])('the numbers of a Job-mode refusal are valid: %s', (_label, details) => {
    const parsed = KnowledgeIngestInvalidContentErrorSchema.safeParse(answer(details));

    expect(parsed.success).toBe(true);
    expect(parsed.data?.error.details).toEqual(details);
  });

  test('contentLength stays required once there are details', () => {
    expect(KnowledgeIngestInvalidContentErrorSchema.safeParse(answer({ contentBytes: 131_044, maxBytes: 131_043 })).success).toBe(false);
  });

  test.each(['contentBytes', 'metadataBytes', 'uriBytes', 'maxBytes', 'annotationBytes', 'maxAnnotationBytes', 'contentNulIndex', 'uriNulIndex'])('%s is a number', (field) => {
    expect(KnowledgeIngestInvalidContentErrorSchema.safeParse(answer({ contentLength: 1, [field]: '131043' })).success).toBe(false);
  });

  test.each(['contentBytes', 'metadataBytes', 'uriBytes', 'maxBytes', 'annotationBytes', 'maxAnnotationBytes', 'contentNulIndex', 'uriNulIndex'])('%s is optional', (field) => {
    expect(KnowledgeIngestInvalidContentErrorSchema.safeParse(answer({ contentLength: 1 })).success).toBe(true);
    expect(KnowledgeIngestInvalidContentErrorSchema.safeParse(answer({ contentLength: 1, [field]: 1 })).success).toBe(true);
  });

  /** The names of the details the schema describes. */
  const schemaDetailKeys = () => Object.keys(KnowledgeIngestInvalidContentErrorSchema.shape.error.shape.details.unwrap().shape);

  test('the schema has the eight optional numbers of a Job-mode refusal, beside contentLength and the two character limits', () => {
    expect(schemaDetailKeys().sort()).toEqual(
      [
        'annotationBytes',
        'contentBytes',
        'contentLength',
        'contentNulIndex',
        'maxAnnotationBytes',
        'maxBytes',
        'maxLength',
        'metadataBytes',
        'minLength',
        'uriBytes',
        'uriNulIndex',
      ]
    );
  });

  test('the schema and the REST allow-list do not drift: the allow-list is the schema\'s details less the two character limits', () => {
    // minLength and maxLength belong to the character rules, which the REST route answers itself, so classifyIngestFailure never passes them on.
    const withoutCharacterLimits = schemaDetailKeys().filter((key) => key !== 'minLength' && key !== 'maxLength');

    expect(withoutCharacterLimits.sort()).toEqual([...INVALID_CONTENT_DETAIL_KEYS].sort());
  });
});
