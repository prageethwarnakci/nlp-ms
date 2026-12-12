/**
 * Point ids as page cursors (GitHub issue #266, OpenSpec change page-the-cutover-reconciler-scan).
 *
 * A module of its own, with no Qdrant client, so the tools' input check stays real in tests that
 * mock the Qdrant operations.
 */

import type { PointId } from './types';

/**
 * A point id as a page cursor (GitHub issue #266): a non-empty string, or a non-negative safe
 * integer for a collection with integer ids (one past 2^53 has already been rounded by JSON, so it
 * would name another point). Whether a string is a UUID is left to Qdrant. The one rule for both
 * directions: the `offset` vector_query accepts and the `next_page_offset` it passes on.
 */
export function isPointId(value: unknown): value is PointId {
  return (
    (typeof value === 'string' && value !== '') ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}
